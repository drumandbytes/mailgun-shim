// Mailgun API shim for Ghost's bulk email, sending through Cloudflare Email Sending.
// Ghost (IPv6-only) -> this Worker -> env.EMAIL; Cloudflare's delivery events come back via a
// Queue and are served to Ghost as Mailgun events. Contract taken from Ghost's own fake Mailgun
// (e2e/helpers/services/mailgun/fake-mailgun-server.ts). No opens/clicks: Cloudflare has none.
//
// Secrets (`wrangler secret put`):
//   SHIM_API_KEY   what Ghost sends as bulkEmail__mailgun__apiKey (openssl rand -hex 32)

interface Env {
  DB: D1Database;
  EMAIL: SendEmail;
  SHIM_API_KEY: string;
}

// Cloudflare Email Sending queue event (cf.email.sending.message.*), fields used here only.
export interface CfEmailEvent {
  type: string;
  source: { domain: string };
  payload: {
    eventId: string;
    messageId: string;
    recipient: string;
    delivery?: { status?: string; smtpStatusCode?: number; smtpEnhancedStatusCode?: string; smtpResponse?: string };
    bounce?: { type?: string; reason?: string };
    failure?: { reason?: string };
    rejection?: { reason?: string };
  };
  metadata?: { eventTimestamp?: string };
}

// One Worker invocation sends the whole batch, so this is bounded by the subrequest limit.
// Set Ghost's bulkEmail__batchSize to this value.
// Not exported: workerd treats every non-function export of the entry module as a handler.
const MAX_RECIPIENTS = 50;
const RETENTION_SECONDS = 7 * 24 * 3600;
const PAGE_MAX = 300;
// Cloudflare Email Sending rejects the whole send for any custom header outside this list
// (plus X-*), e.g. Ghost's `Sender`. Anything else is dropped, From/To/Subject/Reply-To go
// through the API fields. Max 20 non-X headers.
const ALLOWED_HEADERS = new Set(
  [
    "In-Reply-To", "References", "Thread-Index", "Thread-Topic",
    "List-Unsubscribe", "List-Unsubscribe-Post", "List-Id", "List-Archive", "List-Help",
    "List-Owner", "List-Post", "List-Subscribe", "Precedence", "Auto-Submitted",
    "Content-Language", "Keywords", "Comments", "Importance", "Priority", "Sensitivity",
    "Organization", "Require-Recipient-Valid-Since", "Expires", "Reply-By", "Archived-At", "OTP-Token",
  ].map((h) => h.toLowerCase()),
);
const MAX_PLAIN_HEADERS = 20;
const X_HEADER = /^x-[a-z0-9_-]{1,98}$/i;

type Vars = Record<string, string>;

export function timingSafeEqual(a: string, b: string): boolean {
  let mismatch = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i % b.length);
  }
  return mismatch === 0;
}

export function personalize(template: string, vars: Vars): string {
  return template.replace(/%recipient\.([^%]+)%/g, (match, name: string) => vars[name] ?? match);
}

export function parseFrom(from: string): string | { email: string; name: string } {
  const m = from.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  return m && m[1] ? { email: m[2].trim(), name: m[1].trim() } : (m ? m[2].trim() : from.trim());
}

function mg(status: number, message: string, extra: Record<string, unknown> = {}): Response {
  return Response.json({ message, ...extra }, { status });
}

function authorized(req: Request, env: Env): boolean {
  const expected = `Basic ${btoa(`api:${env.SHIM_API_KEY}`)}`;
  return timingSafeEqual(req.headers.get("authorization") ?? "", expected);
}

interface NewEvent {
  id: string;
  domain: string;
  ts: number;
  type: "delivered" | "failed" | "complained";
  recipient: string;
  messageId: string;
  tags: string[];
  userVars: Vars;
  extra?: Record<string, unknown>;
}

