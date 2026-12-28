// Pure helpers for talking to the `muse` command: its model catalogue snapshot, the
// `muse usage --json` allowance shape, and the `muse exec --json` event stream.
// Nothing here reads Muse Code's credential store; the command owns its login.

export const PROVIDER_ID = "muse-code";
export const API_ID = "muse-code-exec";

/** Environment keys that would move Muse Code off the subscription login. */
export const CONFLICTING_VARIABLES = ["META_API_KEY", "MODEL_API_KEY"] as const;

export interface MuseModel {
	readonly id: string;
	readonly name: string;
	readonly reasoning: boolean;
	readonly contextWindow: number;
	readonly maxTokens: number;
}

/**
 * Bundled catalogue snapshot (Muse Code 1.4.x). Wonder Full is subscription-seat
 * only and plan-gated; it is listed so Power/Maximum subscribers can pick it, and
 * the command refuses it on plans that do not include it.
 */
export const MUSE_MODELS: readonly MuseModel[] = [
	{ id: "muse-spark-1.3", name: "Muse Spark 1.3", reasoning: true, contextWindow: 1_048_576, maxTokens: 65_536 },
	{ id: "muse-wonder-1.0", name: "Muse Wonder", reasoning: true, contextWindow: 1_048_576, maxTokens: 65_536 },
	{
		id: "muse-wonder-full-1.0",
		name: "Muse Wonder Full",
		reasoning: true,
		contextWindow: 1_048_576,
		maxTokens: 65_536,
	},
	{ id: "muse-spark-1.2", name: "Muse Spark 1.2", reasoning: true, contextWindow: 1_048_576, maxTokens: 65_536 },
];

export interface UsageWindow {
	readonly name: "five_hour" | "seven_day";
	/** Share used, 1 = all of it. May exceed 1 when over the allowance. */
	readonly used: number;
	readonly reached: boolean;
	/** Epoch milliseconds, 0 when not told. */
	readonly resetsAt: number;
}

export interface UsageReading {
	readonly at: number;
	readonly tier: string;
	readonly windows: readonly UsageWindow[];
}

const num = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) ? value : undefined;

function windowOf(name: UsageWindow["name"], raw: unknown): UsageWindow | undefined {
	if (raw === null || typeof raw !== "object") return undefined;
	const row = raw as Record<string, unknown>;
	const percent = num(row.usedPercent) ?? num(row.used_percent);
	if (percent === undefined || percent < 0) return undefined;
	const resets = num(row.resetsAtMs) ?? num(row.resets_at_ms) ?? num(row.resetsAt) ?? num(row.resets_at) ?? 0;
	// resetsAt in seconds (older shapes) vs resetsAtMs in milliseconds.
	const resetsAt = resets > 0 && resets < 10_000_000_000 ? resets * 1000 : resets;
	return { name, used: percent / 100, reached: percent >= 100, resetsAt };
}

/**
 * Parses `muse usage --json` (schemaVersion 1):
 * `{schemaVersion:1, allowance:{tier, window:{usedPercent,resetsAtMs},
 * weekly:{usedPercent,resetsAtMs}, asOfMs, source}}`, or `allowance: null` with a
 * `reason` when there is no subscription reading. Returns undefined for anything
 * unrecognised rather than guessing.
 */
export function parseUsage(stdout: string, now: number): UsageReading | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		return undefined;
	}
	if (parsed === null || typeof parsed !== "object") return undefined;
	const root = parsed as Record<string, unknown>;
	if (root.schemaVersion !== 1) return undefined;
	const allowance = root.allowance;
	if (allowance === null || typeof allowance !== "object") return undefined;
	const row = allowance as Record<string, unknown>;
	const windows = [windowOf("five_hour", row.window), windowOf("seven_day", row.weekly)].filter(
		(w): w is UsageWindow => w !== undefined,
	);
	if (windows.length === 0) return undefined;
	const asOf = num(row.asOfMs) ?? now;
	return {
		at: Math.min(asOf, now),
		tier: typeof row.tier === "string" ? row.tier : "",
		windows,
	};
}

/** Whether the command's stderr says it is not logged in. */
export const isLoggedOut = (stderr: string): boolean => /not logged in/i.test(stderr);

/**
 * Arguments for one provider request. Contributor mode is always explicit: the
 * subscription default is on (Meta may train on prompts, code and outputs), and
 * this plugin defaults it off unless the provider was made with it on.
 * Writes and shell are disabled: Pi Roam owns tool execution, so the command is
 * a model transport here, not a second agent loose in the workspace.
 */
export function execArgs(modelId: string, contributor: boolean): string[] {
	return [
		"exec",
		"--json",
		"--model",
		modelId,
		"--contributor-mode",
		contributor ? "on" : "off",
		"--approval-mode",
		"never",
		"--disable-write",
		"--disable-shell",
		"--prompt-file",
		"/dev/stdin",
	];
}

export interface ExecEvent {
	readonly kind: "delta" | "completed" | "failed";
	readonly text: string;
}

/** One `muse exec --json` JSONL line, or undefined for events we do not surface. */
export function parseExecLine(line: string): ExecEvent | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (parsed === null || typeof parsed !== "object") return undefined;
	const row = parsed as Record<string, unknown>;
	const payload = (row.payload ?? {}) as Record<string, unknown>;
	const text =
		typeof payload.text === "string"
			? payload.text
			: typeof payload.delta === "string"
				? payload.delta
				: typeof payload.output === "string"
					? payload.output
					: "";
	switch (row.payload_type) {
		case "run.output.delta":
			return text === "" ? undefined : { kind: "delta", text };
		case "run.terminal.completed":
			return { kind: "completed", text };
		case "run.terminal.failed":
		case "run.lifecycle.failed":
			return { kind: "failed", text };
		default:
			return undefined;
	}
}

export interface TranscriptMessage {
	readonly role: string;
	readonly text: string;
}

/**
 * Flattens a conversation into one prompt for the one-shot command. This is the
 * prototype transport: history is carried as text, so prompt-cache prefix
 * stability and native tool calls are not preserved (see the deferred MSP work).
 */
export function flattenTranscript(system: string, messages: readonly TranscriptMessage[]): string {
	const parts: string[] = [];
	if (system.trim() !== "") parts.push(system.trim());
	for (const message of messages) {
		if (message.text.trim() === "") continue;
		parts.push(`<${message.role}>\n${message.text.trim()}\n</${message.role}>`);
	}
	parts.push("Answer the last user message. Do not use tools; reply with text only.");
	return parts.join("\n\n");
}
