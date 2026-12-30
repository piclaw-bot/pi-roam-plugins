// Web facet for `rcarmo.themes`: applies the nearest active folder theme Thing,
// or the person's chosen palette and Default accent tint, across UI, Shiki code
// tokens, and Ghostty terminals; exposes the Themes preference section, the
// theme editor view, and ⌘K commands.

import "./effects.css";
import { Button, SegmentedControl } from "@earendil-works/elanor-react";
import { defineFacet, mayMake, PI_WORKSPACE, Translations, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { rankLabel } from "@earendil-works/pi-roam/v1/mentions";
import { MyPreferences, readPreferenceValue } from "@earendil-works/pi-roam/v1/preferences";
import {
	CheckIcon,
	CheckRow,
	type Command,
	command,
	ErrorLine,
	pageHold,
	RowList,
	SearchField,
	thingPage,
	useAction,
	useCommand,
	useHeld,
	useHeldEach,
	useLinks,
	useMakeIn,
	useMe,
	useMessages,
	useThings,
	useWorkspace,
	VisibilityIcon,
} from "@earendil-works/pi-roam/v1/web";
import {
	Theme as ChromeTheme,
	MeModalRoute,
	rememberedTheme as rememberedChromeTheme,
} from "@earendil-works/pi-roam/v1/web/chrome";
import { CommandGroup, CommandItem, useCommandMenuQuery } from "@earendil-works/pi-roam/v1/web/commands";
import { openModalRoute, useRoute } from "@earendil-works/pi-roam/v1/web/kit";
import { preferenceSection, usePreference } from "@earendil-works/pi-roam/v1/web/preferences";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
	DEFAULT_TINT_OPTIONS,
	IgnoreFolderThemesPreference,
	normaliseHexTint,
	PalettePreference,
	resolveThemePreset,
	StripedTablesPreference,
	ThemeEditorView,
	type ThemeId,
	ThemeKind,
	type ThemeMode,
	type ThemePreset,
	TintPreference,
	WEB_THEME_PRESETS,
} from "./contract.ts";
import { deriveSemanticVariables, deriveTintVariables } from "./derive.ts";
import { ThemeEditor } from "./editor.tsx";
import styles from "./gallery.module.css";
import { ThemesIcon } from "./icon.tsx";
import { messages } from "./messages.ts";
import { themesPlugin } from "./plugin.ts";
import { previewTheme, subscribePreview } from "./preview.ts";
import {
	readRememberedFolderTheme,
	readRememberedTheme,
	THEMES_META_ATTR,
	writeRememberedTheme,
} from "./remembered.ts";
import {
	effectiveMode,
	paletteForMode,
	resolveFolderTheme,
	type ThemeCandidate,
	type ThemeThingState,
} from "./theme-state.ts";

const CURRENT = ["current"] as const;
const THEME_READ = ["theme"] as const;
const SUMMARY_READ = ["summary"] as const;
const MAKES = ["makes"] as const;

export const ChoosePaletteCommand: Command = {
	id: themesPlugin.id("choose-palette"),
	title: messages.message("commandPalette"),
	icon: VisibilityIcon,
};

export const OpenGalleryCommand: Command = {
	id: themesPlugin.id("open-gallery"),
	title: messages.message("commandOpenGallery"),
	icon: ThemesIcon,
};

export const OpenFolderThemeCommand: Command = {
	id: themesPlugin.id("open-folder-theme"),
	title: messages.message("commandOpenFolderTheme"),
	icon: ThemesIcon,
};

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
	pageHold(self, ThemeAppearanceHold);
	command(self, ChoosePaletteCommand);
	command(self, OpenGalleryCommand);
	command(self, OpenFolderThemeCommand);
	thingPage(self, ThemeKind, {
		title: messages.message("kindTitle"),
		icon: ThemesIcon,
		views: [
			{
				id: ThemeEditorView,
				title: messages.message("viewEditor"),
				area: "main",
				component: ThemeEditor,
				read: THEME_READ,
				keepMounted: true,
			},
		],
	});
	preferenceSection(self, {
		name: "themes",
		title: messages.message("sectionTitle"),
		icon: ThemesIcon,
		component: ThemeGallerySection,
	});
});

