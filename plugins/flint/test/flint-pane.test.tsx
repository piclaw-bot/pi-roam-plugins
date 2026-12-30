// catalogue-test: preferences
// roam-test: server shared/test/scheme.node.ts
import assert from "node:assert/strict";
import { it } from "node:test";
import { allow, constant, BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { DESKTOP, ids, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { waitFor, within } from "@testing-library/dom";
import { fixturePage } from "../../../shared/test/component.ts";
import { FlintService, FlintUpdateLinksPreference } from "../contract.ts";
import flintWeb, { FlintFileViewer } from "../web.tsx";

it("keeps the rename draft across themes and applies only a current preview", async () => {
	const machine = ids.thing("machine", Machine);
	const session = ids.session("flint");
	const root = "/vault";
	const path = `${root}/sub/Old.md`;
	const requests: boolean[] = [];
	const indexFolders: (string | undefined)[] = [];
	const unused = async (): Promise<never> => {
		throw new Error("Unexpected request");
	};
	const page = await fixturePage(
		{
			tree: {
				workspace: ids.workspace("pi"),
				kind: ids.kind("pi.things.pi"),
				name: "Root",
				children: [{ workspace: session, kind: ids.kind("pi.sessions.session"), name: "Flint" }],
			},
			preferences: [[FlintUpdateLinksPreference, true]],
			serve: [
				{
					serve: (host) => {
						host.serve(
							FlintService,
							() => ({
								readNote: async () => ({
									machine,
									path,
									content: "# Old\n\n$$x^2$$\n\n```math\ny=3\n```\n\n```mermaid\nflowchart LR\nA --> B\n```\n",
									size: 6,
									mtimeMs: 123,
									sha256: "a".repeat(64),
									writable: true,
								}),
								vaultIndex: async ({ folder, notePath }) => {
									assert.equal(notePath, path);
									indexFolders.push(folder);
									return {
										machine,
										root,
										hasObsidian: false,
										entries: [],
										tags: [],
										propertyTypes: [],
										inferredTypes: [],
										templateFolder: "",
										dailyFolder: "",
										dailyFormat: "",
										dailyTemplate: "",
										fileCount: 1,
										truncated: false,
										builtAtMs: 1,
									};
								},
								listFolder: async () => ({
									machine,
									path: root,
									entries: [{ name: "Other.md", path: `${root}/Other.md`, kind: "file" as const }],
								}),
								renameEntry: async ({ from, to, planOnly, expectedRevision }) => {
									if (!planOnly) assert.equal(expectedRevision, "b".repeat(64));
									requests.push(planOnly);
									return {
										machine,
										from,
										to,
										kind: "file" as const,
										changes: [],
										skipped: [],
										totalReplacements: 0,
										applied: !planOnly,
										revision: "b".repeat(64),
										truncated: false,
									};
								},
								saveNote: unused,
								resolveTarget: unused,
								readAsset: unused,
								writeAsset: unused,
								createNote: unused,
								resolveWikilink: unused,
								findFiles: unused,
								backlinks: unused,
								searchNotes: unused,
								deleteEntry: unused,
								createFolder: unused,
								setPropertyType: unused,
							}),
							{ admit: () => constant(allow({})) },
						);
					},
				},
			],
			builtIns: [
				"things",
				"chrome",
				"commands",
				"preferences",
				"sessions",
				"transcript",
				"mentions",
				"layout",
				"coding",
				"files",
			],
			facets: [{ name: "rcarmo.flint", facet: flintWeb }],
			address: "/",
			viewport: DESKTOP,
			colorScheme: "light",
		},
		ctx,
	);
	page.render(
		<div data-coding-session={session} style={{ display: "flex", height: "90vh", width: "95vw" }}>
			<FlintFileViewer
				explicitMachine={machine}
				explicitFolder={root}
				file={{ path, name: "Old.md", size: 6, text: async () => "", url: async () => "", page: async () => "" }}
				onStatus={() => {}}
			/>
		</div>,
	);
	await waitFor(() =>
		assert.ok(Boolean(document.querySelector("[data-flint-cm]")?.shadowRoot?.querySelector(".cm-content"))),
	);
	const shadow = document.querySelector("[data-flint-cm]")!.shadowRoot!;
	await waitFor(
		() =>
			assert.equal(
				shadow.querySelectorAll(".cm-md-math-display math").length,
				2,
				shadow.querySelector(".cm-content")?.textContent ?? "",
			),
		{ timeout: 8000 },
	);
	await waitFor(() => assert.ok(Boolean(shadow.querySelector(".cm-md-diagram img"))), { timeout: 8000 });
	await page.user.click(page.screen.getByRole("button", { name: "Files" }));
	await page.user.click(await page.screen.findByRole("button", { name: "Rename" }));
	assert.equal(indexFolders.at(-1), root);
	const dialog = within(document.querySelector<HTMLElement>("[data-flint-rename]")!);
	const input = dialog.getByRole("textbox") as HTMLInputElement;
	const apply = () => dialog.getByRole("button", { name: "Rename and update links" }) as HTMLButtonElement;
	await page.user.clear(input);
	await page.user.type(input, "Review.md");
	for (const viewport of [PHONE, DESKTOP])
		for (const scheme of ["dark", "light"] as const) {
			await page.behavior.setViewport(viewport, scheme);
			assert.equal(input.value, "Review.md");
			assert.ok(document.activeElement === input);
		}
	assert.ok(apply().disabled);
	await page.user.click(dialog.getByRole("button", { name: "Preview link updates" }));
	await waitFor(() => assert.ok(!apply().disabled));
	await page.user.type(input, "x");
	assert.ok(apply().disabled);
	await page.user.click(dialog.getByRole("button", { name: "Preview link updates" }));
	await waitFor(() => assert.ok(!apply().disabled));
	await page.user.click(apply());
	await waitFor(() => assert.deepEqual(requests, [true, true, false]));
	await page.close(ctx);
});
