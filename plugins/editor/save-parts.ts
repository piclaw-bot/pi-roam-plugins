// Saves too long for one call: the page sends the text in parts, and the server keeps them until the save.

import { type Context, invalid } from "@earendil-works/pi-roam/v1";
import { EDITOR_MAX_BYTES, EDITOR_SAVE_PART_CHARS } from "./contract.ts";

/** Cuts text into parts one call can carry, never between the halves of a surrogate pair. */
export function savePartsOf(text: string): string[] {
	const parts: string[] = [];
	let at = 0;
	do {
		let end = Math.min(at + EDITOR_SAVE_PART_CHARS, text.length);
		if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end -= 1;
		parts.push(text.slice(at, end));
		at = end;
	} while (at < text.length);
	return parts;
}

type SaveClient<Input, Result> = {
	readonly savePart: (
		part: { readonly upload: string; readonly index: number; readonly text: string },
		context: Context,
	) => Promise<unknown>;
	readonly saveFile: (
		input: Input & { readonly content: string; readonly upload?: string },
		context: Context,
	) => Promise<Result>;
};

/** Saves in one call when the text fits, otherwise part by part. */
export async function saveInParts<Input extends { readonly content: string }, Result>(
	client: SaveClient<Input, Result>,
	input: Input,
	context: Context,
): Promise<Result> {
	if (new TextEncoder().encode(input.content).byteLength > EDITOR_MAX_BYTES)
		throw invalid("args", "File exceeds the 2 MiB editor size limit.");
	const parts = savePartsOf(input.content);
	const content = parts.pop() ?? "";
	if (parts.length === 0) return client.saveFile(input, context);
	// `crypto.randomUUID` is missing on plain HTTP, where Pi Roam also runs.
	const upload = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	for (const [index, text] of parts.entries()) await client.savePart({ upload, index, text }, context);
	return client.saveFile({ ...input, content, upload }, context);
}

const PART_WAIT_MS = 60_000;
const MAX_UPLOADS_PER_CALLER = 4;
const MAX_UPLOADS = 32;

/** Parts received so far, each upload private to the caller that sent it. Memory is bounded by count, size and time. */
export class SaveParts {
	readonly #uploads = new Map<
		string,
		{ readonly caller: string; readonly parts: string[]; chars: number; timer?: ReturnType<typeof setTimeout> }
	>();

	add(caller: string, upload: string, index: number, text: string): void {
		const key = `${caller}\0${upload}`;
		const kept = this.#uploads.get(key) ?? { caller, parts: [], chars: 0 };
		if (kept.parts.length !== index || kept.chars + text.length > EDITOR_MAX_BYTES) {
			this.#drop(key);
			throw incomplete();
		}
		kept.parts.push(text);
		kept.chars += text.length;
		clearTimeout(kept.timer);
		kept.timer = setTimeout(() => this.#drop(key), PART_WAIT_MS);
		kept.timer.unref?.();
		this.#uploads.set(key, kept);
		const own = [...this.#uploads].filter(([, entry]) => entry.caller === caller);
		if (own.length > MAX_UPLOADS_PER_CALLER) this.#drop(own[0]![0]);
		else if (this.#uploads.size > MAX_UPLOADS) this.#drop(this.#uploads.keys().next().value!);
	}

	/** The parts as one text, which are then forgotten. */
	take(caller: string, upload: string): string {
		const key = `${caller}\0${upload}`;
		const kept = this.#uploads.get(key);
		this.#drop(key);
		if (!kept) throw incomplete();
		return kept.parts.join("");
	}

	#drop(key: string): void {
		clearTimeout(this.#uploads.get(key)?.timer);
		this.#uploads.delete(key);
	}
}

function incomplete() {
	return invalid("args", "Part of the text did not arrive. The file was not saved. Try again.");
}