function systemPrefersDark(): boolean {
	try {
		return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches;
	} catch {
		return false;
	}
}

function setBrowserThemeColor(hex: string | null): void {
	const existing = document.head.querySelector<HTMLMetaElement>(`meta[${THEMES_META_ATTR}]`);
	if (hex === null) {
		existing?.remove();
		return;
	}
	const meta = existing ?? document.createElement("meta");
	meta.name = "theme-color";
	meta.content = hex;
	if (existing === null) {
		meta.setAttribute(THEMES_META_ATTR, "");
		document.head.prepend(meta);
	}
}

/** The folder being viewed, from the page route. Home is Pi; unknown has none. */
function useRouteWorkspace(): WorkspaceId | null {
	const route = useRoute();
	// PI_WORKSPACE is an empty hold alias, not a valid link or storage key.
	const root = useWorkspace(route.kind === "home" ? PI_WORKSPACE : undefined, ["info"]);
	if (route.kind === "target" || route.kind === "at") return route.target.workspace;
	if (route.kind === "home" && root.kind === "ready") return root.held.data.info.workspace;
	return null;
}

interface FolderAppearance {
	readonly thing: string;
	readonly name: string;
	readonly state: ThemeThingState | null;
	readonly cachedVars: Readonly<Record<string, string>> | null;
	readonly cachedMode: ThemeMode | "auto" | null;
	readonly cachedGlow: boolean;
	readonly cachedStriped: boolean | null;
	readonly cachedThemeColor: string | null;
}

