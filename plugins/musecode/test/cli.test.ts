import assert from "node:assert/strict";
import { it } from "node:test";
import { execArgs, flattenTranscript, isLoggedOut, parseExecLine, parseUsage } from "../cli.ts";

it("parses a muse usage --json allowance reading", () => {
	const reading = parseUsage(
		JSON.stringify({
			schemaVersion: 1,
			allowance: {
				tier: "Muse Code Power Usage",
				window: { usedPercent: 35, resetsAtMs: 1_796_452_519_000 },
				weekly: { usedPercent: 90, resetsAtMs: 1_796_601_600_000 },
				asOfMs: 1_796_435_012_227,
				source: "subscription",
			},
		}),
		1_796_435_100_000,
	);
	assert.equal(reading?.tier, "Muse Code Power Usage");
	assert.deepEqual(
		reading?.windows.map((w) => [w.name, w.used, w.reached]),
		[
			["five_hour", 0.35, false],
			["seven_day", 0.9, false],
		],
	);
});

it("rejects allowance null, other schemas and malformed JSON", () => {
	assert.equal(
		parseUsage(JSON.stringify({ schemaVersion: 1, allowance: null, reason: "server_sent_no_usage" }), 0),
		undefined,
	);
	assert.equal(parseUsage(JSON.stringify({ schemaVersion: 2, allowance: {} }), 0), undefined);
	assert.equal(parseUsage("not json", 0), undefined);
});

it("accepts snake_case fields and second-based resets, caps asOf at now", () => {
	const reading = parseUsage(
		JSON.stringify({
			schemaVersion: 1,
			allowance: { weekly: { used_percent: 100, resets_at: 1_796_601_600 }, asOfMs: 9_999_999_999_999 },
		}),
		1_796_435_100_000,
	);
	assert.equal(reading?.at, 1_796_435_100_000);
	assert.deepEqual(reading?.windows, [{ name: "seven_day", used: 1, reached: true, resetsAt: 1_796_601_600_000 }]);
});

it("always passes contributor mode explicitly, off unless opted in", () => {
	assert.ok(execArgs("muse-spark-1.3", false).join(" ").includes("--contributor-mode off"));
	assert.ok(execArgs("muse-spark-1.3", true).join(" ").includes("--contributor-mode on"));
	assert.ok(execArgs("muse-spark-1.3", false).includes("--disable-write"));
	assert.ok(execArgs("muse-spark-1.3", false).includes("--disable-shell"));
});

it("parses exec JSONL deltas and terminal events, ignores the rest", () => {
	assert.deepEqual(parseExecLine(JSON.stringify({ payload_type: "run.output.delta", payload: { text: "hi" } })), {
		kind: "delta",
		text: "hi",
	});
	assert.deepEqual(
		parseExecLine(JSON.stringify({ payload_type: "run.terminal.completed", payload: { text: "done" } })),
		{ kind: "completed", text: "done" },
	);
	assert.equal(parseExecLine(JSON.stringify({ payload_type: "task.lifecycle.started", payload: {} })), undefined);
	assert.equal(parseExecLine(""), undefined);
});

it("flattens a transcript with roles and a text-only instruction", () => {
	const prompt = flattenTranscript("Be brief.", [
		{ role: "user", text: "Hello" },
		{ role: "assistant", text: "Hi" },
		{ role: "user", text: "  " },
	]);
	assert.match(prompt, /Be brief\./);
	assert.match(prompt, /<user>\nHello\n<\/user>/);
	assert.match(prompt, /reply with text only/);
});

it("recognises the logged-out usage error", () => {
	assert.ok(isLoggedOut("muse usage: not logged in: run `muse login` first"));
	assert.ok(!isLoggedOut("network unreachable"));
});
