# Changelog

## [0.1.1] - 2026-12-29

- Mark the plugin experimental and say so at the top of its README. No behaviour change.

## [0.1.0] - 2026-12-29

- Add incoming webhooks as things that live in a session and deliver to it, at `/x/rcarmo.webhooks/<webhook id>` on every admitted host name.
- Keep tokens in Pi's vault and accept a Bearer header or `?token=` for bookmarklets. Without the token, no script runs and no model is invoked.
- Add optional JavaScript scripts in the code mode sandbox with `crypto.*` helpers, a highlighted editor and draft testing.
- Add copy actions for the URL, the URL with its token, a bookmarklet and the token, plus token rotation.
- Add Pi-wide body size and rate limits in Your preferences → Webhooks, a people-only per-webhook rate limit, and `429` with `Retry-After`.
- Add the Webhooks side pane, 30-day invocation history and agent tools to make, inspect, configure, test and reveal webhooks.
