# Gitea connector parity

The Tracker now brings recent private code changes into the owner pane. The phases below track the rest of the [oddship Gitea connector](https://github.com/oddship/pi-roam-plugins/tree/9b14139aee3cf1dee2bec2205ea8aca42a196f1c/plugins/oddship.gitea) workflow under [issue #293](https://github.com/rcarmo/pi-roam-plugins/issues/293).

| Original capability | Owner pane work | Follow-up |
| --- | --- | --- |
| `summary`: repository identity, privacy, default branch, archived status and open issue count | **Browse older items** shows the tracked repository's visibility, archived status, default branch, open issue count, stars and description with each page. | The scoped metadata tool requires an explicit grant in a supported private session. |
| `issues` and `pull-requests`: paginated lists and a single item | Repository-grouped recent rows plus explicit owner browsing of older items in bounded pages (25 per page, up to page 100, filtered by kind and state), with details and pull request diffs for items just browsed. Refresh never polls older pages. | Grants can admit paginated lists and descriptions of listed items. |
| `comments`, `reviews` and `pull-files` | On-demand conversation comments, review state and code comment counts, and changed filenames, status and line counts. Add pull request base, head and merge base when supplied. Excerpts are bounded. | Agent reads exclude comments, reviews, and changed files. |
| `comment`: request a conversation comment | A session agent can propose a comment. A Pi owner with Read and Send access in that session reviews the literal text and approves one post. | Standing comment permissions remain out of scope. |
| Session access to selected operations | The owner can opt in to bounded private reads in a supported session. The public URL-only sharing check is unchanged. | Shared or public agent contexts remain denied. |
| `push` through the optional Connector access plugin | No push route. Recorded branch pushes are read-only activity. | Phase 4: a separately reviewed Git push workflow. |

Tracker additions beyond the original connector include the refresh schedule, 30-day charts, default-branch commits, published releases, on-demand text diffs, and the existing reviewed create, fork and metadata edit actions.

## Phase 2: browse and scope private reads

Owners can browse bounded historical pages separately from agent grants. [Issue #369](https://github.com/rcarmo/pi-roam-plugins/issues/369) adds an expiring grant for metadata, one bounded list page at a time, and descriptions of items the agent listed. The grant names the connected account, connection generation, exact session and agent Thing, and selected immutable repository IDs. Results never enter the tracker cache. They enter the agent’s transcript and model context.

Pi Roam provides live access and sharing checks. It does not provide a complete disclosure verdict for transcripts and bridge replies. The grant therefore requires the restricted device-policy profile in the README, including the denied agent-to-agent broker, a live people list with only the granting device owner, and a Private session with only that owner and its agent. The operator must isolate the host; Pi sharing checks cannot prove who can log into the OS. The guard rechecks policy, sharing, connection, account and repository binding before returning a result. The service drops new and late results on expiry, revocation or loss of scope. Restoring access alone does not revive a grant. The service cannot recall delivered entries.

The grant does not confer write authority, and does not change public **Send to Agent**. Standing or inherited private grants, shared accounts and reads in shared or public contexts remain out of scope.

## Phase 3: review each comment

The owner pane previews the exact comment, requesting session agent, connection account, repository and item. Each proposal is a separate, single-use request that expires after ten minutes. Approval rechecks the connection, target, item and session access; Gitea's POST enforces the token’s issue write permission. The tracker does not retry an uncertain POST. Private read grants and standing comment permissions cannot authorise posting.

## Phase 4: review each Git push separately

Design the workflow before adding an execution route. A proposal must name the session, trusted checkout and machine, destination repository, full branch, reviewed source commit, expected remote tip and outgoing commit range. Refuse changed tips, credentials in arguments, arbitrary refspecs, tags, deletion, force pushes and unattended pushes. Inspecting a diff or approving a comment does not authorise a push. The original connector’s optional direct push branch is outside this owner-reviewed workflow.
