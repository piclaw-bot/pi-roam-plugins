// catalogue-test: server
import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context, Locate, withTicks } from "@earendil-works/pi-roam/v1";
import { MyPreferences } from "@earendil-works/pi-roam/v1/preferences";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { useHeld } from "@earendil-works/pi-roam/v1/web";
import { fireEvent, waitFor } from "@testing-library/dom";
import { IgnoreFolderThemesPreference, PalettePreference, ThemeEditorView, ThemeKind } from "../contract.ts";
import { ThemeEditor } from "../editor.tsx";
import { REMEMBERED_KEY } from "../remembered.ts";
import { themeStateFromBase } from "../theme-state.ts";
import themesWeb from "../web.tsx";

async function openEditor() {
	const page = await componentPage({
		as: "editor",
		builtIns: ["things", "chrome", "commands", "preferences"],
		facets: [{ name: "rcarmo.themes", facet: themesWeb }],
	});
	const theme = await page.make(ThemeKind, { name: "Dracula theme", input: { base: "dracula" } });
	page.show(theme, ThemeEditorView);
	return page;
}

it("edits a token, saves, activates, previews in folder and rejects bad import", async () => {
	const page = await openEditor();
	await waitFor(() => assert.ok(document.querySelector("[data-theme-editor]") !== null, "editor renders"));
	assert.ok(document.querySelector('[data-theme-token="accent"]') !== null, "accent token row");
	assert.ok(document.querySelector('[data-theme-token="syntax.keyword"]') !== null, "syntax token row");
	assert.ok(document.querySelector('[data-theme-token="terminal.red"]') !== null, "terminal token row");

	const accentHex = document.querySelector<HTMLInputElement>('[data-theme-token="accent"] input[aria-label$="hex"]');
	assert.ok(accentHex !== null);
	fireEvent.change(accentHex, { target: { value: "#123456" } });
	const save = document.querySelector<HTMLButtonElement>("[data-theme-save]");
	assert.ok(save !== null && !save.disabled, "save enabled after edit");
	const pending = page.calls.hold(ThemeKind.contract, "save");
	try {
		await page.user.click(save);
		await pending.made;
		assert.ok(accentHex.disabled, "edits cannot be lost while saving");
	} finally {
		pending.release();
	}
	await waitFor(() => assert.ok(document.body.textContent?.includes("Saved.")));

	const activate = document.querySelector<HTMLButtonElement>("[data-theme-activate]");
	assert.ok(activate !== null);
	await page.user.click(activate);
	await waitFor(() =>
		assert.equal(document.querySelector("[data-theme-active]")?.getAttribute("data-theme-active"), "true"),
	);

	// Preview in folder applies the draft to the page and reverts on toggle off.
	const preview = await page.screen.findByRole("checkbox", { name: "Preview in this folder" });
	await page.user.click(preview);
	await waitFor(() => assert.equal(preview.getAttribute("aria-checked"), "true", "preview toggles on"));
	await waitFor(() => assert.equal(document.documentElement.dataset.piTheme, "custom"));
	await page.user.click(preview);
	await waitFor(() => assert.equal(preview.getAttribute("aria-checked"), "false", "preview toggles off"));

	// Import of a CSS-injection payload is refused and leaves the draft alone.
	const importBox = document.querySelector<HTMLTextAreaElement>("[data-theme-import]");
	assert.ok(importBox !== null);
	fireEvent.change(importBox, {
		target: { value: '{"theme":{"mode":"dark","dark":{"accent":"url(evil)"}}}' },
	});
	await page.user.click(document.querySelector<HTMLButtonElement>("[data-theme-import-apply]")!);
	await waitFor(() => assert.ok(document.body.textContent?.includes("base must be a short string")));
	assert.deepEqual(page.errors, []);
});

it("viewer reads the editor without configure controls enabled", async () => {
	const page = await openEditor();
	await waitFor(() => assert.ok(document.querySelector("[data-theme-editor]") !== null));
	await page.setRole("viewer");
	await page.loaded();
	await waitFor(() => {
		const save = document.querySelector<HTMLButtonElement>("[data-theme-save]");
		assert.ok(save === null || save.disabled, "viewer cannot save");
	});
	assert.deepEqual(page.errors, []);
});

