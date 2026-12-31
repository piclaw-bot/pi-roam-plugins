# Gitea Tracker

See what changed across the repositories on your own Gitea server in one place, instead of opening each one. The tracker is for Pi owners.

[![Tracked repositories with issue and pull request status, daily charts including commits, recent commits, grouped branch pushes, releases and the refresh toolbar.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/gitea-pane.png)](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/gitea-pane.png)

## Connect and choose repositories

1. Open **Your preferences → Gitea Tracker** as a Pi owner.
2. Enter the **HTTPS origin**, such as `https://git.example.com` or `https://gitea.local`. Use the server origin without a repository path. Leave **Allow self-signed TLS** off for a normally trusted server or one with an issuing CA configured below. For a standalone self-signed certificate, enable it only on a trusted network. With this option and no configured CA, Pi checks the hostname and validity dates before sending the token. It remembers the certificate on a successful connection and requires the same one on later requests.
3. Enter a Gitea personal access token in **Access token** and choose **Connect**. The tracker stores it on the Pi server using Pi Secrets. For tracking, use `read:user`, `read:repository` and `read:issue`. Commenting needs `write:issue`. Forking and editing need `write:repository`. Personal repository creation needs `write:user` and `write:repository`; organisation repository creation needs `write:organization`. The account also needs permission for the operation.
4. Search **Available repositories** by owner or name and move your selection to **Tracked repositories**. The list comes from the connected Gitea account. You can track up to 30 repositories.

Pi owners share the connection, selection and refresh schedule. Confirming a reconnect or disconnect clears the selection, schedule and cached activity. Other session viewers cannot read the tracker data.

## Trust a private certificate authority

If Gitea renews its certificate regularly, the Pi server operator can trust its issuing certificate authority (CA) for that HTTPS origin. The tracker then accepts replacement certificates automatically after checking the chain and hostname. This works for existing connections, including those with a saved certificate. **Do not reconnect** to apply it.

1. Obtain one public CA certificate (root or intermediate) from the administrator. Verify its SHA-256 fingerprint through an independent trusted channel. Never copy a private key or import a certificate from an unverified connection.
2. In the Pi server’s data directory, create a temporary file in `gitea/` beside `tracker.json`. Use a regular file readable only by the Pi service account (mode `0600`). Write a JSON object with exactly these fields:
   - `origin`: the exact HTTPS origin, for example `https://git.example.com:8443`. Use a lowercase hostname, omit port 443 and leave off the trailing slash.
   - `ca`: the single PEM certificate as a JSON string, with newlines escaped as `\n`.
   - `fingerprint`: the verified SHA-256 fingerprint of the CA certificate, in uppercase colon-separated hex as printed after `=` by `openssl x509 -in ca.pem -noout -fingerprint -sha256`.
3. Rename the temporary file to `trust.json` in the same directory. The next operation uses the CA without changing the saved token, certificate, repositories or schedule. Choose **Refresh now** to check immediately.

For this origin the configured CA takes precedence over both the checkbox and any saved certificate. Invalid configuration or an expired CA stops requests. Replace the file atomically before the CA expires or changes. Removing it restores the saved certificate check, or normal system trust if no certificate was saved. New connections made with a configured CA do not save a server certificate.

## Read recent activity

Choose **+ → Gitea Tracker** in a session to see recent issues, pull requests, commits, branch pushes and releases from your tracked repositories. The pane groups issues and pull requests updated in the past 24 hours by repository, in the same table as GitHub Tracker: number, title, then fixed columns for actions and age. Gitea’s state and comment count sit after the title. In a pane narrower than about 38rem they join the number line above a two-line title. Commits and releases use compact tables like branch pushes. A commit message stays beside its hash at every width, and the author moves under the message in a narrow column. The 30-day charts show daily star samples, counts of issues and pull requests created on each UTC day, and commits from Gitea’s date-filtered default-branch history, grouped by commit time. Each refresh requests up to 10 pages of 50 commits from Gitea for the chart. Missing samples and incomplete reads appear as gaps.

