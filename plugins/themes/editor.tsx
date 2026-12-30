// The theme Thing editor pane: token groups with colour pickers, light/dark
// variant tabs, scoped + in-folder preview, WCAG/APCA contrast readouts,
// reset/diff against the base built-in, and plain-JSON export/import.
// Editing is a draft until Save (revision-fenced); import replaces the draft
// and never activates; preview never persists.

import { Button, SegmentedControl } from "@earendil-works/elanor-react";
import {
	CheckRow,
	ErrorLine,
	RowList,
	type ThingViewProps,
	useAction,
	useLinks,
	useMakeIn,
	useMessages,
	useTargetNames,
} from "@earendil-works/pi-roam/v1/web";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ThemeMode } from "./catalogue.ts";
import { resolveThemePreset } from "./catalogue.ts";
import { ThemeKind } from "./contract.ts";
import { deriveSemanticVariables } from "./derive.ts";
import styles from "./editor.module.css";
import { messages } from "./messages.ts";
import { setPreviewTheme } from "./preview.ts";
import {
	contrastPairs,
	deriveVariant,
	diffPaths,
	exportTheme,
	importTheme,
	isHexColour,
	paletteColour,
	palettePaths,
	resetPalettePaths,
	SYNTAX_ROLES,
	TERMINAL_ROLES,
	type ThemeThingMode,
	type ThemeThingState,
	TOKEN_GROUPS,
	TOKEN_LABELS,
	withPaletteColour,
} from "./theme-state.ts";

type Variant = ThemeMode;

