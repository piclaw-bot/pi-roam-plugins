// Muse Code's requests on a session's worker: each goes through a `muse exec`
// process of this worker, with the command's own subscription login. Pi Roam owns
// tool execution, so the command runs with writes and shell disabled and answers
// text only; native tool-call bridging over MSP is deferred (see README).
import { spawn } from "node:child_process";
import { BACKGROUND_CONTEXT, contribute, defineFacet, epochOf, type Provider } from "@earendil-works/pi-roam/v1";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	createProvider,
	getCurrentSystemPrompt,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
	WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import { thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { API_ID, execArgs, flattenTranscript, PROVIDER_ID, parseExecLine, parseUsage } from "./cli.ts";
import { MuseModels, UsageReports } from "./contract.ts";
import { musecodePlugin } from "./plugin.ts";

export default defineFacet((host, self) => {
	thingHarness(self, MuseModels);
	let worker: WorkerRuntime | undefined;
	contribute(host, musecodePlugin.id("usage"), (part) => {
		const runtime = part.registry(WorkerRuntime);
		part.open(
			async () => {
				worker = runtime.value;
			},
			() => {
				worker = undefined;
			},
		);
	});
	/** Tells the server the allowance after an answer; a lost report is made good by the next. */
	const reportUsage = (env: Record<string, string>) => {
		const child = spawn("muse", ["usage", "--json"], { env: { ...process.env, ...env } });
		let stdout = "";
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		child.on("error", () => {});
		child.on("close", () => {
			const reading = parseUsage(stdout, Date.now());
			if (reading === undefined) return;
			worker?.host
				.root(
					async (ctx) =>
						(await ctx.get(UsageReports, {})).report(
							{
								at: epochOf(reading.at),
								tier: reading.tier,
								windows: reading.windows.map((w) => ({ ...w, resetsAt: epochOf(w.resetsAt) })),
							},
							ctx,
						),
					BACKGROUND_CONTEXT,
				)
				.catch(() => {});
		});
	};
	self.contribute(ModelProviderCode, [{ kind: MuseModels.name, load: async () => provider(reportUsage) }]);
});

function provider(reportUsage: (env: Record<string, string>) => void): Provider {
	const stream = (model: Model<typeof API_ID>, context: TranscriptContext, options?: SimpleStreamOptions) =>
		streamMuse(model, context, options, reportUsage);
	return createProvider({
		id: PROVIDER_ID,
		name: "Muse Code",
		auth: { apiKey: { name: "Muse Code", resolve: async () => ({ auth: {} }) } },
		models: [],
		api: { [API_ID]: { stream, streamSimple: stream } },
	});
}

const textOf = (content: unknown): string => {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => (block !== null && typeof block === "object" && "text" in block ? String(block.text ?? "") : ""))
		.join("");
};

function streamMuse(
	model: Model<typeof API_ID>,
	context: TranscriptContext,
	options: SimpleStreamOptions | undefined,
	reportUsage: (env: Record<string, string>) => void,
) {
	const stream = createAssistantMessageEventStream();
	const output: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "pending",
		timestamp: Date.now(),
	};
	void (async () => {
		try {
			const env = { ...(options?.env ?? {}) };
			const contributor = env.MUSECODE_CONTRIBUTOR === "on";
			delete env.MUSECODE_CONTRIBUTOR;
			// Subscription only: an API key in the environment would move billing
			// to pay-as-you-go. The server refuses to authorize in that case; strip
			// here too so a worker environment cannot reintroduce it.
			delete env.META_API_KEY;
			delete env.MODEL_API_KEY;
			const prompt = flattenTranscript(
				getCurrentSystemPrompt(context.messages),
				context.messages.map((message) => ({ role: message.role, text: textOf(message.content) })),
			);
			stream.push({ type: "start", partial: output });
			const child = spawn("muse", execArgs(model.id, contributor), {
				env: { ...process.env, ...env },
				signal: options?.signal,
			});
			child.stdin.end(prompt);
			let buffer = "";
			let stderr = "";
			let text = "";
			let started = false;
			const emit = (delta: string) => {
				if (delta === "") return;
				if (!started) {
					started = true;
					output.content = [{ type: "text", text: "" }];
					stream.push({ type: "text_start", contentIndex: 0, partial: output });
				}
				text += delta;
				output.content = [{ type: "text", text }];
				stream.push({ type: "text_delta", contentIndex: 0, delta, partial: output });
			};
			child.stderr.on("data", (chunk: Buffer) => {
				stderr += chunk.toString();
			});
			const done = new Promise<number>((resolve, reject) => {
				child.on("error", reject);
				child.on("close", (code) => resolve(code ?? 1));
				child.stdout.on("data", (chunk: Buffer) => {
					buffer += chunk.toString();
					const lines = buffer.split("\n");
					buffer = lines.pop() ?? "";
					for (const line of lines) {
						const event = parseExecLine(line);
						if (event?.kind === "delta") emit(event.text);
						if (event?.kind === "completed" && text === "") emit(event.text);
						if (event?.kind === "failed") stderr += event.text;
					}
				});
			});
			const code = await done;
			if (buffer.trim() !== "") {
				const event = parseExecLine(buffer);
				if (event?.kind === "completed" && text === "") emit(event.text);
			}
			if (code !== 0) throw new Error(stderr.trim() || `muse exec exited with ${code}`);
			if (started) stream.push({ type: "text_end", contentIndex: 0, content: text, partial: output });
			output.stopReason = "stop";
			stream.push({ type: "done", reason: "stop", message: output });
			stream.end();
			reportUsage(env);
		} catch (error) {
			output.stopReason = options?.signal?.aborted ? "aborted" : "error";
			output.errorMessage = error instanceof Error ? error.message : String(error);
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	})();
	return stream;
}