it("follows a moved theme from above, respects Disable here and falls back when removed", async () => {
	const page = await componentPage({
		as: "owner",
		builtIns: ["things", "chrome", "commands", "preferences"],
		facets: [{ name: "rcarmo.themes", facet: themesWeb }],
	});
	const thing = await page.make(ThemeKind, { input: { base: "dracula" } });
	const other = await page.make(ThemeKind, { input: { base: "github" } });
	page.show(other, ThemeEditorView);
	const editor = withTicks(
		await page.host.get(ThemeKind.contract, { workspace: page.team, thing }, context),
		"configure",
	)!;
	await editor.setActive({ active: true, expectedRevision: 0 }, context);
	const canvas = () => document.documentElement.style.getPropertyValue("--semantic-color-background-canvas");
	await waitFor(() => assert.equal(canvas(), "#282a36"));
	await page.things.move({ thing, from: page.team, workspace: page.pi });
	await page.things.setSwitch({ workspace: page.team, item: { kind: "thing", thing }, shown: true });
	await page.loaded();
	assert.notEqual(canvas(), "#282a36", "a move does not select the theme in the parent");
	const parent = withTicks(
		await page.host.get(ThemeKind.contract, { workspace: page.pi, thing }, context),
		"configure",
	)!;
	await parent.setActive({ active: true, expectedRevision: 1 }, context);
	await page.loaded();
	assert.equal(canvas(), "#282a36", "inherits from the parent");
	// Host navigation normally loads Locate before the view. Mount the actual editor
	// with its own hold to exercise a delayed placement independently of that gate.
	function DirectEditor() {
		const hold = useHeld(ThemeKind.contract, { thing, workspace: page.team }, ["theme"]);
		return hold.kind === "ready" ? (
			<ThemeEditor
				workspace={page.team}
				thing={thing}
				held={hold.held}
				route={{ value: undefined, inner: [], go() {}, replace() {} }}
			/>
		) : null;
	}
	page.frames.gate(Locate.name);
	try {
		page.render(<DirectEditor />);
		await waitFor(() => assert.ok(page.frames.held().some((f) => f.kind === "hold" && f.contract === Locate.name)));
		const pending = await page.screen.findByRole<HTMLButtonElement>(
			"button",
			{ name: "Activation" },
			{ timeout: 3500 },
		);
		const field = page.screen.getByRole<HTMLInputElement>("textbox", { name: "Accent hex" });
		fireEvent.change(field, { target: { value: "#123456" } });
		assert.ok(pending.disabled);
		assert.ok(page.screen.getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled);
		assert.equal(page.screen.queryByRole("button", { name: "Stop using in this folder" }) === null, true);
	} finally {
		page.frames.release();
	}
	await page.loaded();
	assert.match(document.body.textContent ?? "", /Inherited from Global/);
	assert.ok(!page.screen.getByRole<HTMLButtonElement>("button", { name: "Stop using in parent folder" }).disabled);
	assert.ok(!page.screen.getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled);
	page.show(other, ThemeEditorView);
	await page.loaded();
	const personal = await page.host.get(MyPreferences, { key: PalettePreference.name }, context);
	const ignore = await page.host.get(MyPreferences, { key: IgnoreFolderThemesPreference.name }, context);
	const nord = themeStateFromBase("nord").dark!.bgPrimary;
	await personal.set({ version: 1, value: "nord" }, context);
	await ignore.set({ version: 1, value: true }, context);
	await page.loaded();
	assert.equal(canvas(), nord);
	await ignore.set({ version: 1, value: false }, context);
	await page.loaded();
	assert.equal(canvas(), "#282a36");
	await page.things.setSwitch({ workspace: page.team, item: { kind: "thing", thing }, shown: false });
	await page.loaded();
	assert.equal(canvas(), nord);
	await page.things.setSwitch({ workspace: page.team, item: { kind: "thing", thing }, shown: true });
	await waitFor(() => assert.equal(canvas(), "#282a36"));
	await page.things.remove({ workspace: page.pi, thing });
	await page.loaded();
	assert.equal(canvas(), nord);
	assert.deepEqual(page.errors, []);
});

