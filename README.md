# mailgun-shim

A Cloudflare Worker that speaks the parts of the Mailgun API that [Ghost](https://ghost.org) uses for newsletters and sends the mail
through [Cloudflare Email Sending](https://developers.cloudflare.com/email-service/). Point Ghost's bulk-email settings at it and you
can send newsletters without a Mailgun account, from a server that has no IPv4 route to Mailgun.

The contract is copied from Ghost's own fake Mailgun server (`e2e/helpers/services/mailgun/fake-mailgun-server.ts`).

## What it implements

- `POST /v3/{domain}/messages`: splits Ghost's batch (`to` plus `recipient-variables`) into one `env.EMAIL.send()` per recipient and
  answers `{id, message}`. At most **50 recipients per request**: set Ghost's `bulkEmail__batchSize` to 50. If every recipient fails
  it answers 502 so Ghost retries; a single failure becomes a permanent `failed` event.
- `GET /v3/{domain}/events[/{page}]`: serves events from D1 in Mailgun's shape and paging.
- A Queue consumer turns Cloudflare's `message.delivered|bounced|failed|rejected|complained` events into Mailgun's
  `delivered`, `failed` and `complained`. Deferred events are dropped. Events are matched to Ghost's batch id through the id
  `send()` returns, and kept for 7 days.
- Auth is HTTP basic with `api:<SHIM_API_KEY>`, as Ghost's Mailgun client sends it.

**Not implemented:** opens and clicks (Cloudflare does not report them, so Ghost's newsletter stats show delivery and bounces only),
suppression lists, templates, stored messages, domains and every other Mailgun endpoint.

The shim forwards only the custom headers Cloudflare allows (its allowlist plus `X-*`, at most 20 others). Anything else, such as
Ghost's `Sender`, is dropped, because Cloudflare rejects the whole send otherwise.

## Set up

Needs a sending domain onboarded to Email Sending (`npx wrangler email sending enable example.com`) and a Cloudflare account on a plan
that has Workers, D1 and Queues.

```sh
npm ci
./setup.sh example.com <zone-id> mail.example.com
```

`setup.sh` creates the D1 database and the queue, applies the migration, subscribes the queue to the domain's delivery events, adds the
`routes` entry for the host to `wrangler.toml`, deploys, generates `SHIM_API_KEY` and prints it. The host must not sit on a zone with
Bot Fight Mode on, because it challenges Ghost's server.

Then point Ghost at it (environment variables, or the matching `config.production.json` keys):

```
bulkEmail__mailgun__baseUrl=https://mail.example.com/v3
bulkEmail__mailgun__apiKey=<the printed SHIM_API_KEY>
bulkEmail__mailgun__domain=example.com
bulkEmail__batchSize=50
```

Check it end to end with `SHIM_API_KEY=... ./smoke.sh you@example.net https://mail.example.com example.com`: it sends one message
and polls its delivery event.

## Troubleshooting

- `401` from the shim: Ghost's `apiKey` does not match `SHIM_API_KEY`. Reset it with `npx wrangler secret put SHIM_API_KEY` and update Ghost.
- `500 SHIM_API_KEY is not set`: the secret is missing on the Worker. The shim refuses every request until it is set.
- Ghost shows every send as failed: the `from` domain is not onboarded to Email Sending (`npx wrangler email sending list`).
- No delivered or bounced stats: the queue is not subscribed to the domain's delivery events (rerun the subscription step in `setup.sh`), or the events are older than 7 days.
- Newsletters stall at large lists: batch size above 50, or your Email Sending daily quota is used up.
- Anything else: `npx wrangler tail` while you send.

## Develop

```sh
npm test            # real SQL on node:sqlite, mocked EMAIL binding
npm run typecheck
wrangler d1 migrations apply mailgun-shim --local && wrangler dev --local --var SHIM_API_KEY:x
```

## Limits worth knowing

- One Worker invocation sends a whole batch, which is bounded by the subrequest limit; that is why the batch size is 50.
- Cloudflare Email Sending has its own daily sending quota. Check it against your list size before a large send.
- The shim is built for Ghost. Other Mailgun clients may need endpoints it does not have.

## License

[MIT](LICENSE)
