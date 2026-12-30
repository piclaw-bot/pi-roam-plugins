// Server facet for `rcarmo.themes`: registers personal appearance preferences,
// the zero-FOUC head script, and the editable theme Thing kind. Theme state is
// stored whole in one thing value (version 1, explicit-reconstruction
// migration, fail closed on newer data); activation exclusivity per home
// folder is enforced here, revision-fenced.

import {
	type Context,
	type Ctx,
	defineFacet,
	invalid,
	type PiRoamPrincipal,
	ThingPlace,
	ThingsList,
	type Watchable,
} from "@earendil-works/pi-roam/v1";
import { PageHeadScripts, thingServer } from "@earendil-works/pi-roam/v1/server";
import { Preferences } from "@earendil-works/pi-roam/v1/server/preferences";
import {
	IgnoreFolderThemesPreference,
	PalettePreference,
	StripedTablesPreference,
	ThemeKind,
	ThemeStateSchema,
	TintPreference,
} from "./contract.ts";
import { THEME_HEAD_SCRIPT } from "./head-script.ts";
import { messages } from "./messages.ts";
import { themesPlugin } from "./plugin.ts";
import {
	activationPlan,
	defaultThemeState,
	migrateThemeState,
	type ThemeThingState,
	themeStateFromBase,
	validateThemeState,
} from "./theme-state.ts";

const ThemeValue = themesPlugin.thingValue(ThemeKind, "state", {
	version: 1,
	schema: ThemeStateSchema,
	empty: defaultThemeState(),
	migrate: migrateThemeState,
});

const refused = (key: "refusedChanged" | "refusedInvalid", detail: string) =>
	invalid("args", `rcarmo.themes: ${detail}`, { message: messages.message(key) });

async function valueOnce<T>(member: Watchable<T>, ctx: Context): Promise<T> {
	const watched = await member.watch(ctx);
	try {
		return watched.value;
	} finally {
		await watched.stop();
	}
}

// Activation is serialised per home folder in this server process: two people
// activating different siblings at once must end with exactly one active, not
// both (each deactivating the other before either activates) or neither.
const activationChains = new Map<string, Promise<unknown>>();
function serialise<T>(key: string, run: () => Promise<T>): Promise<T> {
	const previous = activationChains.get(key) ?? Promise.resolve();
	const next = previous.then(run, run);
	activationChains.set(key, next);
	return next.finally(() => {
		if (activationChains.get(key) === next) activationChains.delete(key);
	});
}

export default defineFacet((host, self) => {
	self.contribute(Preferences, [
		PalettePreference,
		StripedTablesPreference,
		TintPreference,
		IgnoreFolderThemesPreference,
	]);
	self.contribute(PageHeadScripts, { source: THEME_HEAD_SCRIPT, when: "always" });

	thingServer(host, ThemeKind, {
		values: [ThemeValue],
		making: async ({ thing, input }, ctx) => {
			// Copy-on-duplicate: from a built-in, from a copied theme (forced
			// inactive), or Default auto when made bare from the host's New sheet.
			let state: ThemeThingState;
			if (input.theme !== undefined) {
				const checked = validateThemeState(input.theme);
				if (!checked.ok) throw refused("refusedInvalid", checked.error);
				state = { ...checked.state, active: false, revision: 0, updatedAt: Date.now() };
			} else {
				state = { ...themeStateFromBase(input.base ?? "default"), updatedAt: Date.now() };
			}
			await ThemeValue.start(thing, state, ctx);
		},
		implement: ({ thing, self: thingSelf }) => {
			const value = ThemeValue.at(thingSelf, thing);
			const current = (): ThemeThingState => value.value.value;

			const commit = async (
				next: ThemeThingState,
				expectedRevision: number,
				ctx: Ctx<PiRoamPrincipal>,
			): Promise<ThemeThingState> => {
				let committed = next;
				await value.update((stored) => {
					if (stored.revision !== expectedRevision) {
						throw refused("refusedChanged", "theme revision changed");
					}
					// Whole-state copy: every field of `next` is written, so a field a
					// later schema version adds is saved, not silently dropped.
					committed = { ...next, revision: stored.revision + 1, updatedAt: Date.now() };
					return committed;
				}, ctx);
				return committed;
			};

			return {
				theme: () => value.value,
				summary: () => thingSelf.derive([value.value], ([state]) => ({ mode: state.mode, active: state.active })),
				save: async ({ theme, expectedRevision }, ctx) => {
					if (ctx.principal?.kind !== "person") throw refused("refusedInvalid", "people only");
					const checked = validateThemeState(theme);
					if (!checked.ok) throw refused("refusedInvalid", checked.error);
					// Save never changes activation: that is setActive's exclusivity path.
					return commit({ ...checked.state, active: current().active }, expectedRevision, ctx);
				},
				setActive: async ({ active, expectedRevision }, ctx) => {
					if (ctx.principal?.kind !== "person") throw refused("refusedInvalid", "people only");
					if (!active) {
						// Deactivation never takes the folder lock: sibling deactivation
						// during an activation re-enters here and must not deadlock.
						return commit({ ...current(), active }, expectedRevision, ctx);
					}
					const place = await ctx.get(ThingPlace, { thing });
					const home = await valueOnce(place.workspace, ctx);
					if (!home) throw refused("refusedInvalid", "theme has no home folder");
					return serialise(home, async () => {
						if (current().revision !== expectedRevision) {
							throw refused("refusedChanged", "theme revision changed");
						}
						if (active) {
							// Deactivate active siblings in the home folder first; if one
							// cannot be written, nothing changes. Hidden siblings are not
							// listed to most callers — resolution's deterministic tie-break
							// keeps exclusivity in effect if one is later unhidden.
							const listed = await ctx.get(ThingsList, {
								workspace: home,
								kind: ThemeKind.name,
								from: "here",
							});
							const rows = (await valueOnce(listed.list, ctx)).rows.filter(
								(row) => row.from === null && row.thing !== thing && row.letIn && !row.hidden,
							);
							// Hold each sibling as the caller and deactivate through its own
							// setActive (Configure is Editor/people, which the caller has in
							// this folder). A sibling the caller cannot configure aborts the
							// activation rather than leaving two actives.
							const siblings = [];
							for (const row of rows) {
								const ref = await ctx.get(ThemeKind.contract, { workspace: home, thing: row.thing });
								try {
									const state = ref.theme ? await valueOnce(ref.theme, ctx) : null;
									siblings.push({ thing: row.thing as string, state, ref });
								} catch {
									ref.release();
									throw refused("refusedInvalid", "a sibling theme cannot be read");
								}
							}
							try {
								for (const id of activationPlan(siblings, thing)) {
									const sibling = siblings.find((s) => s.thing === id)!;
									if (!sibling.ref.setActive || !sibling.state) {
										throw refused("refusedInvalid", "a sibling theme cannot be deactivated");
									}
									await sibling.ref.setActive(
										{ active: false, expectedRevision: sibling.state.revision },
										ctx,
									);
								}
							} finally {
								for (const sibling of siblings) sibling.ref.release();
							}
						}
						return commit({ ...current(), active }, expectedRevision, ctx);
					});
				},
			};
		},
	});
});
