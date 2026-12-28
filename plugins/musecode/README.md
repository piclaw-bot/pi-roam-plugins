# Muse Code


Meta Muse Spark and Wonder models in Pi Roam through the `muse` command installed on the Pi's machine, with that command's own Muse Code subscription login. No pi-roam plugin wrapped Muse Code before this one; the shape follows the Claude Code provider pattern (a model provider over a locally installed CLI), adapted to Muse Code's subscription lock: a Muse Code subscription key is accepted only from the Muse Code client, so every request goes through the command itself rather than the Model API.

[![Muse Code provider settings with sample data: logged in on a Power Usage plan, 35% of the 5-hour allowance and 90% of the weekly allowance used, Contributor mode off.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/musecode-settings.png)](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/musecode-settings.png)

## Setup

1. Install Muse Code on the Pi's machine: `curl -fsSL https://dev.meta.ai/install.sh | bash` (macOS/Linux).
2. Log in with your subscription: run `muse`, then `/login` (or `muse login`).
3. Enable this plugin, then add a Muse Code provider in Settings. Its page shows whether the command is present and logged in, the plan tier, and the 5-hour and weekly allowance from `muse usage --json`.

The plugin never reads or stores Muse Code credentials; the command owns its login. If the Pi was started with `META_API_KEY` or `MODEL_API_KEY` set, the provider refuses to authorize, because Muse Code would bill per token instead of against the subscription.

## Contributor mode

Muse Code subscriptions default to Contributor mode, where Meta may train on your prompts, code and outputs in exchange for more usage. This plugin passes `--contributor-mode` explicitly on every request and defaults it **off**. It is chosen when the provider is made (`contributor: true` opts in) and shown on the provider's Settings page.

## Models

Muse Spark 1.3, Muse Wonder, Muse Wonder Full (Power/Maximum plans only; the command refuses it on other plans) and Muse Spark 1.2, from a bundled catalogue snapshot. Cost shows as zero because the plan is flat-rate; allowance windows are the meter that matters.

## Prototype limits

This is a prototype transport. Each request is one `muse exec --json` run with writes and shell disabled, so Pi Roam keeps tool execution and the command answers text only. Conversation history is carried as text in the prompt, which means:

- Pi Roam tool calls are not bridged into the model yet; the model cannot call session tools through this provider.
- Prompt-cache prefix stability is not preserved across turns.
- Token usage per answer is not reported (the allowance reading is).

The follow-up is the Muse Session Protocol (`muse serve` via `@muse-code/sdk`), the route pi's own Muse Code subscription providers take, where the toolset can be replaced with Pi Roam's tools over a loopback MCP bridge and sessions resume instead of re-sending history.

Tracked in issue #337.
