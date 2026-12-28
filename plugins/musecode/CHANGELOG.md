# Changelog

## [0.1.0] - 2026-12-28

- New Muse Code model provider (`rcarmo.musecode`, default off): Muse Spark 1.3, Muse Wonder, Muse Wonder Full and Muse Spark 1.2 through the locally installed `muse` command and its own subscription login.
- Availability states for a missing command, a logged-out command, and API-key variables that would move billing off the subscription, each with setup instructions.
- Contributor mode explicit on every request, off by default, chosen when the provider is made and shown in Settings with its training warning.
- Allowance reporting from `muse usage --json`: 5-hour and weekly windows with reset times on the provider's Settings page, refreshed on checks and after answers.
- Prototype transport: one text-only `muse exec --json` run per request (writes and shell disabled, history carried as text). Native tool-call bridging over the Muse Session Protocol is deferred.