function insertEvent(db: D1Database, e: NewEvent): D1PreparedStatement {
  return db
    .prepare(
      "INSERT OR IGNORE INTO events (id, domain, ts, type, recipient, message_id, tags, user_vars, extra) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(e.id, e.domain, e.ts, e.type, e.recipient, e.messageId, JSON.stringify(e.tags), JSON.stringify(e.userVars), JSON.stringify(e.extra ?? {}));
}

const stripBrackets = (id: string) => id.replace(/^<|>$/g, "");

async function handleSend(req: Request, env: Env, ctx: ExecutionContext, domain: string): Promise<Response> {
  const form = await req.formData();
  const field = (key: string): string => {
    const v = form.get(key);
    return typeof v === "string" ? v : "";
  };

  const to = form
    .getAll("to")
    .flatMap((v) => (typeof v === "string" ? v.split(",") : []))
    .map((s) => s.trim())
    .filter(Boolean);
  if (to.length === 0) return mg(400, "to parameter is missing");
  if (to.length > MAX_RECIPIENTS) {
    return mg(400, `at most ${MAX_RECIPIENTS} recipients per request; set bulkEmail__batchSize to ${MAX_RECIPIENTS}`);
  }

  let recipientVars: Record<string, Vars> = {};
  try {
    recipientVars = JSON.parse(field("recipient-variables") || "{}");
  } catch {
    return mg(400, "recipient-variables is not valid JSON");
  }

  const headers: Record<string, string> = {};
  const userVars: Vars = {};
  for (const [key, value] of form.entries()) {
    if (typeof value !== "string") continue;
    if (key.startsWith("h:")) headers[key.slice(2)] = value;
    else if (key.startsWith("v:")) userVars[key.slice(2)] = value;
  }
  const tags = form.getAll("o:tag").filter((t): t is string => typeof t === "string");
  const replyTo = Object.entries(headers).find(([k]) => k.toLowerCase() === "reply-to")?.[1];
  const forwarded = Object.entries(headers).filter(([k]) => X_HEADER.test(k) || ALLOWED_HEADERS.has(k.toLowerCase()));
  let plain = 0;
  const kept = forwarded.filter(([k]) => X_HEADER.test(k) || ++plain <= MAX_PLAIN_HEADERS);
  const callerMessageId = Object.entries(headers).find(([k]) => k.toLowerCase() === "message-id")?.[1];

  // Mailgun returns one id per request; Ghost matches events to it through message.headers.message-id.
  const batchId = callerMessageId ?? `<${Date.now()}.${crypto.randomUUID()}@${domain}>`;
  const from = parseFrom(field("from"));

  const results = await Promise.allSettled(
    to.map(async (recipient) => {
      const vars = recipientVars[recipient] ?? {};
      const sent = await env.EMAIL.send({
        to: recipient,
        from,
        subject: personalize(field("subject"), vars),
        html: personalize(field("html"), vars),
        text: personalize(field("text"), vars),
        ...(replyTo ? { replyTo: personalize(replyTo, vars) } : {}),
        headers: Object.fromEntries(kept.map(([k, v]) => [k, personalize(v, vars)])),
      });
      // The binding returns "<id@domain>"; queue events may not wrap it, so key on the bare id.
      return { recipient, cfMessageId: stripBrackets(sent.messageId), messageId: stripBrackets(personalize(batchId, vars)) };
    }),
  );

  const now = Date.now() / 1000;
  const statements: D1PreparedStatement[] = [];
  const failures: D1PreparedStatement[] = [];
  let sentCount = 0;
  let firstError = "";
  results.forEach((result, i) => {
    if (result.status === "fulfilled") {
      sentCount++;
      const { recipient, cfMessageId, messageId } = result.value;
      statements.push(
        env.DB
          .prepare("INSERT OR REPLACE INTO sends (cf_message_id, message_id, domain, recipient, tags, user_vars, created) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .bind(cfMessageId, messageId, domain, recipient, JSON.stringify(tags), JSON.stringify(userVars), now),
      );
    } else {
      const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
      firstError ||= reason;
      failures.push(
        insertEvent(env.DB, {
          id: crypto.randomUUID(),
          domain,
          ts: now,
          type: "failed",
          recipient: to[i],
          messageId: stripBrackets(personalize(batchId, recipientVars[to[i]] ?? {})),
          tags,
          userVars,
          extra: { severity: "permanent", reason: "bounce", "delivery-status": { code: 550, message: reason } },
        }),
      );
    }
  });
  // All failed = broken setup, Ghost gets a 502 and retries: no per-recipient failures to record.
  if (sentCount > 0) statements.push(...failures);
  statements.push(env.DB.prepare("DELETE FROM events WHERE ts < ?").bind(now - RETENTION_SECONDS));
  statements.push(env.DB.prepare("DELETE FROM sends WHERE created < ?").bind(now - RETENTION_SECONDS));
  ctx.waitUntil(env.DB.batch(statements));

  // Every send failing means the setup is broken (binding, domain, sender), not bad addresses:
  // let Ghost see an error and retry instead of marking the whole batch failed.
  if (sentCount === 0) return mg(502, `Email Sending rejected the batch: ${firstError}`);
  return Response.json({ id: batchId, message: "Queued. Thank you." });
}

interface Cursor {
  ts: number;
  seq: number;
}

function parsePageToken(token: string | undefined): Cursor | null {
  const m = token?.match(/^(-?[\d.]+)_(\d+)$/);
  return m ? { ts: Number(m[1]), seq: Number(m[2]) } : null;
}

interface EventRow {
  seq: number;
  id: string;
  ts: number;
  type: string;
  recipient: string;
  message_id: string;
  tags: string;
  user_vars: string;
  extra: string;
}

// Ghost always pages ascending; mailgun.js reuses the last path segment of paging.next as the page id.
export async function listEvents(db: D1Database, url: URL, domain: string, page: string | undefined): Promise<Response> {
  const q = url.searchParams;
  const types = q.get("event")?.split(" OR ").map((t) => t.trim()).filter(Boolean) ?? [];
  const tags = q.get("tags")?.split(" AND ").map((t) => t.trim()).filter(Boolean) ?? [];
  const nowSeconds = Date.now() / 1000;
  const end = Math.min(q.get("end") ? Number(q.get("end")) : Infinity, nowSeconds);
  const limit = Math.min(Math.max(Number(q.get("limit")) || 100, 1), PAGE_MAX);
  const cursor = parsePageToken(page);

  const where = ["domain = ?", "ts <= ?"];
  const args: (string | number)[] = [domain, end];
  if (q.get("begin")) {
    where.push("ts >= ?");
    args.push(Number(q.get("begin")));
  }
  if (cursor) {
    where.push("(ts > ? OR (ts = ? AND seq > ?))");
    args.push(cursor.ts, cursor.ts, cursor.seq);
  }
  if (types.length) {
    where.push(`type IN (${types.map(() => "?").join(", ")})`);
    args.push(...types);
  }
  for (const tag of tags) {
    where.push("EXISTS (SELECT 1 FROM json_each(events.tags) WHERE value = ?)");
    args.push(tag);
  }

  const { results } = await db
    .prepare(`SELECT * FROM events WHERE ${where.join(" AND ")} ORDER BY ts, seq LIMIT ?`)
    .bind(...args, limit)
    .all<EventRow>();

  const items = results.map((r) => ({
    id: r.id,
    event: r.type,
    timestamp: r.ts,
    recipient: r.recipient,
    tags: JSON.parse(r.tags) as string[],
    "user-variables": JSON.parse(r.user_vars) as Vars,
    message: { headers: { "message-id": r.message_id } },
    ...(JSON.parse(r.extra) as Record<string, unknown>),
  }));

  const last = results.at(-1);
  const next = last ? `${last.ts}_${last.seq}` : cursor ? `${cursor.ts}_${cursor.seq}` : "start";
  const pageUrl = (token: string) => `${url.origin}/v3/${domain}/events/${token}`;
  return Response.json({
    items,
    paging: { first: pageUrl("start"), last: pageUrl("start"), previous: pageUrl(page ?? "start"), next: pageUrl(next) },
  });
}

interface SendRow {
  message_id: string;
  recipient: string;
  tags: string;
  user_vars: string;
}

// Cloudflare event -> Mailgun event. Deferred is not terminal, so it is dropped.
export async function handleQueue(batch: MessageBatch<CfEmailEvent>, env: Env): Promise<void> {
  const statements: D1PreparedStatement[] = [];
  for (const msg of batch.messages) {
    const { type, payload, source, metadata } = msg.body;
    const kind = type.replace("cf.email.sending.message.", "");
    const send = await env.DB
      .prepare("SELECT message_id, recipient, tags, user_vars FROM sends WHERE cf_message_id = ?")
      .bind(stripBrackets(payload.messageId))
      .first<SendRow>();
    const base = {
      id: payload.eventId,
      domain: source.domain,
      ts: metadata?.eventTimestamp ? Date.parse(metadata.eventTimestamp) / 1000 : Date.now() / 1000,
      recipient: send?.recipient ?? payload.recipient,
      messageId: send?.message_id ?? payload.messageId,
      tags: send ? (JSON.parse(send.tags) as string[]) : [],
      userVars: send ? (JSON.parse(send.user_vars) as Vars) : {},
    };
    const status = payload.delivery;
    const deliveryStatus = {
      code: status?.smtpStatusCode ?? 0,
      message: status?.smtpResponse ?? "",
      ...(status?.smtpEnhancedStatusCode ? { "enhanced-code": status.smtpEnhancedStatusCode } : {}),
    };

    if (kind === "delivered") {
      statements.push(insertEvent(env.DB, { ...base, type: "delivered" }));
    } else if (kind === "bounced") {
      const hard = payload.bounce?.type === "hard";
      statements.push(
        insertEvent(env.DB, {
          ...base,
          type: "failed",
          extra: { severity: hard ? "permanent" : "temporary", reason: payload.bounce?.reason ?? "bounce", "delivery-status": deliveryStatus },
        }),
      );
    } else if (kind === "failed" || kind === "rejected") {
      const reason = payload.failure?.reason ?? payload.rejection?.reason ?? kind;
      statements.push(
        insertEvent(env.DB, { ...base, type: "failed", extra: { severity: "permanent", reason, "delivery-status": { ...deliveryStatus, message: deliveryStatus.message || reason } } }),
      );
    } else if (kind === "complained") {
      statements.push(insertEvent(env.DB, { ...base, type: "complained" }));
    }
  }
  if (statements.length) await env.DB.batch(statements);
  batch.ackAll();
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const m = url.pathname.match(/^\/v3\/([^/]+)\/([^/]+)(?:\/(.*))?$/);
    if (!m) return mg(404, "not found");
    // Fail closed: with no key set, `api:undefined` would otherwise be a valid login.
    if (!env.SHIM_API_KEY) return mg(500, "SHIM_API_KEY is not set");
    if (!authorized(req, env)) return mg(401, "Forbidden");
    const [, domain, resource, rest] = m;

    if (resource === "messages" && req.method === "POST") return handleSend(req, env, ctx, domain);
    if (resource === "events" && req.method === "GET") return listEvents(env.DB, url, domain, rest);
    if (resource === "suppressions" && req.method === "DELETE") return mg(200, "Suppression removed");
    // Ghost's fake Mailgun answers every other route with 200, so the real API is assumed lenient too.
    return mg(200, "OK");
  },
  queue: handleQueue,
} satisfies ExportedHandler<Env, CfEmailEvent>;
