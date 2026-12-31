// Worker facet for `rcarmo.themes`: exposes `rcarmo__themes__catalog__list` in Code Mode so agents
// can introspect all 56 UI/syntax/terminal palettes, Default accent tint options, and the folder
// theme Things visible from this session (names/mode/active only — never colour values).
// Agents have no write path: making, configuring and activating themes are people-only.

import {
	arr,
	bool,
	type Context,
	contribute,
	defineFacet,
	int,
	obj,
	oneOf,
	type PiRoamPrincipal,
	str,
	ThingsList,
	type Watchable,
} from "@earendil-works/pi-roam/v1";
import { chord, defineExtension, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { DEFAULT_TINT_OPTIONS, WEB_THEME_PRESETS } from "./catalogue.ts";
import { ThemeKind } from "./contract.ts";
import { themesPlugin } from "./plugin.ts";

const ThemeCatalogEntrySchema = obj({
	id: str(),
	label: str(),
	mode: oneOf("light", "dark", "auto"),
	hasLight: bool(),
	hasDark: bool(),
	glow: bool(),
});

const FolderThemeEntrySchema = obj({
	name: str(),
	mode: oneOf("light", "dark", "auto"),
	active: bool(),
	level: int({ min: 0 }),
});

async function valueOnce<T>(member: Watchable<T>, ctx: Context): Promise<T> {
	const watched = await member.watch(ctx);
	try {
		return watched.value;
	} finally {
		await watched.stop();
	}
}

export default defineFacet((host: import("@earendil-works/pi-roam/v1").FacetHost<PiRoamPrincipal>) => {
	contribute(host, themesPlugin.id("tools"), (self) => {
		const runtime = self.registry(WorkerRuntime);
		const session = runtime.value.session;

		const folderThemes = async (context: Parameters<Parameters<typeof chord>[0]>[0]) => {
			try {
				const listed = await context.get(ThingsList, {
					workspace: session,
					kind: ThemeKind.name,
					from: "", // Both local and inherited themes, as in the gallery.
				});
				const rows = (await valueOnce(listed.list, context)).rows.filter((row) => row.letIn && !row.hidden);
				const entries = [];
				for (const row of rows) {
					try {
						const ref = await context.get(ThemeKind.contract, { workspace: session, thing: row.thing });
						try {
							const summary = await valueOnce(ref.summary!, context);
							entries.push({
								name: row.name,
								mode: summary.mode,
								active: summary.active,
								level: row.level,
							});
						} finally {
							ref.release();
						}
					} catch {
						// A theme the agent cannot summarise is simply not listed.
					}
				}
				return entries;
			} catch {
				return [];
			}
		};

		const catalogListTool = defineTool({
			name: "rcarmo__themes__catalog__list",
			description:
				"List all 56 curated light/dark/auto colour palettes, Default accent tint swatches, and folder theme Things visible from this session (name, mode and active only; colour values are never exposed and agents cannot create, edit or activate themes — a person does that in the theme editor).",
			parameters: obj({}),
			structuredOutputSchema: obj({
				palettes: arr(ThemeCatalogEntrySchema),
				defaultTints: arr(obj({ label: str(), hex: str() })),
				folderThemes: arr(FolderThemeEntrySchema),
			}),
			replay: "safe",
			execute: async (_args, _api, context) =>
				answered({
					palettes: WEB_THEME_PRESETS.map((p) => ({
						id: p.id,
						label: p.label,
						mode: p.mode,
						hasLight: p.light !== undefined,
						hasDark: p.dark !== undefined,
						glow: p.glow === true,
					})),
					defaultTints: DEFAULT_TINT_OPTIONS.map((t) => ({ label: t.label, hex: t.value })),
					folderThemes: await chord((ctx) => folderThemes(ctx), context),
				}),
		});

		const extension = defineExtension({
			name: themesPlugin.id("extension"),
			namespace: {
				name: "rcarmo__themes",
				description:
					"Themes catalogue: inspect all 56 light/dark colour palettes, Default accent tint presets, and visible folder themes (names/mode only).",
			},
			tools: [catalogListTool],
		});

		self.contribute(HarnessPlugins, [extension]);
	});
});
