// catalogue-test: server
import assert from "node:assert/strict";
import { it } from "node:test";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { fireEvent, waitFor } from "@testing-library/dom";
import { ThemeEditorView, ThemeKind } from "../contract.ts";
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
	await page.user.click(save);
	await waitFor(() => assert.ok(document.body.textContent?.includes("Saved.")));

	const activate = document.querySelector<HTMLButtonElement>("[data-theme-activate]");
	assert.ok(activate !== null);
	await page.user.click(activate);
	await waitFor(() =>
		assert.equal(document.querySelector("[data-theme-active]")?.getAttribute("data-theme-active"), "true"),
	);

	// Preview in folder applies the draft to the page and reverts on toggle off.
	const previewRow = document.querySelector("[data-theme-preview-folder]");
	const preview = previewRow?.querySelector<HTMLElement>('[role="checkbox"], input[type="checkbox"]');
	assert.ok(preview !== null && preview !== undefined, "preview checkbox renders");
	await page.user.click(preview);
	await waitFor(() =>
		assert.ok(
			preview.getAttribute("aria-checked") === "true" || (preview as HTMLInputElement).checked === true,
			"preview toggles on",
		),
	);
	await waitFor(() => assert.equal(document.documentElement.dataset.piTheme, "custom"));
	await page.user.click(preview);
	await waitFor(() =>
		assert.ok(
			preview.getAttribute("aria-checked") === "false" || (preview as HTMLInputElement).checked === false,
			"preview toggles off",
		),
	);

	// Import of a CSS-injection payload is refused and leaves the draft alone.
	const importBox = document.querySelector<HTMLTextAreaElement>("[data-theme-import]");
	assert.ok(importBox !== null);
	fireEvent.change(importBox, {
		target: { value: '{"theme":{"mode":"dark","dark":{"accent":"url(evil)"}}}' },
	});
	await page.user.click(document.querySelector<HTMLButtonElement>("[data-theme-import-apply]")!);
	await waitFor(() => assert.ok(document.body.textContent?.includes("must be a #rrggbb colour")));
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