/** Page-lifetime follower syncing folder/personal appearance onto `:root`. */
export function ThemeAppearanceHold() {
	const me = useMe();
	const links = useLinks();
	const workspace = useRouteWorkspace();
	const paletteHold = useHeld(MyPreferences, { key: PalettePreference.name }, CURRENT);
	const tintHold = useHeld(MyPreferences, { key: TintPreference.name }, CURRENT);
	const stripesHold = useHeld(MyPreferences, { key: StripedTablesPreference.name }, CURRENT);
	const ignoreHold = useHeld(MyPreferences, { key: IgnoreFolderThemesPreference.name }, CURRENT);
	const chromeHold = useHeld(MyPreferences, { key: ChromeTheme.name }, CURRENT);
	const requested = useSyncExternalStore(subscribePreview, previewTheme);
	const preview = requested?.workspace === workspace ? requested.state : null;

	const list = useThings(workspace ?? PI_WORKSPACE, { kind: ThemeKind });
	const rows = useMemo(
		() => (list.kind === "ready" && workspace !== null ? list.rows.filter((row) => row.letIn && !row.hidden) : []),
		[list, workspace],
	);
	const holdParams = useMemo(
		() => rows.map((row) => ({ workspace: workspace ?? PI_WORKSPACE, thing: row.thing })),
		[rows, workspace],
	);
	const holds = useHeldEach(ThemeKind.contract, holdParams, THEME_READ);

	const initialRemembered = useMemo(readRememberedTheme, []);
	const [knownPalette, setKnownPalette] = useState<ThemeId>(initialRemembered.palette);
	const [knownTint, setKnownTint] = useState<string>(initialRemembered.tint);
	const [knownStripes, setKnownStripes] = useState(initialRemembered.stripedTables);
	const [knownIgnore, setKnownIgnore] = useState(initialRemembered.ignoreFolderThemes === true);
	const [systemDark, setSystemDark] = useState<boolean>(systemPrefersDark);
	const appliedInlineKeys = useRef<Set<string>>(new Set(Object.keys(initialRemembered.vars)));

	const livePalette =
		paletteHold.kind === "ready" ? readPreferenceValue(PalettePreference, paletteHold.held.data.current) : undefined;
	const liveTint =
		tintHold.kind === "ready" ? readPreferenceValue(TintPreference, tintHold.held.data.current) : undefined;
	const liveStripes =
		stripesHold.kind === "ready"
			? readPreferenceValue(StripedTablesPreference, stripesHold.held.data.current)
			: undefined;
	const liveIgnore =
		ignoreHold.kind === "ready"
			? readPreferenceValue(IgnoreFolderThemesPreference, ignoreHold.held.data.current)
			: undefined;
	const chromeTheme =
		chromeHold.kind === "ready"
			? readPreferenceValue(ChromeTheme, chromeHold.held.data.current)
			: rememberedChromeTheme();

	if (livePalette !== undefined && livePalette !== knownPalette) setKnownPalette(livePalette);
	if (liveTint !== undefined && liveTint !== knownTint) setKnownTint(liveTint);
	if (liveStripes !== undefined && liveStripes !== knownStripes) setKnownStripes(liveStripes);
	if (liveIgnore !== undefined && liveIgnore !== knownIgnore) setKnownIgnore(liveIgnore);

	const activePalette = livePalette ?? knownPalette;
	const activeTint = normaliseHexTint(liveTint ?? knownTint);
	const personalStripes = liveStripes ?? knownStripes;
	const ignoreFolder = liveIgnore ?? knownIgnore;

	// Nearest-ancestor folder theme resolution. While the list/holds load, the
	// per-workspace remembered entry paints; once settled, live state wins and
	// a settled "none" clears the cache so a deactivated theme never resurrects.
	const candidates: ThemeCandidate[] = rows.map((row, index) => {
		const hold = holds[index];
		return {
			thing: row.thing,
			name: row.name,
			level: row.level,
			hidden: row.hidden,
			letIn: row.letIn,
			state: hold?.kind === "ready" ? hold.held.data.theme : null,
		};
	});
	const settled = list.kind !== "loading" && holds.every((hold) => hold.kind !== "loading");
	const resolved = workspace !== null && !ignoreFolder ? resolveFolderTheme(candidates) : null;
	const baseMode: ThemeMode = chromeTheme === "system" ? (systemDark ? "dark" : "light") : chromeTheme;
	const cached = useMemo(
		() => (workspace !== null ? readRememberedFolderTheme(workspace, baseMode) : null),
		[workspace, baseMode],
	);
	const folder: FolderAppearance | null = preview
		? {
				thing: "",
				name: "",
				state: preview,
				cachedVars: null,
				cachedMode: null,
				cachedGlow: false,
				cachedStriped: null,
				cachedThemeColor: null,
			}
		: resolved?.state
			? {
					thing: resolved.thing,
					name: resolved.name,
					state: resolved.state,
					cachedVars: null,
					cachedMode: null,
					cachedGlow: false,
					cachedStriped: null,
					cachedThemeColor: null,
				}
			: !ignoreFolder && !settled && cached !== null && workspace !== null
				? {
						thing: cached.thing,
						name: cached.name,
						state: null,
						cachedVars: cached.vars,
						cachedMode: cached.mode,
						cachedGlow: cached.glow,
						cachedStriped: cached.stripedTables,
						cachedThemeColor: cached.themeColor,
					}
				: null;
	const folderKey = folder
		? JSON.stringify([
				folder.thing,
				folder.state
					? [
							folder.state.revision,
							folder.state.updatedAt,
							folder.state.mode,
							folder.state.glow,
							folder.state.stripedTables,
							folder.state.light,
							folder.state.dark,
						]
					: folder.cachedVars,
			])
		: "";

	useEffect(() => {
		if (typeof matchMedia !== "function") return;
		const mq = matchMedia("(prefers-color-scheme: dark)");
		const onChange = () => setSystemDark(mq.matches);
		mq.addEventListener("change", onChange);
		return () => mq.removeEventListener("change", onChange);
	}, []);

	const synthwaveMotion =
		(folder?.state?.base === "synthwave-84-full" && folder.state.glow) ||
		(folder === null && activePalette === "synthwave-84-full");
	useEffect(() => {
		if (!synthwaveMotion) {
			delete document.documentElement.dataset.themeMotion;
			return;
		}
		const syncVisibility = () => {
			if (document.visibilityState === "hidden") document.documentElement.dataset.themeMotion = "paused";
			else delete document.documentElement.dataset.themeMotion;
		};
		syncVisibility();
		document.addEventListener("visibilitychange", syncVisibility);
		return () => {
			document.removeEventListener("visibilitychange", syncVisibility);
			delete document.documentElement.dataset.themeMotion;
		};
	}, [synthwaveMotion]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: folderKey captures folder identity and state; the folder object itself is rebuilt per render.
	useLayoutEffect(() => {
		const root = document.documentElement;
		const preset = resolveThemePreset(activePalette);

		for (const key of appliedInlineKeys.current) root.style.removeProperty(key);
		appliedInlineKeys.current.clear();
		delete root.dataset.rcarmoThemeGlow;

		// Personal remembered entry is always kept current: it is the fallback
		// paint and the head script's only input.
		const personalEntry = (vars: Record<string, string>, scheme: ThemeMode | null, color: string | null) => ({
			palette: preset.id,
			tint: activeTint,
			stripedTables: personalStripes,
			ignoreFolderThemes: ignoreFolder,
			explicitScheme: scheme,
			renderedScheme: scheme ?? baseMode,
			themeColor: color,
			vars,
		});
		// Personal vars for the remembered entry, computed even while a folder
		// theme paints so the fallback cache never loses them.
		const personalVars = (): { vars: Record<string, string>; scheme: ThemeMode | null; color: string | null } => {
			if (preset.id === "default") {
				const computed = getComputedStyle(root);
				return {
					vars: deriveTintVariables(activeTint, preset.mode === "auto" ? baseMode : preset.mode, {
						canvas: computed.getPropertyValue("--semantic-color-background-canvas").trim(),
						textPrimary: computed.getPropertyValue("--semantic-color-text-primary").trim(),
					}),
					scheme: null,
					color: null,
				};
			}
			const mode = preset.mode === "auto" ? baseMode : preset.mode;
			const surface = mode === "light" ? preset.light : preset.dark;
			return {
				vars: surface ? deriveSemanticVariables(surface, mode) : {},
				scheme: preset.mode === "auto" ? null : preset.mode,
				color: preset.mode === "auto" && chromeTheme === "system" ? null : (surface?.bgPrimary ?? null),
			};
		};

		if (folder !== null) {
			// Read native canvas and text tokens before applying a folder override.
			const personal = preview === null && folder.state ? personalVars() : null;
			const state = folder.state;
			const mode = state
				? effectiveMode(state, baseMode)
				: folder.cachedMode === "auto" || folder.cachedMode === null
					? baseMode
					: folder.cachedMode;
			const palette = state ? paletteForMode(state, mode) : null;
			const vars = palette ? deriveSemanticVariables(palette, mode) : { ...(folder.cachedVars ?? {}) };
			const striped = state ? (state.stripedTables ?? personalStripes) : (folder.cachedStriped ?? personalStripes);
			const glow = state ? state.glow : folder.cachedGlow;
			root.toggleAttribute("data-rcarmo-striped-tables", striped);
			delete root.dataset.piTint;
			// SynthWave glow CSS is keyed to the built-in ids; a glowing duplicate
			// keeps it, everything else is "custom" plus the generic glow rules.
			root.dataset.piTheme =
				state?.glow && (state.base === "synthwave-84" || state.base === "synthwave-84-full")
					? state.base
					: "custom";
			if (glow) root.dataset.rcarmoThemeGlow = "";
			root.style.setProperty("color-scheme", mode);
			appliedInlineKeys.current.add("color-scheme");
			// setAttribute always emits a MutationRecord so open Ghostty terminals repaint.
			root.setAttribute("data-color-scheme", mode);
			const themeColor = palette ? palette.bgPrimary : folder.cachedThemeColor;
			setBrowserThemeColor(state?.mode === "auto" && chromeTheme === "system" ? null : themeColor);
			for (const [key, val] of Object.entries(vars)) {
				root.style.setProperty(key, val);
				appliedInlineKeys.current.add(key);
			}
			if (personal && workspace !== null && state !== null) {
				writeRememberedTheme(personalEntry(personal.vars, personal.scheme, personal.color), {
					workspace,
					entry: {
						thing: folder.thing,
						name: folder.name,
						mode: state.mode,
						glow: state.glow,
						stripedTables: striped,
						explicitScheme: state.mode === "auto" ? null : state.mode,
						renderedScheme: mode,
						themeColor,
						vars,
						updatedAt: Date.now(),
					},
				});
			}
		} else {
			root.toggleAttribute("data-rcarmo-striped-tables", personalStripes);
			const effectivePersonalMode: ThemeMode = preset.mode === "auto" ? baseMode : preset.mode;
			// Settled with no folder theme (and not ignoring): clear this folder's
			// cache entry so it cannot resurrect a deactivated/deleted theme.
			const clearFolder =
				preview === null && workspace !== null && settled && !ignoreFolder ? { workspace, entry: null } : undefined;
			if (preset.id === "default") {
				delete root.dataset.piTheme;
				if (activeTint === "") delete root.dataset.piTint;
				else root.dataset.piTint = activeTint;
				if (chromeTheme === "system") delete root.dataset.colorScheme;
				else root.setAttribute("data-color-scheme", chromeTheme);
				setBrowserThemeColor(null);
				const computed = getComputedStyle(root);
				const tintVars = deriveTintVariables(activeTint, effectivePersonalMode, {
					canvas: computed.getPropertyValue("--semantic-color-background-canvas").trim(),
					textPrimary: computed.getPropertyValue("--semantic-color-text-primary").trim(),
				});
				for (const [key, val] of Object.entries(tintVars)) {
					root.style.setProperty(key, val);
					appliedInlineKeys.current.add(key);
				}
				writeRememberedTheme(
					{
						palette: "default",
						tint: activeTint,
						stripedTables: personalStripes,
						ignoreFolderThemes: ignoreFolder,
						explicitScheme: null,
						renderedScheme: baseMode,
						themeColor: null,
						vars: tintVars,
					},
					clearFolder,
				);
			} else {
				delete root.dataset.piTint;
				root.dataset.piTheme = preset.id;
				root.style.setProperty("color-scheme", effectivePersonalMode);
				appliedInlineKeys.current.add("color-scheme");
				if (preset.mode === "auto") {
					if (chromeTheme === "system") delete root.dataset.colorScheme;
					else root.setAttribute("data-color-scheme", chromeTheme);
				} else {
					root.setAttribute("data-color-scheme", preset.mode);
				}
				const chosenSurface = effectivePersonalMode === "light" ? preset.light : preset.dark;
				const bgHex = chosenSurface?.bgPrimary ?? null;
				setBrowserThemeColor(preset.mode === "auto" && chromeTheme === "system" ? null : bgHex);
				const derivedVars = chosenSurface ? deriveSemanticVariables(chosenSurface, effectivePersonalMode) : {};
				for (const [key, val] of Object.entries(derivedVars)) {
					root.style.setProperty(key, val);
					appliedInlineKeys.current.add(key);
				}
				writeRememberedTheme(
					personalEntry(
						derivedVars,
						preset.mode === "auto" ? null : preset.mode,
						preset.mode === "auto" && chromeTheme === "system" ? null : bgHex,
					),
					clearFolder,
				);
			}
		}

		return () => {
			root.removeAttribute("data-rcarmo-striped-tables");
			delete root.dataset.piTheme;
			delete root.dataset.piTint;
			delete root.dataset.themeMotion;
			delete root.dataset.rcarmoThemeGlow;
			for (const key of appliedInlineKeys.current) root.style.removeProperty(key);
			appliedInlineKeys.current.clear();
			const restored = rememberedChromeTheme();
			if (restored === "system") delete root.dataset.colorScheme;
			else root.dataset.colorScheme = restored;
			setBrowserThemeColor(null);
		};
	}, [
		activePalette,
		activeTint,
		chromeTheme,
		personalStripes,
		systemDark,
		folderKey,
		workspace,
		settled,
		ignoreFolder,
		preview,
	]);

	const signedIn = me?.kind === "person";
	useCommand(ChoosePaletteCommand, signedIn ? () => ({ page: <PaletteCommandPage /> }) : undefined);
	useCommand(OpenGalleryCommand, signedIn ? () => openModalRoute(MeModalRoute, ["themes"]) : undefined);
	useCommand(
		OpenFolderThemeCommand,
		signedIn && resolved !== null && workspace !== null
			? () =>
					links.open(
						{ kind: "thing", workspace, thing: resolved.thing as never },
						{ kind: "view", view: ThemeEditorView },
					)
			: undefined,
	);

	return null;
}

function PaletteCommandPage() {
	const [palette, setPalette] = usePreference(PalettePreference);
	const action = useAction();
	const query = useCommandMenuQuery();
	const filtered = useMemo(() => WEB_THEME_PRESETS.filter((p) => rankLabel(query, `${p.label} ${p.id}`) > 0), [query]);
	return (
		<CommandGroup title={messages.message("paletteLabel")}>
			{filtered.map((preset) => (
				<CommandItem
					icon={preset.id === palette ? CheckIcon : undefined}
					key={preset.id}
					onPick={() => action.run((ctx) => setPalette(preset.id, ctx))}
					title={preset.label}
				/>
			))}
		</CommandGroup>
	);
}

const MODE_FILTERS = [
	["all", "modeAll"],
	["dark", "modeDark"],
	["light", "modeLight"],
	["auto", "modeAuto"],
] as const;

type ModeFilter = (typeof MODE_FILTERS)[number][0];

function swatchColors(preset: ThemePreset): readonly string[] {
	if (preset.id === "default") {
		return ["#fcfcfc", "#1b1b1b", "#3683aa", "#469b6e", "#e26b63"];
	}
	const p = preset.dark ?? preset.light;
	if (!p) return ["#1b1b1b", "#3683aa"];
	return [p.bgPrimary, p.bgSecondary, p.accent, p.success, p.danger];
}

function ThemeGallerySection() {
	const { t } = useMessages(messages);
	const workspace = useRouteWorkspace() ?? PI_WORKSPACE;
	const links = useLinks();
	const makeIn = useMakeIn();
	const workspaceHold = useWorkspace(workspace, MAKES);
	const canMake =
		workspace !== PI_WORKSPACE && workspaceHold.kind === "ready" && mayMake(workspaceHold.held.data.makes, ThemeKind);
	const folderList = useThings(workspace, { kind: ThemeKind });
	const folderRows = useMemo(
		() =>
			folderList.kind === "ready" && workspace !== PI_WORKSPACE
				? folderList.rows.filter((row) => row.letIn && !row.hidden)
				: [],
		[folderList, workspace],
	);
	const summaryParams = useMemo(
		() => folderRows.map((row) => ({ workspace, thing: row.thing })),
		[folderRows, workspace],
	);
	const summaries = useHeldEach(ThemeKind.contract, summaryParams, SUMMARY_READ);

	const [palette, setPalette] = usePreference(PalettePreference);
	const [tint, setTint] = usePreference(TintPreference);
	const [stripedTables, setStripedTables] = usePreference(StripedTablesPreference);
	const [ignoreFolder, setIgnoreFolder] = usePreference(IgnoreFolderThemesPreference);
	const action = useAction();

	const [query, setQuery] = useState("");
	const [modeFilter, setModeFilter] = useState<ModeFilter>("all");
	const [customHex, setCustomHex] = useState(() => normaliseHexTint(tint) || "#1d9bf0");

	const visible = useMemo(() => {
		const q = query.trim().toLowerCase();
		return WEB_THEME_PRESETS.filter((preset) => {
			if (modeFilter !== "all" && preset.mode !== modeFilter) return false;
			if (q === "") return true;
			return preset.label.toLowerCase().includes(q) || preset.id.toLowerCase().includes(q);
		});
	}, [query, modeFilter]);

	const activeTint = normaliseHexTint(tint);

	const duplicatePreset = (preset: ThemePreset) => {
		void action.run(async (ctx) => {
			const made = await makeIn(
				workspace,
				ThemeKind,
				{ name: t("duplicateThemeName", preset.label), input: { base: preset.id } },
				ctx,
			);
			links.open({ kind: "thing", workspace, thing: made.thing }, { kind: "view", view: ThemeEditorView });
		});
	};

	return (
		<div className={styles.section} data-themes-gallery="">
			<p className={styles.lead}>{t("sectionLead")}</p>
			<RowList>
				<CheckRow
					checked={stripedTables}
					data={{ "data-themes-striped-tables": "" }}
					description={t("stripedTablesDescription")}
					disabled={action.pending}
					label={t("stripedTablesLabel")}
					onChange={(next) => void action.run((ctx) => setStripedTables(next, ctx))}
				/>
				<CheckRow
					checked={ignoreFolder}
					data={{ "data-themes-ignore-folder": "" }}
					description={t("ignoreFolderDescription")}
					disabled={action.pending}
					label={t("ignoreFolderLabel")}
					onChange={(next) => void action.run((ctx) => setIgnoreFolder(next, ctx))}
				/>
			</RowList>

			<div className={styles.folderBox} data-themes-folder-themes="">
				<span className={styles.cardTitle}>{t("folderThemesHeading")}</span>
				<p className={styles.lead}>{t("folderThemesLead")}</p>
				{folderRows.length === 0 ? (
					<p className={styles.lead}>{t("folderThemesEmpty")}</p>
				) : (
					<ul className={styles.folderList}>
						{folderRows.map((row, index) => {
							const summary =
								summaries[index]?.kind === "ready" ? summaries[index].held.data.summary : undefined;
							return (
								<li className={styles.folderRow} key={row.thing}>
									<span className={styles.cardTitle}>{row.name}</span>
									{row.from !== null ? <span className={styles.badge}>{t("inheritedBadge")}</span> : null}
									{summary?.active ? <span className={styles.badge}>{t("activeBadge")}</span> : null}
									{summary ? <span className={styles.badge}>{summary.mode}</span> : null}
									<Button
										density="compact"
										hierarchy="tertiary"
										aria-label={t("openThemeLabel", row.name)}
										onClick={() =>
											links.open(
												{ kind: "thing", workspace, thing: row.thing },
												{ kind: "view", view: ThemeEditorView },
											)
										}
										type="button"
									>
										{t("openTheme")}
									</Button>
								</li>
							);
						})}
					</ul>
				)}
			</div>

			<div className={styles.tintBox} data-themes-tint-box="">
				<div className={styles.tintRow}>
					<span className={styles.cardTitle}>{t("customTintHeading")}</span>
					<div className={styles.tintSwatches}>
						{DEFAULT_TINT_OPTIONS.filter((opt) => opt.value !== "").map((opt) => (
							<button
								aria-label={opt.label}
								aria-pressed={activeTint === opt.value}
								className={styles.tintDot}
								data-themes-tint-swatch={opt.value}
								key={opt.value}
								onClick={() => {
									setCustomHex(opt.value);
									void action.run(async (ctx) => {
										if (palette !== "default") await setPalette("default", ctx);
										await setTint(opt.value, ctx);
									});
								}}
								style={{ backgroundColor: opt.value }}
								title={opt.label}
								type="button"
							/>
						))}
					</div>
				</div>
				<div className={styles.tintRow}>
					<input
						aria-label={t("customTintInputLabel")}
						className={styles.tintInput}
						data-themes-tint-input=""
						maxLength={7}
						onChange={(e) => setCustomHex(e.currentTarget.value)}
						placeholder="#1d9bf0"
						value={customHex}
					/>
					<Button
						density="compact"
						disabled={normaliseHexTint(customHex) === ""}
						hierarchy="secondary"
						onClick={() => {
							const clean = normaliseHexTint(customHex);
							if (clean === "") return;
							void action.run(async (ctx) => {
								if (palette !== "default") await setPalette("default", ctx);
								await setTint(clean, ctx);
							});
						}}
					>
						{t("customTintApply")}
					</Button>
					{activeTint !== "" ? (
						<Button
							density="compact"
							hierarchy="tertiary"
							onClick={() => void action.run((ctx) => setTint("", ctx))}
						>
							{t("customTintClear")}
						</Button>
					) : null}
				</div>
			</div>

			<div className={styles.toolbar}>
				<div className={styles.searchSlot}>
					<SearchField
						autoFocus={false}
						clearLabel={t("filterClear")}
						data={{ "data-themes-search": "" }}
						onChange={setQuery}
						placeholder={t("filterPlaceholder")}
						value={query}
					/>
				</div>
				<SegmentedControl.Root<ModeFilter>
					aria-label={t("modeLabel")}
					density="compact"
					onValueChange={([next]) => {
						const match = MODE_FILTERS.find(([mode]) => mode === next);
						if (match !== undefined) setModeFilter(match[0]);
					}}
					value={[modeFilter]}
				>
					{MODE_FILTERS.map(([mode, label]) => (
						<SegmentedControl.Item data-themes-filter={mode} key={mode} value={mode}>
							{t(label)}
						</SegmentedControl.Item>
					))}
				</SegmentedControl.Root>
			</div>

			<ErrorLine text={action.error} />

			<div className={styles.grid} data-themes-grid="">
				{visible.length === 0 ? <output className={styles.lead}>{t("filterNoMatches")}</output> : null}
				{visible.map((preset) => {
					const active = preset.id === palette;
					const modeBadge =
						preset.mode === "auto" ? t("badgeAuto") : preset.mode === "light" ? t("badgeLight") : t("badgeDark");
					return (
						<div
							className={styles.card}
							data-active={active ? "true" : "false"}
							data-theme-card={preset.id}
							key={preset.id}
						>
							<button
								aria-pressed={active}
								className={styles.cardPick}
								data-theme-pick={preset.id}
								onClick={() => void action.run((ctx) => setPalette(preset.id, ctx))}
								type="button"
							>
								<span className={styles.cardHead}>
									<span className={styles.cardTitle}>{preset.label}</span>
									<span className={styles.badgeRow}>
										{preset.glow ? <span className={styles.badge}>{t("badgeGlow")}</span> : null}
										{preset.dark?.monochrome ? <span className={styles.badge}>{t("badgeMono")}</span> : null}
										<span className={styles.badge}>{modeBadge}</span>
									</span>
								</span>
								<span className={styles.swatches}>
									{swatchColors(preset).map((hex, idx) => (
										<span
											className={styles.swatch}
											key={`${preset.id}-${idx}`}
											style={{ backgroundColor: hex }}
										/>
									))}
								</span>
							</button>
							<Button
								aria-label={t("duplicateLabel", preset.label)}
								data-theme-duplicate={preset.id}
								density="compact"
								disabled={!canMake || action.pending}
								hierarchy="tertiary"
								onClick={() => duplicatePreset(preset)}
								type="button"
							>
								{t("duplicateAsTheme")}
							</Button>
						</div>
					);
				})}
			</div>
		</div>
	);
}