**Commits on** shows up to five entries from the first page of the default branch, using commit time. **Branch pushes** shows up to five recorded branch push events from Gitea's repository activity feed, using the event time. The table shows each branch once and gives each push its own row, newest first within each branch. Gitea reports the commit count for each push; different pushes can include the same commits. An older commit can appear in a new push. The feed can omit events because of Gitea's visibility settings. The tracker checks up to three pages of 20 events and marks an incomplete scan. It excludes tags, mirrors and the separate branch-creation entries. **Published releases** uses publication time and reads up to five entries from the first page. All three feeds use the same rolling 24-hour window.

**Last 24 hours** shows only repositories with a reported issue or pull request update, default-branch commit, branch push or published release in that window. Chart history and empty feeds do not count. A repository with activity stays visible when you hide its activity type in **Activity display**. On visible repositories, the commit and push sections distinguish an empty sample, a failed or unavailable read, and a retained sample marked stale. On upgrade from 0.2.0, the tracker refreshes all watched repositories once at the next allowed scheduled check, even if it already checked during that hour. A paused or out-of-hours schedule still waits; **Refresh now** can run the check manually.

Use **Refresh now** to check tracked repositories immediately or set **Refresh hourly**, **From** and **Until** in preferences. The schedule uses the Pi server’s time zone. The end hour is excluded; equal hours run all day. When a refresh fails, the pane marks any retained results as stale. If the server rate-limits the tracker, wait until the indicated time before refreshing again.

A refresh reads at most 20 pages of issues and pull requests per repository for the previous 30 days. The recent list keeps up to 300 items per repository; a notice identifies a clipped list.

## Browse older issues and pull requests

Below the recent activity, **Browse older items** reads one page of up to 25 issues or pull requests at a time from a tracked repository, beyond the recent window. Choose the repository, item type and state, then **Browse**; **Previous page** and **Next page** each read one further page, up to page 100. Nothing is fetched until you ask, and browsing does not change the refresh schedule or write pages to the tracker cache. The page shows the repository's visibility, archived status, default branch, open issue count, stars and description as reported to the connected account. Visibility is unverified when Gitea omits the internal visibility flag on a repository it does not mark private.

Choose **Show details** on a browsed item to inspect it like a recent item, including a pull request diff. Only items you have just browsed can be inspected this way; the tracker forgets the list after 15 minutes, when tracking or the connection changes, or when refresh marks a repository unavailable. Refresh successfully before browsing an unavailable repository again. Browsed items have no **Send to Agent** action: sharing still requires a recent public observation and a fresh anonymous check, exactly as for recent rows. Only Pi owners can browse, and only repositories they already track.

## Choose what the pane shows

To choose which charts and activity appear, use the gear in the tracker toolbar (**Gitea Tracker preferences**). **Activity display** is the first section. You can also reach it from **Your preferences → Gitea Tracker**. All five options start on:

- **Stars** shows the 30-day star series where the tracker has observations.
- **Issues** shows recent issue rows and their header count, and the 30-day series of issues opened.
- **Pull requests** shows recent PR rows and their header count, and the 30-day series of PRs opened.
- **Commit chart** shows the 30-day series of default-branch commits.
- **Commits** shows the sampled default-branch commit feed and its status.

Changes apply to open panes and Pi saves them as personal preferences. Turning every option off still shows branch pushes and releases where available. These options leave the shared connection, token, repository selection and refresh schedule unchanged.

## Inspect an issue or change

Choose **Show details**, the arrow on an issue or pull request row. The pane reads its description and up to 12 conversation comments. For a pull request it also shows base, head and merge base when available, total changes reported by Gitea, and the first page of reviews and changed filenames, with up to 12 entries each. File rows show status and line counts where available. Descriptions and comments render Markdown inside the details. Long bodies are shortened and images appear as links.

