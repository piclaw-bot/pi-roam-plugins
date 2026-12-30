// In-page preview override: the editor's "Preview in this folder" publishes a
// draft theme here; the global apply hold paints it over folder/personal
// resolution until the editor turns it off or unmounts. Never persisted.

import type { ThemeThingState } from "./theme-state.ts";

let preview: ThemeThingState | null = null;
const listeners = new Set<() => void>();

export function setPreviewTheme(state: ThemeThingState | null): void {
	if (preview === state) return;
	preview = state;
	for (const listener of listeners) listener();
}

export function previewTheme(): ThemeThingState | null {
	return preview;
}

export function subscribePreview(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}