it("pins the displayed parent when a theme moves before activation reaches the server", async () => {
	const page = await componentPage({
		as: "owner",
		builtIns: ["things", "chrome", "commands", "preferences"],
		facets: [{ name: "rcarmo.themes", facet: themesWeb }],
	});
	const current = await page.make(ThemeKind, { input: { base: "dracula" } });
	const thing = await page.make(ThemeKind, { input: { base: "github" } });
	const local = withTicks(
		await page.host.get(ThemeKind.contract, { workspace: page.team, thing: current }, context),
		"configure",
	)!;
	await local.setActive({ active: true, expectedRevision: 0 }, context);
	await page.things.move({ from: page.team, workspace: page.pi, thing });
	await page.things.setSwitch({ workspace: page.team, item: { kind: "thing", thing }, shown: true });
	page.show(thing, ThemeEditorView);
	const activate = await page.screen.findByRole("button", { name: "Use in parent folder" });
	assert.match(document.body.textContent ?? "", /Inherited from Global/);
	const pending = page.calls.hold(ThemeKind.contract, "setActive");
	try {
		await page.user.click(activate);
		assert.deepEqual((await pending.made).args, [{ active: true, expectedRevision: 0, expectedHome: page.pi }]);
		await page.things.move({ from: page.pi, workspace: page.team, thing });
	} finally {
		pending.release();
	}
	await page.loaded();
	assert.match(document.body.textContent ?? "", /home folder changed/);
	assert.equal(local.theme.value.active, true);
	assert.equal(document.querySelector("[data-theme-active]")?.getAttribute("data-theme-active"), "false");
	assert.deepEqual(page.errors, []);
});

it("follows clean updates and never rebases a conflicting draft through activation", async () => {
	const page = await componentPage({
		as: "editor",
		builtIns: ["things", "chrome", "commands", "preferences"],
		facets: [{ name: "rcarmo.themes", facet: themesWeb }],
	});
	const thing = await page.make(ThemeKind, { input: { base: "dracula" } });
	page.show(thing, ThemeEditorView);
	const editor = withTicks(
		await page.host.get(ThemeKind.contract, { workspace: page.team, thing }, context),
		"configure",
	)!;
	const accent = await page.screen.findByRole<HTMLInputElement>("textbox", { name: "Accent hex" });
	const updated = await editor.save({ theme: themeStateFromBase("nord"), expectedRevision: 0 }, context);
	await page.loaded();
	assert.equal(accent.value, updated.dark!.accent);
	fireEvent.change(accent, { target: { value: "#123456" } });
	await editor.save({ theme: themeStateFromBase("solarized-light"), expectedRevision: 1 }, context);
	const reload = await page.screen.findByRole("button", { name: "Reload saved theme" });
	assert.equal(accent.value, "#123456");
	for (const name of ["Save", "Use in this folder"])
		assert.ok(page.screen.getByRole<HTMLButtonElement>("button", { name }).disabled);
	await page.user.click(reload);
	await waitFor(() =>
		assert.equal(
			page.screen.getByRole<HTMLInputElement>("textbox", { name: "Accent hex" }).value,
			themeStateFromBase("solarized-light").light!.accent,
		),
	);
	assert.deepEqual(page.errors, []);
});

it("unmounting an inactive editor cancels its preview without saving colours or preferences", async () => {
	const page = await openEditor();
	const accent = await page.screen.findByRole<HTMLInputElement>("textbox", { name: "Accent hex" });
	const previous = localStorage.getItem(REMEMBERED_KEY);
	fireEvent.change(accent, { target: { value: "#123456" } });
	const preview = page.screen.getByRole("checkbox", { name: "Preview in this folder" });
	preview.focus();
	await page.user.keyboard("[Space]");
	const root = document.documentElement;
	assert.equal(root.style.getPropertyValue("--semantic-color-background-fill-primary"), "#123456");
	assert.equal(localStorage.getItem(REMEMBERED_KEY), previous);
	page.render(null);
	await page.loaded();
	assert.equal(root.dataset.piTheme, undefined);
	assert.equal(root.style.getPropertyValue("--semantic-color-background-fill-primary"), "");
	assert.ok(!page.calls.log.some(({ method }) => ["save", "setActive", "set"].includes(method)));
	assert.deepEqual(page.errors, []);
});