Choose the **View diff** icon on a commit, or **View diff** in pull request details to read the current unified diff. The pane uses the old and new filenames to colour supported source languages on each side. Other files stay plain, and `+` and `-` identify changes in either view. Focus the patch to scroll it with the keyboard. The pane requests text only, up to 128 KiB and 2,000 lines. Follow the item title or commit link for the full view on Gitea. Details and diffs load on demand and are not written to the tracker cache. Only Pi owners can read them.

[![Pull request details with base and head, changed file totals, a unified diff, comments and reviews.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/gitea-details.png)](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/gitea-details.png)

## Create, fork or edit a repository

Open **Your preferences → Gitea Tracker**, or the gear in the tracker toolbar, and choose **Repository actions** below the connection settings:

- **Create repository** creates a private repository with an optional description.
- **Fork repository** requests a fork of a tracked repository under the chosen owner and name.
- **Edit repository metadata** changes the description or website of a tracked repository. It does not change repository visibility.

Choose **Review changes** and check the instance, owner or organisation, target repository and proposed changes before confirming. Gitea applies the connected account’s permissions. Before editing, the tracker checks that the fields still match the draft. Gitea does not offer a conditional metadata update, so an external edit can still occur between the check and the write. If a write fails or its result is uncertain, check the target in Gitea before trying again.

## Review a proposed comment

An agent can propose exact text for an issue or pull request in a tracked repository. In that agent's session, a Pi owner with Read and Send access can open **Gitea Tracker → Comment proposals → Review comment**. Check the requesting session, Gitea instance and account, repository and its reported visibility, item and complete comment text. Choose **Post comment** to publish it once, or **Cancel** to discard it. The preview shows literal text, including Markdown syntax. It does not render links, images or markup.

The tracker keeps up to four proposals per session for ten minutes. It drops proposals on restart, reconnect, changes to tracked repositories or loss of the relevant access. It rechecks the account, repository visibility and item before posting. If any of these changes, request a new proposal. The item must be unlocked and its repository and item type must accept comments. Gitea checks the token’s `write:issue` scope when the owner posts. If the result is uncertain, check the item on Gitea before requesting another comment. The tracker never retries the post automatically.

## Grant private reads in one session

Private agent reads are off by default. In a supported private session, a Pi owner with Read and Send can open **Gitea Tracker → Private agent reads**, choose up to eight tracked repositories and select the operations to allow. **Review private read grant** shows the exact session, the connected account and the Gitea ID of each repository. **Grant private reads** admits that session’s agent and its verified subagents for ten minutes. Inspecting an item requires first listing it under the same grant. The list returns up to 25 items per page, to page 100. Inspection returns item metadata and up to 4,000 characters of its description. It does not retrieve comments, files or diffs.

Use **Revoke private reads** in the same pane to stop new reads and discard late results. Changing the connection, tracking, live session access, Pi’s people list or device policy invalidates the grant. Before delivering a result, the tracker checks the Gitea account and repository ID and name again, including whether the relevant issue or pull request unit is still enabled. Confirmed access loss retires the grant; restoring access requires a new owner review. A temporary network or server error refuses the request without retiring an otherwise valid grant. Grants live in server memory and do not survive restart or move with the pane. Results enter the session transcript and can reach its model provider. Revocation cannot recall earlier results from either. The server audit at `gitea/private-read-audit.jsonl` in the Pi data directory records times, operation types and outcomes. It omits identities, request arguments and returned content.

### Supported deployment

This guard was verified on Pi Roam 1.12. It requires a single-person Pi. The live **All people** list must contain only the granting owner, who must be the device owner. An unrelated person on the Pi blocks grants even if they have no session access. The operator must also isolate the Pi host, its service account, data and audited plugin source from other users. Pi’s sharing checks cannot attest to OS-level access or account logins outside Pi.