export function ThemeEditor({ held, workspace, thing }: ThingViewProps<typeof ThemeKind, ["theme"]>) {
	const { t } = useMessages(messages);
	const action = useAction(held);
	const links = useLinks();
	const makeIn = useMakeIn();
	const { things } = useTargetNames({ things: [thing], at: workspace });
	const name = things.get(thing)?.name ?? t("kindTitle");
	const saved = held.data.theme;
	const configure = held.can.configure;

	const [draft, setDraft] = useState<ThemeThingState>(saved);
	const [baseRevision, setBaseRevision] = useState(saved.revision);
	const [variant, setVariant] = useState<Variant>(saved.mode === "light" ? "light" : "dark");
	const [previewInFolder, setPreviewInFolder] = useState(false);
	const [notice, setNotice] = useState("");
	const [importText, setImportText] = useState("");
	const dirty = useMemo(
		() =>
			JSON.stringify({ ...draft, revision: 0, updatedAt: 0, active: saved.active }) !==
			JSON.stringify({ ...saved, revision: 0, updatedAt: 0 }),
		[draft, saved],
	);
	const conflict = saved.revision !== baseRevision && dirty;

	// Follow saved state while the draft is clean; a dirty draft is kept and
	// the conflict banner offers reload instead of silently overwriting.
	useEffect(() => {
		if (!dirty && saved.revision !== baseRevision) {
			setDraft(saved);
			setBaseRevision(saved.revision);
		}
	}, [saved, dirty, baseRevision]);

	// In-folder preview: publish the draft, always clear on unmount/toggle off.
	useEffect(() => {
		setPreviewTheme(previewInFolder ? draft : null);
		return () => setPreviewTheme(null);
	}, [previewInFolder, draft]);

	const palette = variant === "light" ? draft.light : draft.dark;
	const otherPalette = variant === "light" ? draft.dark : draft.light;
	const diffs = useMemo(() => diffPaths(draft, variant), [draft, variant]);
	const pairs = useMemo(() => (palette ? contrastPairs(palette, variant) : []), [palette, variant]);
	const warnings = pairs.filter((pair) => pair.warn).length;
	const previewVars = useMemo(() => (palette ? deriveSemanticVariables(palette, variant) : {}), [palette, variant]);
	const exported = useMemo(() => exportTheme(draft, name), [draft, name]);
	const fileRef = useRef<HTMLInputElement>(null);

	const setColour = (path: string, colour: string) => {
		if (!palette || !isHexColour(colour)) return;
		const next = withPaletteColour(palette, path, colour);
		setDraft(variant === "light" ? { ...draft, light: next } : { ...draft, dark: next });
	};

	const setMode = (mode: ThemeThingMode) => {
		if (mode === "auto" && (draft.light === null || draft.dark === null)) return;
		setDraft({ ...draft, mode });
		if (mode !== "auto") setVariant(mode);
	};

	const deriveOther = () => {
		if (!palette) return;
		const derived = deriveVariant(palette);
		setDraft(
			variant === "light" ? { ...draft, dark: derived, mode: "auto" } : { ...draft, light: derived, mode: "auto" },
		);
		setVariant(variant === "light" ? "dark" : "light");
	};

	const save = () => {
		if (!configure) return;
		void action.run(async (ctx) => {
			const committed = await configure.save({ theme: draft, expectedRevision: baseRevision }, ctx);
			setDraft(committed);
			setBaseRevision(committed.revision);
			setNotice(t("saved"));
		});
	};

	const toggleActive = () => {
		if (!configure) return;
		void action.run(async (ctx) => {
			const committed = await configure.setActive({ active: !saved.active, expectedRevision: saved.revision }, ctx);
			setBaseRevision(committed.revision);
			if (!dirty) setDraft(committed);
		});
	};

	const duplicate = () => {
		void action.run(async (ctx) => {
			const made = await makeIn(
				workspace,
				ThemeKind,
				{ name: t("copyThemeName", name), input: { theme: { ...draft, active: false } } },
				ctx,
			);
			links.open({ kind: "thing", workspace, thing: made.thing });
		});
	};

	const doImport = (text: string) => {
		const result = importTheme(text);
		if (!result.ok) {
			setNotice(result.error);
			return;
		}
		setDraft({ ...result.state, active: saved.active, revision: baseRevision });
		setVariant(result.state.mode === "light" ? "light" : "dark");
		setNotice(result.dropped.length > 0 ? t("importDropped", result.dropped.join(", ")) : t("importClean"));
	};

	const readOnly = configure === undefined;

	return (
		<div className={styles.editor} data-theme-editor="">
			<p className={styles.lead}>{t("editorLead")}</p>
			<p className={styles.status} data-theme-active={saved.active ? "true" : "false"}>
				{saved.active ? t("editorActive") : t("editorInactive")}
				{draft.base !== "" ? ` · ${resolveThemePreset(draft.base as never).label}` : ""}
			</p>
			{readOnly ? <p className={styles.lead}>{t("editorReadOnly")}</p> : null}
			{conflict ? (
				<div className={styles.banner} role="alert">
					<span>{t("conflict")}</span>
					<Button
						density="compact"
						hierarchy="secondary"
						onClick={() => {
							setDraft(saved);
							setBaseRevision(saved.revision);
						}}
						type="button"
					>
						{t("reloadDraft")}
					</Button>
				</div>
			) : null}
			<ErrorLine text={action.error} />
			<div aria-live="polite" className={styles.notice}>
				{notice}
			</div>

			<div className={styles.toolbar}>
				<SegmentedControl.Root<ThemeThingMode>
					aria-label={t("modeHeading")}
					density="compact"
					onValueChange={([next]) => {
						if (next === "light" || next === "dark" || next === "auto") setMode(next);
					}}
					value={[draft.mode]}
				>
					<SegmentedControl.Item data-theme-mode="light" disabled={readOnly || draft.light === null} value="light">
						{t("modeLight")}
					</SegmentedControl.Item>
					<SegmentedControl.Item data-theme-mode="dark" disabled={readOnly || draft.dark === null} value="dark">
						{t("modeDark")}
					</SegmentedControl.Item>
					<SegmentedControl.Item
						data-theme-mode="auto"
						disabled={readOnly || draft.light === null || draft.dark === null}
						value="auto"
					>
						{t("modeAuto")}
					</SegmentedControl.Item>
				</SegmentedControl.Root>
				<SegmentedControl.Root<Variant>
					aria-label={t("previewHeading")}
					density="compact"
					onValueChange={([next]) => {
						if (next === "light" || next === "dark") setVariant(next);
					}}
					value={[variant]}
				>
					<SegmentedControl.Item data-theme-variant="light" disabled={draft.light === null} value="light">
						{t("variantLight")}
					</SegmentedControl.Item>
					<SegmentedControl.Item data-theme-variant="dark" disabled={draft.dark === null} value="dark">
						{t("variantDark")}
					</SegmentedControl.Item>
				</SegmentedControl.Root>
				{palette !== null && otherPalette === null && !readOnly ? (
					<Button density="compact" hierarchy="secondary" onClick={deriveOther} type="button">
						{variant === "light" ? t("deriveDark") : t("deriveLight")}
					</Button>
				) : null}
				{palette !== null && otherPalette !== null && !readOnly ? (
					<Button density="compact" hierarchy="tertiary" onClick={deriveOther} type="button">
						{variant === "light" ? t("deriveDark") : t("deriveLight")}
					</Button>
				) : null}
			</div>

			<RowList>
				<CheckRow
					checked={draft.glow}
					data={{ "data-theme-glow": "" }}
					description={t("glowDescription")}
					disabled={readOnly}
					label={t("glowLabel")}
					onChange={(next) => setDraft({ ...draft, glow: next })}
				/>
				<CheckRow
					checked={previewInFolder}
					data={{ "data-theme-preview-folder": "" }}
					description={t("previewInFolderDescription")}
					label={t("previewInFolder")}
					onChange={setPreviewInFolder}
				/>
			</RowList>
			<div className={styles.toolbar}>
				<span className={styles.groupLabel}>{t("stripedHeading")}</span>
				<SegmentedControl.Root<string>
					aria-label={t("stripedHeading")}
					density="compact"
					onValueChange={([next]) =>
						setDraft({ ...draft, stripedTables: next === "on" ? true : next === "off" ? false : null })
					}
					value={[draft.stripedTables === null ? "follow" : draft.stripedTables ? "on" : "off"]}
				>
					<SegmentedControl.Item disabled={readOnly} value="follow">
						{t("stripedFollow")}
					</SegmentedControl.Item>
					<SegmentedControl.Item disabled={readOnly} value="on">
						{t("stripedOn")}
					</SegmentedControl.Item>
					<SegmentedControl.Item disabled={readOnly} value="off">
						{t("stripedOff")}
					</SegmentedControl.Item>
				</SegmentedControl.Root>
			</div>

			{palette !== null ? (
				<section aria-label={t("previewHeading")} className={styles.preview} style={previewVars as never}>
					<div className={styles.previewCard}>
						<strong>{name}</strong>
						<span className={styles.previewSecondary}>Secondary text</span>
						<span className={styles.previewAccent}>Accent</span>
						<code className={styles.previewCode}>
							<span style={{ color: palette.syntax.keyword }}>const</span>{" "}
							<span style={{ color: palette.syntax.variable }}>theme</span> ={" "}
							<span style={{ color: palette.syntax.string }}>"folder"</span>{" "}
							<span style={{ color: palette.syntax.comment }}>{"// preview"}</span>
						</code>
						<code className={styles.previewTerminal} style={{ backgroundColor: palette.codeBackground }}>
							{TERMINAL_ROLES.slice(0, 8).map((role) => (
								<span key={role} style={{ color: palette.terminal[role] }}>
									{"█"}
								</span>
							))}
						</code>
					</div>
				</section>
			) : null}

			<p className={styles.lead}>
				{draft.base === ""
					? t("fromScratch")
					: diffs.length === 0
						? t("noDiffFromBase")
						: t("diffFromBase", diffs.length, resolveThemePreset(draft.base as never).label)}
			</p>

			{palette !== null
				? TOKEN_GROUPS.map((group) => {
						const paths =
							group.map === "syntax"
								? SYNTAX_ROLES.map((role) => `syntax.${role}`)
								: group.map === "terminal"
									? TERMINAL_ROLES.map((role) => `terminal.${role}`)
									: [...group.tokens];
						return (
							<details className={styles.group} key={group.id} open={!group.collapsed}>
								<summary className={styles.groupSummary}>
									{group.label}
									{draft.base !== "" && !readOnly ? (
										<Button
											density="compact"
											hierarchy="tertiary"
											onClick={(event) => {
												event.preventDefault();
												setDraft(resetPalettePaths(draft, variant, paths));
											}}
											type="button"
										>
											{t("resetGroup")}
										</Button>
									) : null}
								</summary>
								<div className={styles.tokenGrid}>
									{paths.map((path) => (
										<TokenRow
											colour={paletteColour(palette, path)}
											differs={diffs.includes(path)}
											disabled={readOnly}
											key={path}
											label={TOKEN_LABELS[path] ?? path.split(".")[1] ?? path}
											onChange={(colour) => setColour(path, colour)}
											onReset={
												draft.base !== "" && diffs.includes(path) && !readOnly
													? () => setDraft(resetPalettePaths(draft, variant, [path]))
													: undefined
											}
											path={path}
											hexLabel={t("hexLabel", TOKEN_LABELS[path] ?? path)}
											colourLabel={t("colourLabel", TOKEN_LABELS[path] ?? path)}
											resetLabel={t("resetToken", TOKEN_LABELS[path] ?? path)}
										/>
									))}
								</div>
							</details>
						);
					})
				: null}

			<section aria-label={t("contrastHeading")} className={styles.contrast}>
				<h3 className={styles.heading}>{t("contrastHeading")}</h3>
				<p aria-live="polite" className={styles.lead}>
					{warnings === 0 ? t("contrastOk") : t("contrastSummary", warnings)}
				</p>
				<table className={styles.contrastTable}>
					<thead>
						<tr>
							<th>Pair</th>
							<th>WCAG</th>
							<th>APCA Lc</th>
							<th>Target</th>
						</tr>
					</thead>
					<tbody>
						{pairs.map((pair) => (
							<tr data-contrast-warn={pair.warn ? "true" : "false"} key={pair.label}>
								<td>
									<span
										aria-hidden="true"
										className={styles.swatch}
										style={{ backgroundColor: pair.background, color: pair.derivedForeground }}
									>
										Aa
									</span>{" "}
									{pair.label}
									{pair.derivedForeground !== pair.foreground
										? ` (authored ${pair.foreground} → derived ${pair.derivedForeground})`
										: ""}
								</td>
								<td>{pair.derivedWcag.toFixed(2)}:1</td>
								<td>{pair.derivedLc.toFixed(0)}</td>
								<td>Lc {pair.targetLc}</td>
							</tr>
						))}
					</tbody>
				</table>
			</section>

			<div className={styles.actions}>
				<Button
					data-theme-save=""
					density="compact"
					disabled={readOnly || !dirty || action.pending}
					hierarchy="primary"
					onClick={save}
					pending={action.pending}
					type="button"
				>
					{t("save")}
				</Button>
				<Button
					data-theme-activate=""
					density="compact"
					disabled={readOnly || action.pending}
					hierarchy="secondary"
					onClick={toggleActive}
					type="button"
				>
					{saved.active ? t("deactivate") : t("activate")}
				</Button>
				<Button
					density="compact"
					disabled={readOnly || action.pending}
					hierarchy="secondary"
					onClick={duplicate}
					type="button"
				>
					{t("duplicate")}
				</Button>
				{draft.base !== "" && !readOnly ? (
					<Button
						density="compact"
						hierarchy="tertiary"
						onClick={() => setDraft(resetPalettePaths(draft, variant, palettePaths()))}
						type="button"
					>
						{t("resetAll")}
					</Button>
				) : null}
			</div>

			<section aria-label={t("exportHeading")} className={styles.exportBox}>
				<h3 className={styles.heading}>{t("exportHeading")}</h3>
				<label className={styles.groupLabel} htmlFor="theme-export">
					{t("exportLabel")}
				</label>
				<textarea className={styles.textarea} id="theme-export" readOnly rows={8} value={exported} />
				<div className={styles.actions}>
					<Button
						density="compact"
						hierarchy="secondary"
						onClick={() => void navigator.clipboard?.writeText(exported)}
						type="button"
					>
						{t("copyExport")}
					</Button>
					<Button
						density="compact"
						hierarchy="secondary"
						onClick={() => {
							const url = URL.createObjectURL(new Blob([exported], { type: "application/json" }));
							const anchor = document.createElement("a");
							anchor.href = url;
							anchor.download = `${name.replace(/[^\w-]+/g, "-").toLowerCase() || "theme"}.theme.json`;
							anchor.click();
							URL.revokeObjectURL(url);
						}}
						type="button"
					>
						{t("downloadExport")}
					</Button>
				</div>
				<label className={styles.groupLabel} htmlFor="theme-import">
					{t("importLabel")}
				</label>
				<textarea
					className={styles.textarea}
					data-theme-import=""
					disabled={readOnly}
					id="theme-import"
					onChange={(event) => setImportText(event.currentTarget.value)}
					rows={6}
					value={importText}
				/>
				<div className={styles.actions}>
					<Button
						data-theme-import-apply=""
						density="compact"
						disabled={readOnly || importText.trim() === ""}
						hierarchy="secondary"
						onClick={() => doImport(importText)}
						type="button"
					>
						{t("importApply")}
					</Button>
					<Button
						density="compact"
						disabled={readOnly}
						hierarchy="tertiary"
						onClick={() => fileRef.current?.click()}
						type="button"
					>
						{t("importApply")}…
					</Button>
					<input
						accept="application/json,.json"
						aria-label={t("importLabel")}
						hidden
						onChange={(event) => {
							const file = event.currentTarget.files?.[0];
							if (file) void file.text().then(doImport);
							event.currentTarget.value = "";
						}}
						ref={fileRef}
						type="file"
					/>
				</div>
			</section>
		</div>
	);
}

