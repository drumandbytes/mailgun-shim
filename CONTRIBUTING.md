# Contributing

Bug reports, fixes and small features are welcome. For anything larger, open a Discussion or an issue first so we agree on the shape before you write it.

## Setup

```sh
npm ci
npm test && npm run typecheck
```

Tests run without a Cloudflare account. A behaviour change needs a test that fails without it.

## Pull requests

- One change per PR. Explain why in the description, not only what.
- CI must pass: tests, typecheck and the zizmor workflow check.
- Keep secrets, private account IDs and personal domains out. Use `example.com` in tests and docs.
- PRs are squash-merged, so the title becomes the commit message. Use a prefix: `fix:`, `feat:`, `docs:`, `ci:`.

## Questions

Use [Discussions](../../discussions) for questions and setup help. Issues are for bugs and concrete feature requests.

## Security

Don't open a public issue for a vulnerability. See [SECURITY.md](SECURITY.md).
