# Webhooks

Let another service, a script or a browser bookmark start work in a session with one request, instead of someone typing the prompt. Each webhook is a thing in a session, with its own address, token and history.

**Experimental.** Marked experimental on 2026-12-29. The webhook address is token-protected, and a script runs in the sandbox. Still, treat the address as a secret and review its script before sharing the URL outside your own services.

[![A webhook's page showing its address with Copy URL, Copy URL with token and Copy bookmarklet, then its delivery settings.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/webhooks-thing.png)](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/webhooks-thing.png)

## Create a webhook

Open **Webhooks** from the session menu and choose **New webhook**. You can also add one from the session's **New** menu, under **Configuration**. A webhook delivers only to the session it lives in. If you move it out of a session, it stops delivering and its page says so until you move it back.

Open the webhook from the session's **Webhooks** pane to copy its address and token, set what it accepts, add an optional script and review its history. To try one before any sender has the address, choose **Insert example** in its empty script editor, then **Run test** under **Test**. The test runs the script on a sample request and sends nothing to a model. Configuring and testing need **Edit** on the webhook.

New webhooks accept `POST` only and use the session's own model and folder. On the webhook's page you can:

- turn it off, or accept `GET` as well as `POST`;
- enforce a model the session offers, and a working folder;
- set its own rate limit, in requests per minute. Only people can change this; `0` applies only the Pi-wide limit.

Webhooks apply the chosen folder and model to the main conversation before submitting a prompt. Other webhook deliveries to that conversation cannot interleave these changes. The settings persist, even if a later step fails. A busy agent queues the prompt as a follow-up; queued prompts share the conversation's settings.

## Copy the address and token

**Address** lists the webhook's URL once for this page's address and once for each host name in **Public address**. **Copy URL** copies an address without the token. With Edit on the webhook you also get:

- **Copy URL with token** adds `?token=` for clients that cannot set headers.
- **Copy bookmarklet** copies a bookmarklet that sends the current page's address, title and selection. If the webhook only accepts `GET`, it sends the address and title. Paste it as a new bookmark's URL.
- **Copy token** copies the key alone. Send it as `Authorization: Bearer <token>`.
- **Rotate token** issues a new token after you confirm. The old token, URLs and bookmarklets stop working at once.

Pi stores the token in its vault. Anyone with it can send prompts to the session, so share it only with trusted senders. Use a session with only the permissions the automation needs. Prefer the Bearer header: a token in a query string can appear in browser history and proxy logs. Clipboard access requires a secure browser context, such as HTTPS or localhost.

## Requests

Send `GET` or `POST` to `/x/rcarmo.webhooks/<webhook id>`. Responses are JSON.

| Status | Meaning |
| --- | --- |
| `200` | Sent to the session, or a repeated delivery ID (`duplicate: true`). |
| `202` | The script returned no prompt. Nothing was sent. |
| `401` | No token, a wrong token, or no such webhook. These look the same. |
| `403` | The webhook is off. |
| `405` | This webhook does not accept the requested `GET` or `POST`. |
| `413` | The body is larger than the Pi-wide maximum. |
| `429` | A rate limit was reached. `Retry-After` gives the seconds to wait. |
| `502` | The script failed or the session could not take the prompt. |

Requests without a valid token cannot run the script, reach a model or enter the history. After 30 refused token attempts from one peer in a minute, requests that supply a token receive `429`. Pi counts by the connection's peer address; clients behind the same reverse proxy can share that limit. Send `x-pi-delivery-id` or `Idempotency-Key` to recognise retries of a completed delivery while it is in history.

## Scripts

A script is optional JavaScript, edited with syntax highlighting. It runs in the code mode sandbox in the session's worker, for at most 10 seconds and 32 MiB, with no network, files, timers, modules or tools. It receives `request` with `method`, `path`, `query`, `headers`, `body`, `json`, `webhook` and `receivedAt`. The token, `Authorization`, `Cookie` and `Proxy-Authorization` are removed. It can call `crypto.hash`, `crypto.hmac`, `crypto.timingSafeEqual`, `crypto.randomUUID`, `crypto.randomBytes` and `crypto.encode`.

```js
const expected = await crypto.hmac({ key: "shared-secret", data: request.body });
if (!(await crypto.timingSafeEqual({ a: expected, b: request.headers["x-signature"] ?? "" }))) return null;
return { prompt: `Review the ${request.json.type} event.`, repository: request.json.repository?.full_name };
```

Return `{ prompt, ...data }` to send `prompt` with the other keys attached as JSON. Return `null` to ignore the request. The prompt and its data may be at most 24,000 characters; a longer result fails rather than being cut. Without a script, the method, query and body are sent as a framed prompt, with up to 16,000 characters of body.

[![The script editor with a highlighted draft, and a test result showing the prompt the draft returned.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/webhooks-script.png)](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/webhooks-script.png)

**Insert example** fills an empty editor. **Run test** under **Test** runs the unsaved draft, or the saved script, on a sample request and shows the prompt, returned value and console output. Testing sends nothing to a model.

## Limits and history

**Your preferences → Webhooks** shows the Pi-wide limits: the largest request body (64 KiB by default, 1 KiB to 1 MiB) and requests per minute across all webhooks (60 by default). People at Admin of Pi can change them. Agents cannot.

The webhook's page lists up to 50 invocations from the past 30 days. Pi keeps the history in `webhooks/invocations.sqlite` under its data directory. Each row has a status and up to 280 characters from the POST body or GET query, with the webhook token removed. Webhook viewers can read these previews, so keep other secrets out of the request. Deleting the webhook removes its history and retires its vault token.

## How it works

The server checks the token and limits before the session's worker runs the script and submits the prompt.

```mermaid
---
config:
  flowchart:
    curve: step
---
flowchart LR
  Sender["Request"] --> Check
  subgraph Server["Pi server"]
    Check["`**Admit request**
Token and limits`"]
  end
  subgraph Worker["Session worker"]
    Script["`**Prepare prompt**
Optional script`"] --> Submit["Submit prompt"]
  end
  Check --> Script
```

## Who may do what

| Action | Viewer | Editor | Agents in the session |
| --- | --- | --- | --- |
| Read settings, script, address and history | Yes | Yes | Yes |
| Configure, copy or rotate the token, test | No | Yes | Yes |
| Set the webhook's rate limit | No | Yes | No |
| Change the Pi-wide limits | No | No (Admin of Pi only) | No |

A session's own agents are Editors of things in their session. [The agent guide](docs/agent-guide.md) lists their tools.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.webhooks
```