function TokenRow({
	path,
	label,
	colour,
	differs,
	disabled,
	onChange,
	onReset,
	hexLabel,
	colourLabel,
	resetLabel,
}: {
	readonly path: string;
	readonly label: string;
	readonly colour: string;
	readonly differs: boolean;
	readonly disabled: boolean;
	readonly onChange: (colour: string) => void;
	readonly onReset?: (() => void) | undefined;
	readonly hexLabel: string;
	readonly colourLabel: string;
	readonly resetLabel: string;
}) {
	const [hex, setHex] = useState(colour);
	useEffect(() => setHex(colour), [colour]);
	const valid = isHexColour(hex);
	return (
		<div className={styles.tokenRow} data-theme-token={path}>
			<input
				aria-label={colourLabel}
				className={styles.colourInput}
				disabled={disabled}
				onChange={(event) => onChange(event.currentTarget.value)}
				type="color"
				value={colour}
			/>
			<span className={styles.tokenLabel}>
				{label}
				{differs ? (
					<span aria-label="differs from base" className={styles.diffDot} role="img">
						●
					</span>
				) : null}
			</span>
			<input
				aria-invalid={!valid}
				aria-label={hexLabel}
				className={styles.hexInput}
				disabled={disabled}
				maxLength={7}
				onBlur={() => {
					if (!valid) setHex(colour);
				}}
				onChange={(event) => {
					const next = event.currentTarget.value.toLowerCase();
					setHex(next);
					if (isHexColour(next)) onChange(next);
				}}
				spellCheck={false}
				value={hex}
			/>
			{onReset ? (
				<Button aria-label={resetLabel} density="compact" hierarchy="tertiary" onClick={onReset} type="button">
					↺
				</Button>
			) : null}
		</div>
	);
}
