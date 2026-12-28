# Use Muse Code models through the local muse command

Muse Code provides Muse Spark and Wonder models in Pi Roam through the `muse` command installed on the Pi's machine, using that command's own Muse Code subscription login. It is a model provider, not an agent tool surface: there are no `rcarmo__musecode__*` tools to call.

## Setup is a person-only step

Installing Muse Code, logging in with a subscription, and adding the provider in Settings are steps only a person can take in the UI and terminal. The plugin never reads or stores Muse Code credentials; the command owns its login. If the Pi was started with `META_API_KEY` or `MODEL_API_KEY` set, the provider refuses to authorize, because Muse Code would bill per token instead of against the subscription — tell the person rather than trying to work around it.

## Contributor mode

Muse Code subscriptions default to Contributor mode, where Meta may train on prompts, code and outputs in exchange for more usage. This plugin passes `--contributor-mode` explicitly on every request and defaults it off. It is chosen when the provider is made and shown on the provider's Settings page; do not claim it is on or off without checking that page.

## Limits to state plainly

Each request is one text-only `muse exec --json` run with writes and shell disabled, so the model cannot call Pi Roam session tools through this provider, prompt-cache prefix stability is not preserved, and per-answer token usage is not reported. The 5-hour and weekly allowance windows on the Settings page are the meter that matters. The Muse Session Protocol follow-up is tracked in issue #337.
