import { describe, it, expect, vi } from "vitest";
import worker, { personalize, parseFrom, timingSafeEqual, type CfEmailEvent } from "../index";
import { fakeD1 } from "./d1";

const MAX_RECIPIENTS = 50;

const KEY = "test-key";
const AUTH = `Basic ${btoa(`api:${KEY}`)}`;
const BASE = "https://mail.example.com/v3/example.com";

function setup(impl: (message: unknown) => Promise<{ messageId: string }> = async () => ({ messageId: `cf-${crypto.randomUUID()}` })) {
  const send = vi.fn(impl);
  const env = { DB: fakeD1(), EMAIL: { send }, SHIM_API_KEY: KEY } as never;
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) } as unknown as ExecutionContext;
  const call = async (path: string, init: RequestInit = {}) => {
    const res = await worker.fetch(
      new Request(`${BASE}${path}`, { ...init, headers: { authorization: AUTH, ...init.headers } }),
      env,
      ctx,
    );
    await Promise.all(pending);
    return res;
  };
  return { env, send, call };
}

function ghostForm(to: string[], extra: Record<string, string> = {}): FormData {
  const form = new FormData();
  form.append("from", "Example Co <contact@example.com>");
  for (const t of to) form.append("to", t);
  form.append("subject", "Hi %recipient.name%");
  form.append("html", "<p>Hello %recipient.name%</p>");
  form.append("text", "Hello %recipient.name%");
  form.append("recipient-variables", JSON.stringify(Object.fromEntries(to.map((t) => [t, { name: t.split("@")[0] }]))));
  form.append("h:List-Unsubscribe", "<https://example.com/u/%recipient.name%>");
  form.append("h:Reply-To", "contact@example.com");
  form.append("o:tag", "ghost-email");
  form.append("o:tag", "bulk-email");
  form.append("v:email-id", "abc123");
  for (const [k, v] of Object.entries(extra)) form.set(k, v);
  return form;
}

function cfEvent(kind: string, messageId: string, recipient: string, extra: Partial<CfEmailEvent["payload"]> = {}): CfEmailEvent {
  return {
    type: `cf.email.sending.message.${kind}`,
    source: { domain: "example.com" },
    payload: { eventId: crypto.randomUUID(), messageId, recipient, ...extra },
    metadata: { eventTimestamp: new Date().toISOString() },
  };
}

async function deliver(env: never, events: CfEmailEvent[]) {
  const ack = vi.fn();
  await worker.queue({ messages: events.map((body) => ({ body })), ackAll: ack } as never, env);
  return ack;
}

describe("helpers", () => {
  it("refuses every request while SHIM_API_KEY is unset, including the literal api:undefined login", async () => {
    const { env } = setup();
    const noKey = { ...(env as object), SHIM_API_KEY: undefined } as never;
    const res = await worker.fetch(
      new Request(`${BASE}/events`, { headers: { authorization: `Basic ${btoa("api:undefined")}` } }),
      noKey,
      { waitUntil() {} } as unknown as ExecutionContext,
    );
    expect(res.status).toBe(500);
  });

  it("personalizes %recipient.x% and leaves unknown variables alone", () => {
    expect(personalize("Hi %recipient.name% %recipient.x%", { name: "Ann" })).toBe("Hi Ann %recipient.x%");
  });
  it("parses From with and without a display name", () => {
    expect(parseFrom("Example Co <contact@example.com>")).toEqual({ email: "contact@example.com", name: "Example Co" });
    expect(parseFrom("contact@example.com")).toBe("contact@example.com");
  });
  it("compares strings in constant time", () => {
    expect(timingSafeEqual("a", "a")).toBe(true);
    expect(timingSafeEqual("a", "b")).toBe(false);
  });
});

describe("auth", () => {
  it("rejects missing and wrong keys, and non-API paths", async () => {
    const { env } = setup();
    const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
    const anon = await worker.fetch(new Request(`${BASE}/events`), env, ctx);
    const wrong = await worker.fetch(new Request(`${BASE}/events`, { headers: { authorization: "Basic eDp4" } }), env, ctx);
    const other = await worker.fetch(new Request("https://mail.example.com/other", { headers: { authorization: AUTH } }), env, ctx);
    expect([anon.status, wrong.status, other.status]).toEqual([401, 401, 404]);
  });
});

