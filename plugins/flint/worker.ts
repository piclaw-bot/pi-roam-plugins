// Worker facet for `rcarmo.flint`: exposes `rcarmo__flint__open` (`Shows.showPart`) and
// `rcarmo__flint__close` (`FlintPaneClose`) so agents can open any file on the session's
// machine (including extensionless files) at a target line or close open Flint panes.

import {
	contribute,
	defineFacet,
	int,
	invalid,
	isFullPath,
	lit,
	obj,
	opt,
	type PiRoamPrincipal,
	resolvedPath,
	str,
} from "@earendil-works/pi-roam/v1";
import { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { chord, defineExtension } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins, SessionHarness, Shows } from "@earendil-works/pi-roam/v1/worker/harness";
import { encodeFlintSpot } from "./contract.ts";
import { FlintPaneCloseRequests, serveFlintPaneClose } from "./pane-close.worker.ts";
import { flintPlugin } from "./plugin.ts";

export default defineFacet((host: import("@earendil-works/pi-roam/v1").FacetHost<PiRoamPrincipal>) => {
	serveFlintPaneClose(host);
	contribute(host, flintPlugin.id("tools"), (self) => {
		const harness = self.registry(SessionHarness);

		const openTool = defineTool({
			name: "rcarmo__flint__open",
			description:
				"Open a Markdown note (relative to the conversation's working directory or an absolute path) in the Flint side-pane for everyone viewing this session, optionally scrolled to a 1-based `line`.",
			parameters: obj({
				path: str({ min: 1, max: 2048 }),
				line: opt(int({ min: 1 })),
				machine: opt(MachineId),
			}),
			structuredOutputSchema: obj({
				opened: lit(true),
				machine: MachineId,
				path: str(),
			}),
			replay: "safe",
			execute: async ({ path, line, machine: explicitMachine }, api, context) => {
				const open = harness.value;
				const convLoc = open ? await open.location(conversationKey(api.conversationId), context) : undefined;
				const resolvedMachine = explicitMachine ?? convLoc?.machine;
				if (!resolvedMachine) {
					throw invalid("args", "rcarmo.flint: session has no active machine; pass `machine` explicitly.");
				}
				const full = isFullPath(path)
					? (resolvedPath(path, "") ?? path)
					: convLoc?.folder
						? (resolvedPath(convLoc.folder, path) ?? path)
						: undefined;
				if (!full) {
					throw invalid("args", "rcarmo.flint: relative `path` requires an active session working folder.");
				}

				const encoded = encodeFlintSpot({
					machine: resolvedMachine,
					path: full,
					...(line !== undefined ? { line } : {}),
				});

				await chord(
					async (ctx) =>
						(await ctx.get(Shows, {})).showPart({ part: flintPlugin.id("pane"), value: encoded }, ctx),
					context,
				);

				return answered({
					opened: true as const,
					machine: resolvedMachine,
					path: full,
				});
			},
		});

		const closeTool = defineTool({
			name: "rcarmo__flint__close",
			description: "Request closing clean Flint side-panes in this session, optionally targeting an exact `path`.",
			parameters: obj({
				path: opt(str({ min: 1, max: 2048 })),
			}),
			structuredOutputSchema: obj({
				requested: lit(true),
			}),
			replay: "unsafe",
			execute: async ({ path }, api, context) => {
				let target = path;
				if (path !== undefined && !isFullPath(path)) {
					const full = await api.env?.absolutePath(path, context);
					if (!full?.ok) throw invalid("args", "Relative path requires an active working folder.");
					target = full.value;
				}
				await chord(
					async (ctx) =>
						(await ctx.get(FlintPaneCloseRequests, {})).close(
							{ ...(target === undefined ? {} : { target }) },
							ctx,
						),
					context,
				);
				return answered({ requested: true as const });
			},
		});

		const extension = defineExtension({
			name: flintPlugin.id("extension"),
			namespace: {
				name: "rcarmo__flint",
				description:
					"Flint Obsidian-style vault editor: open Markdown notes at optional line numbers and request closing Flint panes.",
			},
			tools: [openTool, closeTool],
		});

		self.contribute(HarnessPlugins, [extension]);
	});
});