A device administrator must to install one audited Gitea plugin source using an absolute local path. Keep the catalogue layout, with `plugins/gitea/` and `shared/` together, and keep the source and its dependencies under administrator control. In the root-admin device policy described in Pi Roam’s configuration documentation, set `plugins.ownFolder` to `false`, `plugins.sources` to just that source, `plugins.allowSources` to `[]` and `plugins.deny` to `["pi.agent-to-agent"]`. The device policy takes effect at server start. Switching the broker off in the pane or the ordinary Pi plugin settings does not qualify. The server must see the broker locked off by device policy, absent from the applied server and worker plugins, and no other non-shipped plugins or pending changes. The worker's applied plugin set must be available to the server.

The session must be Private. Only the granting Pi owner and that session’s own agent can have roles on the session or its agent Thing. The guard refuses additional owners, people, groups, other agents, role extras, elevations and open invite links in the session or its ancestors. The guard denies unsupported configurations, missing or incomplete people lists, and interrupted policy or sharing checks. Keep using the separate **Send to Agent** action for public URL-only sharing. Private read grants give no authority to post comments or write to Gitea.

## Share a public issue or pull request

Hover over an issue or pull request, or move keyboard focus to its row, to find the **Send to Agent** bubble at the right. On touch screens it stays visible. Open it and review the URL. You need Send permission in the pane’s conversation. Sharing requires a public observation on this server run less than an hour ago. When you submit, the tracker checks the repository and item again without the token. If the check fails, it sends nothing. The snapshot contains only the reviewed URL.

Agents can request that the pane open or close in their session or propose a comment for owner review. These tools do not read tracker data, refresh Gitea or post comments. An agent close request skips open comment and private-read grant confirmations and in-progress approval.

## API compatibility

The tracker uses Gitea REST API v1 for account and repository reads, issue and pull request activity, commits, repository activity events, releases, selected item details and text diffs. The same API handles repository creation, forking, metadata edits and approved issue and pull request comments. The routes and schemas were checked against the tagged OpenAPI specs for [Gitea 1.22.0](https://raw.githubusercontent.com/go-gitea/gitea/v1.22.0/templates/swagger/v1_json.tmpl) [1.25.0](https://raw.githubusercontent.com/go-gitea/gitea/v1.25.0/templates/swagger/v1_json.tmpl) and [1.26.1](https://raw.githubusercontent.com/go-gitea/gitea/v1.26.1/templates/swagger/v1_json.tmpl). An unauthenticated version request verified HTTPS against Gitea 1.26.1 on a LAN instance. Authenticated reads and writes are covered by fixtures; no minimum server release has been verified end to end.

Neither `tea` nor `gh` is required. [`tea` v0.16.0](https://gitea.com/gitea/tea/releases/tag/v0.16.0) can [list repositories](https://gitea.com/gitea/tea/raw/tag/v0.16.0/cmd/repos/list.go) in machine-readable form, but its [fork command](https://gitea.com/gitea/tea/raw/tag/v0.16.0/cmd/repos/fork.go) does not take a destination name. Its create, fork and edit commands fetch topics after the write and print human-readable repository details. REST lets the tracker validate the write response directly and use the credential from Pi Secrets without a second login store.

## Connector parity

The owner pane is the first step of the [connector parity plan](https://github.com/rcarmo/pi-roam-plugins/blob/main/plugins/gitea/docs/connector-parity.md). Owners can browse older items, grant bounded reads in a supported private session and review individual comment proposals. Git push proposals are still open.

## Credits

The plugin draws on the [oddship Gitea connector](https://github.com/oddship/pi-roam-plugins/tree/9b14139aee3cf1dee2bec2205ea8aca42a196f1c/plugins/oddship.gitea), released under the MIT licence. See `THIRD-PARTY-NOTICES.md` for the upstream licence text.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.gitea
```
