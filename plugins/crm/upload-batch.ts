// Shared schema and validation for the worker-to-server batch; no filenames are interpreted as paths here.
import { arr, bytes, int, obj, type Static, str } from "@earendil-works/pi-roam/v1";
import { MAX_UPLOAD_BATCH_BYTES, MAX_UPLOAD_FILE_BYTES, MAX_UPLOAD_FILES, MAX_UPLOAD_NAME_BYTES } from "./limits.ts";

export const UploadName = str({ min: 1, max: MAX_UPLOAD_NAME_BYTES });
export const UploadCount = { min: 1, max: MAX_UPLOAD_FILES };
export const UploadBatch = obj({
	files: arr(obj({ name: UploadName, size: int({ min: 1, max: MAX_UPLOAD_FILE_BYTES }) }), UploadCount),
	data: bytes({ min: 1, max: MAX_UPLOAD_BATCH_BYTES }),
});
export type UploadBatch = Static<typeof UploadBatch>;

const UTF8 = new TextEncoder();
const UNSAFE_NAME = /[\\/:]|\p{Cc}|\p{Cs}/u;

export function validateUploadNames(names: readonly string[]): void {
	if (names.length < 1 || names.length > MAX_UPLOAD_FILES || new Set(names).size !== names.length) {
		throw new Error(`Select between 1 and ${MAX_UPLOAD_FILES} distinct uploaded .eml files.`);
	}
	for (const name of names) {
		if (
			!/^[0-9a-f]{8}-/.test(name) ||
			!name.toLowerCase().endsWith(".eml") ||
			UNSAFE_NAME.test(name) ||
			UTF8.encode(name).byteLength > MAX_UPLOAD_NAME_BYTES
		) {
			throw new Error("Use exact uploaded .eml basenames, including their eight-hex-digit prefixes, without paths.");
		}
	}
}

export function validateUploadBatch({ files, data }: UploadBatch): void {
	validateUploadNames(files.map(({ name }) => name));
	let total = 0;
	for (const { size } of files) {
		if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_UPLOAD_FILE_BYTES) {
			throw new Error("Invalid CRM upload file size.");
		}
		total += size;
	}
	if (total > MAX_UPLOAD_BATCH_BYTES || total !== data.byteLength) {
		throw new Error("Invalid CRM upload batch size.");
	}
}