describe("POST /messages", () => {
  it("sends one personalized message per recipient and returns a Mailgun-style id", async () => {
    const { call, send } = setup();
    const res = await call("/messages", { method: "POST", body: ghostForm(["ann@example.com", "bob@example.com"]) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { id: string; message: string };
    expect(body.id).toMatch(/^<\d+\.[0-9a-f-]+@example\.com>$/);
    expect(body.message).toBe("Queued. Thank you.");

    expect(send).toHaveBeenCalledTimes(2);
    const first = send.mock.calls[0][0] as Record<string, unknown>;
    expect(first).toMatchObject({
      to: "ann@example.com",
      from: { email: "contact@example.com", name: "Example Co" },
      subject: "Hi ann",
      html: "<p>Hello ann</p>",
      text: "Hello ann",
      replyTo: "contact@example.com",
      headers: { "List-Unsubscribe": "<https://example.com/u/ann>" },
    });
  });

  it("forwards only headers Cloudflare accepts: allowlist and X-*, not Sender", async () => {
    const { call, send } = setup();
    const form = ghostForm(["ann@example.com"], {
      "h:Sender": "contact@example.com",
      "h:Feedback-ID": "x:y",
      "h:X-Entity-Ref-ID": "42",
      "h:List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    });
    expect((await call("/messages", { method: "POST", body: form })).status).toBe(200);
    const headers = (send.mock.calls[0][0] as { headers: Record<string, string> }).headers;
    expect(Object.keys(headers).sort()).toEqual(["List-Unsubscribe", "List-Unsubscribe-Post", "X-Entity-Ref-ID"]);
  });

  it("accepts comma-separated `to` as well as repeated fields", async () => {
    const { call, send } = setup();
    const form = ghostForm([]);
    form.append("to", "ann@example.com, bob@example.com");
    form.set("recipient-variables", "{}");
    const res = await call("/messages", { method: "POST", body: form });
    expect(res.status).toBe(200);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("rejects batches over the recipient cap before sending anything", async () => {
    const { call, send } = setup();
    const to = Array.from({ length: MAX_RECIPIENTS + 1 }, (_, i) => `u${i}@example.com`);
    const res = await call("/messages", { method: "POST", body: ghostForm(to) });
    expect(res.status).toBe(400);
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects invalid recipient-variables and a missing `to`", async () => {
    const { call } = setup();
    const bad = await call("/messages", { method: "POST", body: ghostForm(["a@example.com"], { "recipient-variables": "{nope" }) });
    const none = await call("/messages", { method: "POST", body: ghostForm([]) });
    expect([bad.status, none.status]).toEqual([400, 400]);
  });

  it("returns 502 when every recipient fails, so Ghost can retry", async () => {
    const { call } = setup(vi.fn(async () => { throw new Error("domain not onboarded"); }));
    const res = await call("/messages", { method: "POST", body: ghostForm(["a@example.com"]) });
    expect(res.status).toBe(502);
    expect(((await res.json()) as { message: string }).message).toContain("domain not onboarded");
    const events = (await (await call("/events?event=failed")).json()) as { items: unknown[] };
    expect(events.items).toHaveLength(0);
  });

  it("records a permanent failed event for a recipient that fails while others succeed", async () => {
    let n = 0;
    const { call } = setup(vi.fn(async () => {
      if (n++ === 0) throw new Error("invalid recipient");
      return { messageId: "cf-ok" };
    }));
    const form = ghostForm(["bad@example.com", "good@example.com"], { "h:Message-Id": "<%recipient.id%.x@example.com>" });
    form.set("recipient-variables", JSON.stringify({ "bad@example.com": { id: "bad1" }, "good@example.com": { id: "good1" } }));
    const sent = await call("/messages", { method: "POST", body: form });
    expect(sent.status).toBe(200);
    const events = (await (await call("/events?event=failed")).json()) as { items: Record<string, unknown>[] };
    expect(events.items).toHaveLength(1);
    expect(events.items[0]).toMatchObject({ event: "failed", recipient: "bad@example.com", severity: "permanent" });
    expect(JSON.stringify(events.items[0])).toContain("bad1.x@example.com");
  });
});

describe("events", () => {
  it("serves a Cloudflare delivered event under the batch id Ghost knows", async () => {
    const { env, call } = setup(vi.fn(async () => ({ messageId: "cf-1" })));
    const res = await call("/messages", { method: "POST", body: ghostForm(["ann@example.com"]) });
    const { id } = (await res.json()) as { id: string };

    await deliver(env, [cfEvent("delivered", "cf-1", "ann@example.com", { delivery: { status: "delivered", smtpStatusCode: 250 } })]);

    const events = (await (await call("/events?event=delivered&ascending=yes&limit=300")).json()) as {
      items: Record<string, unknown>[];
      paging: { next: string };
    };
    expect(events.items).toHaveLength(1);
    expect(events.items[0]).toMatchObject({
      event: "delivered",
      recipient: "ann@example.com",
      tags: ["ghost-email", "bulk-email"],
      "user-variables": { "email-id": "abc123" },
      message: { headers: { "message-id": id.replace(/^<|>$/g, "") } },
    });
    expect(typeof events.items[0].timestamp).toBe("number");
    expect(events.paging.next).toMatch(/\/v3\/example\.com\/events\/[\d.]+_\d+$/);
  });

  it("matches events whether or not Cloudflare wraps the message id in angle brackets", async () => {
    const { env, call } = setup(async () => ({ messageId: "<cf-9@example.com>" }));
    const sent = (await (await call("/messages", { method: "POST", body: ghostForm(["ann@example.com"]) })).json()) as { id: string };
    await deliver(env, [cfEvent("delivered", "cf-9@example.com", "ann@example.com")]);
    const { items } = (await (await call("/events")).json()) as { items: { message: { headers: Record<string, string> } }[] };
    expect(items[0].message.headers["message-id"]).toBe(sent.id.replace(/^<|>$/g, ""));
  });

  it("pages ascending: following paging.next yields only newer events, and an empty page keeps its cursor", async () => {
    const { env, call } = setup(vi.fn(async () => ({ messageId: "cf-1" })));
    await call("/messages", { method: "POST", body: ghostForm(["ann@example.com"]) });
    await deliver(env, [cfEvent("delivered", "cf-1", "ann@example.com")]);

    const first = (await (await call("/events?event=delivered")).json()) as { items: unknown[]; paging: { next: string } };
    const token = first.paging.next.split("/").pop();
    const second = (await (await call(`/events/${token}?event=delivered`)).json()) as { items: unknown[]; paging: { next: string } };
    expect(first.items).toHaveLength(1);
    expect(second.items).toHaveLength(0);
    expect(second.paging.next.split("/").pop()).toBe(token);
  });

  it("filters by event type, tag and begin", async () => {
    const { env, call } = setup(vi.fn(async () => ({ messageId: "cf-1" })));
    await call("/messages", { method: "POST", body: ghostForm(["ann@example.com"]) });
    await deliver(env, [cfEvent("delivered", "cf-1", "ann@example.com"), cfEvent("complained", "cf-1", "ann@example.com")]);

    const get = async (qs: string) => ((await (await call(`/events?${qs}`)).json()) as { items: { event: string }[] }).items.map((i) => i.event);
    expect(await get("event=delivered")).toEqual(["delivered"]);
    expect(await get("event=delivered OR complained")).toHaveLength(2);
    expect(await get("tags=ghost-email")).toHaveLength(2);
    expect(await get("tags=ghost-email AND nope")).toHaveLength(0);
    expect(await get(`begin=${Date.now() / 1000 + 3600}`)).toHaveLength(0);
  });

  it("maps hard bounces to permanent failures and soft ones to temporary", async () => {
    const { env, call } = setup(vi.fn(async () => ({ messageId: "cf-1" })));
    await call("/messages", { method: "POST", body: ghostForm(["ann@example.com"]) });
    await deliver(env, [
      cfEvent("bounced", "cf-1", "ann@example.com", { bounce: { type: "hard", reason: "mailbox missing" }, delivery: { smtpStatusCode: 550, smtpResponse: "5.1.1 no such user", smtpEnhancedStatusCode: "5.1.1" } }),
      cfEvent("bounced", "cf-1", "ann@example.com", { bounce: { type: "soft" } }),
    ]);
    const { items } = (await (await call("/events?event=failed")).json()) as { items: Record<string, unknown>[] };
    expect(items.map((i) => i.severity)).toEqual(["permanent", "temporary"]);
    expect(items[0]).toMatchObject({
      reason: "mailbox missing",
      "delivery-status": { code: 550, message: "5.1.1 no such user", "enhanced-code": "5.1.1" },
    });
  });

  it("drops deferred events, ignores duplicates, and still serves unknown messages", async () => {
    const { env, call } = setup();
    const dup = cfEvent("delivered", "cf-unknown", "zed@example.com");
    const ack = await deliver(env, [cfEvent("deferred", "cf-unknown", "zed@example.com"), dup, dup]);
    expect(ack).toHaveBeenCalled();
    const { items } = (await (await call("/events")).json()) as { items: Record<string, unknown>[] };
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ event: "delivered", recipient: "zed@example.com", message: { headers: { "message-id": "cf-unknown" } } });
  });
});

describe("other Mailgun routes", () => {
  it("answers suppression removals and unknown routes with 200", async () => {
    const { call } = setup();
    expect((await call("/suppressions/bounces/a@example.com", { method: "DELETE" })).status).toBe(200);
    expect((await call("/tags", {})).status).toBe(200);
  });
});
