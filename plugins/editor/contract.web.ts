// Web-only side-part token and route shape for `rcarmo.editor` (`~side/rcarmo.editor.pane[/<machine>/<path…>]`).

import { checkValue, pathSegments, segmentsPath, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { plugin, type RouteShape } from "@earendil-works/pi-roam/v1/web";
import { FilePane } from "@earendil-works/pi-roam/v1/web/files";
import { type EditorSpot, encodeShowPartSpot } from "./contract.ts";

export { encodeShowPartSpot } from "./contract.ts";

const editorWeb = plugin("rcarmo.editor");

export const EditorPane = editorWeb.sidePart<EditorSpot | undefined>("pane");

/**
 * Route shape for `EditorPane`:
 * - empty (`[]` or `[""]`): opens empty path bar ready to open any file on the session machine
 * - `[machine, ...segments]` (with optional trailing `:line` in a `"spot"` string from `Shows.showPart`): opens that file!
 */
export const editorPaneRoute: RouteShape<EditorSpot | undefined> = {
	parse: (segments) => {
		if (segments.length === 0 || (segments.length === 1 && segments[0] === "")) {
			return { value: undefined, inner: [] };
		}
		// Support single encoded string emitted by `Shows.showPart({ value })` (`"<machine>:<line>:<path>"`)
		if (segments.length === 1 && segments[0]!.includes(":")) {
			const firstColon = segments[0]!.indexOf(":");
			const secondColon = segments[0]!.indexOf(":", firstColon + 1);
			if (firstColon > 0 && secondColon > firstColon) {
				const machineRaw = segments[0]!.slice(0, firstColon);
				const lineRaw = segments[0]!.slice(firstColon + 1, secondColon);
				const pathRaw = segments[0]!.slice(secondColon + 1);
				if (checkValue(MachineId, machineRaw) === undefined && pathRaw.length > 0) {
					const parsedLine = lineRaw ? Number(lineRaw) : undefined;
					return {
						value: {
							machine: machineRaw as MachineId,
							path: pathRaw,
							...(parsedLine && Number.isInteger(parsedLine) && parsedLine > 0 ? { line: parsedLine } : {}),
						},
						inner: [],
					};
				}
			}
		}

		const [machine, ...names] = segments;
		if (machine === undefined || checkValue(MachineId, machine) !== undefined) return undefined;
		const path = segmentsPath(names);
		if (path === undefined) return undefined;
		return { value: { machine: machine as MachineId, path }, inner: [] };
	},
	format: (spot) => {
		if (!spot) return [];
		if (typeof spot === "string") return spot ? [spot] : [];
		if (spot.line !== undefined) return [encodeShowPartSpot(spot)];
		return [spot.machine, ...pathSegments(spot.path)];
	},
};

export function editorPaneKey(spot: EditorSpot | undefined): string {
	return spot ? encodeShowPartSpot(spot) : "";
}

/** SessionArea identifies each view on both phone and desktop. The surrounding
 * layout group may instead identify a sibling, or have no pane marker at all. */
export function filePaneTarget(element: HTMLElement | null, path: string) {
	const id = element?.closest<HTMLElement>("[data-coding-view]")?.dataset.codingView;
	const workspace = element?.closest<HTMLElement>("[data-coding-session]")?.dataset.codingSession as
		| WorkspaceId
		| undefined;
	if (!workspace || !id || !element) return;
	const [part, ...segments] = id.split("/");
	if (part !== `side:${FilePane.part}`) return;
	try {
		const [machine, ...names] = segments.map(decodeURIComponent);
		if (!machine || checkValue(MachineId, machine) !== undefined) return;
		// A symlink's pane names the requested path, its sheet the resolved path.
		const requested = element.closest<HTMLElement>("[data-files-pane-file]")?.dataset.filesPaneFile;
		const resolved = element.closest<HTMLElement>("[data-files-file]")?.dataset.filesFile;
		if (segmentsPath(names) !== (requested ?? path) || (resolved ?? requested ?? path) !== path) return;
		return { workspace, machine: machine as MachineId };
	} catch {
		return;
	}
}
