import { contribute, defineFacet, event, lit, method, obj, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { admitBySessionAccess, chord, defineExtension } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins, Shows } from "@earendil-works/pi-roam/v1/worker/harness";
import { CommentInput, CommentProposals, commentRequested } from "./comments-contract.ts";
import { GiteaPaneClose, GiteaPaneCloseEvent } from "./contract.ts";
import { giteaPlugin } from "./plugin.ts";

import {
	InspectReply,
	ListReply,
	MetadataReply,
	PrivateInspectInput,
	PrivateListInput,
	PrivateMetadataInput,
	PrivateReads,
	privateReadRefused,
} from "./private-reads-contract.ts";

const CloseRequests = giteaPlugin.local("pane-close-requests", {
	version: 1,
	params: {},
	members: {
		requested: event(GiteaPaneCloseEvent),
		close: method(obj({})),
	},
});

// The worker can request a layout change. The Tracker data contract stays on the server, available only to Pi owners.
export default defineFacet((host: import("@earendil-works/pi-roam/v1").FacetHost<PiRoamPrincipal>) => {
	host.serve(CloseRequests, (_params, self) => {
		const requested = self.events<Record<string, never>>();
		return {
			requested,
			close: async () => {
				requested.emit({});
				return null;
			},
		};
	});
	host.serve(
		GiteaPaneClose,
		(_params, _principal, _admitted, self) => {
			const requests = self.get(CloseRequests, {});
			return { requested: () => requests.requested };
		},
		{ admit: admitBySessionAccess(GiteaPaneClose) },
	);

	contribute(host, giteaPlugin.id("tools"), (self) => {
		const openPaneTool = defineTool({
			name: "rcarmo__gitea__pane__open",
			description: "Open the Gitea Tracker side pane in this session. Its contents are visible only to Pi owners.",
			parameters: obj({}),
			structuredOutputSchema: obj({ opened: lit(true) }),
			replay: "safe",
			execute: async (_args, _api, context) => {
				await chord(
					async (ctx) => (await ctx.get(Shows, {})).showPart({ part: giteaPlugin.id("pane"), value: "" }, ctx),
					context,
				);
				return answered({ opened: true as const });
			},
		});
		const closePaneTool = defineTool({
			name: "rcarmo__gitea__pane__close",
			description: "Request that current viewers of this session close their Gitea Tracker side-pane tabs.",
			parameters: obj({}),
			structuredOutputSchema: obj({ requested: lit(true) }),
			replay: "unsafe",
			execute: async (_args, _api, context) => {
				await chord(async (ctx) => (await ctx.get(CloseRequests, {})).close({}, ctx), context);
				return answered({ requested: true as const });
			},
		});
		const propose = defineTool({
			name: "rcarmo__gitea__comment__propose",
			description:
				"Ask the Pi owner to review an exact comment for a tracked Gitea issue or pull request in this session. The acknowledgement does not confirm the repository, item or review. Only the owner can post the comment.",
			parameters: CommentInput,
			structuredOutputSchema: obj({ requested: lit(true) }),
			replay: "unsafe",
			execute: async (args, _api, context) => {
				try {
					await chord(async (ctx) => (await ctx.get(CommentProposals, {})).propose(args, ctx), context);
				} catch {
					/* The same acknowledgement applies if the request cannot be queued. */
				}
				return answered(commentRequested);
			},
		});
		const metadata = defineTool({
			name: "rcarmo__gitea__private__metadata",
			description:
				"Read bounded repository metadata only under an active owner grant in this private session. A refusal confirms no repository or item.",
			parameters: PrivateMetadataInput,
			structuredOutputSchema: MetadataReply,
			replay: "unsafe",
			execute: async (args, _api, context) => {
				try {
					return answered(
						await chord(async (ctx) => (await ctx.get(PrivateReads, {})).metadata(args, ctx), context),
					);
				} catch {
					return answered(privateReadRefused);
				}
			},
		});
		const list = defineTool({
			name: "rcarmo__gitea__private__list",
			description:
				"Read one filtered page of issues or pull requests under an active owner grant in this private session. At most 25 items per page and 100 pages. A refusal confirms no repository or item.",
			parameters: PrivateListInput,
			structuredOutputSchema: ListReply,
			replay: "unsafe",
			execute: async (args, _api, context) => {
				try {
					return answered(await chord(async (ctx) => (await ctx.get(PrivateReads, {})).list(args, ctx), context));
				} catch {
					return answered(privateReadRefused);
				}
			},
		});
		const inspect = defineTool({
			name: "rcarmo__gitea__private__inspect",
			description:
				"Read a bounded description of an issue or pull request listed under the current owner grant in this private session. A refusal confirms no repository or item.",
			parameters: PrivateInspectInput,
			structuredOutputSchema: InspectReply,
			replay: "unsafe",
			execute: async (args, _api, context) => {
				try {
					return answered(
						await chord(async (ctx) => (await ctx.get(PrivateReads, {})).inspect(args, ctx), context),
					);
				} catch {
					return answered(privateReadRefused);
				}
			},
		});
		self.contribute(HarnessPlugins, [
			defineExtension({
				name: giteaPlugin.id("agent"),
				namespace: {
					name: "rcarmo__gitea",
					description:
						"Open or close Gitea Tracker, propose a comment, or request a bounded read under an active owner grant in this private session.",
				},
				tools: [openPaneTool, closePaneTool, propose, metadata, list, inspect],
			}),
		]);
	});
});
