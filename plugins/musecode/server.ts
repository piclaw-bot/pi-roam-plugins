// Muse Code's models on the server: where the command is, what it says of its
// login, and how much of the subscription allowance is used. The command owns its
// login; this plugin never reads its credential store.
import { execFile } from "node:child_process";
import {
	type Admission,
	type AdmitSelf,
	allow,
	bool,
	constant,
	defineFacet,
	deny,
	EpochMs,
	epochNow,
	epochOf,
	type FacetHost,
	invalid,
	type JsonValue,
	map,
	method,
	NO_TIME,
	obj,
	type PiRoamPrincipal,
	PluginError,
	reportError,
	str,
	unknown,
	type Watchable,
} from "@earendil-works/pi-roam/v1";
import {
	DEFAULT_PROMPT_CACHE,
	ModelId,
	type ModelInfo,
	type ModelProviderInfo,
	ModelsRefreshedAt,
	PromptCache,
	type ProviderTypeId,
} from "@earendil-works/pi-roam/v1/providers";
import { callerOfPrincipal, givesTo, thingServer } from "@earendil-works/pi-roam/v1/server";
import {
	CheckSchedule,
	ModelDefinitions,
	ModelRows,
	modelDefinition,
	modelInfo,
	modelRows,
	setPromptCache,
} from "@earendil-works/pi-roam/v1/server/providers";
import { ShellVariableFollowers } from "@earendil-works/pi-roam/v1/server/shell-env";
import { API_ID, CONFLICTING_VARIABLES, isLoggedOut, MUSE_MODELS, PROVIDER_ID, parseUsage } from "./cli.ts";
import { type CliStatus, CliStatus as CliStatusSchema, MuseModels, UsageReading, UsageReports } from "./contract.ts";
import { messages } from "./messages.ts";
import { musecodePlugin } from "./plugin.ts";

const CHECK_MS = 4 * 60 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;
const SHELL_MS = 30_000;
const VARIABLES = ["PATH"] as const;

const NO_USAGE: UsageReading = { at: NO_TIME, tier: "", windows: [] };

interface Capture {
	readonly stdout: string;
	readonly stderr: string;
	readonly code: number | undefined;
	readonly missing: boolean;
}

function capture(command: string, args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<Capture> {
	return new Promise((resolve, reject) => {
		execFile(command, args, { env, signal, timeout: 20_000, maxBuffer: 1_048_576 }, (error, stdout, stderr) => {
			if (signal?.aborted) {
				reject(error ?? new Error("aborted"));
				return;
			}
			const code = (error as NodeJS.ErrnoException | null)?.code;
			resolve({
				stdout: String(stdout),
				stderr: String(stderr),
				code: typeof code === "number" ? code : error ? 1 : 0,
				missing: code === "ENOENT",
			});
		});
	});
}

const modelDefinitionOf = (id: string) => {
	const model = MUSE_MODELS.find((m) => m.id === id);
	if (model === undefined) return undefined;
	return {
		id: model.id as ModelId,
		name: model.name,
		api: API_ID,
		provider: PROVIDER_ID as ProviderTypeId,
		baseUrl: "http://localhost:0",
		reasoning: model.reasoning,
		input: ["text" as const],
		// Flat-rate subscription: no per-token cost is charged to the plan holder.
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
	};
};

const Cli = musecodePlugin.local("cli", {
	version: 1,
	params: {},
	members: {
		status: CliStatusSchema,
		rows: ModelRows,
		refreshedAt: ModelsRefreshedAt,
		env: map(str()),
		usage: UsageReading,
		about: obj({ version: str(), checkedAt: EpochMs }),
		definition: method(obj({ model: ModelId }), unknown()),
		check: method(obj({})),
		report: method(UsageReading),
		contributors: map(bool()),
		setContributor: method(obj({ thing: str(), contributor: bool() })),
	},
});

const PromptCacheValue = musecodePlugin.thingValue(MuseModels, "prompt-cache", {
	version: 1,
	schema: PromptCache,
	empty: DEFAULT_PROMPT_CACHE,
});

const refused = (text: string) => new PluginError(musecodePlugin.id("refused"), text, { details: "" });

function serveCli(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(Cli, (_params, self) => {
		const schedule = new CheckSchedule();
		schedule.dueIn(SHELL_MS);
		const ended = new AbortController();
		const told = new Map<string, string | undefined>();
		let asked = 0;
		const ask = () => {
			asked++;
			schedule.dueAt(0);
		};

		const status = self.writable<CliStatus>({ state: "checking", tier: "", variables: [] });
		const usage = self.writable<UsageReading>(NO_USAGE);
		const about = self.writable({ version: "", checkedAt: NO_TIME });
		const envOut = self.writable<Record<string, string>>({});
		const refreshedAt = self.writable<ModelsRefreshedAt>({ kind: "never" });
		const contributors = self.writable<Record<string, boolean>>({});

		const check = async (signal?: AbortSignal): Promise<boolean> => {
			const env: Record<string, string> = {};
			for (const [name, value] of told) if (value !== undefined && value !== "") env[name] = value;
			const all: NodeJS.ProcessEnv = { ...process.env, ...env };
			const variables = CONFLICTING_VARIABLES.filter((name) => (all[name] ?? "") !== "");
			const versionRun = await capture("muse", ["--version"], all, signal);
			if (versionRun.missing) {
				status.set({ state: "missing", tier: "", variables: [...variables] });
				about.set({ version: "", checkedAt: epochNow() });
				return false;
			}
			const version = /\d+\.\d+\.\d+[\w.+-]*/.exec(versionRun.stdout)?.[0] ?? "";
			about.set({ version, checkedAt: epochNow() });
			envOut.set(env);
			if (variables.length > 0) {
				status.set({ state: "conflict", tier: "", variables: [...variables] });
				return false;
			}
			const usageRun = await capture("muse", ["usage", "--json"], all, signal);
			if (usageRun.code !== 0 && isLoggedOut(usageRun.stderr)) {
				status.set({ state: "loggedOut", tier: "", variables: [] });
				usage.set(NO_USAGE);
				return false;
			}
			const reading = parseUsage(usageRun.stdout, Date.now());
			if (reading === undefined) {
				// Logged in but no allowance reading (pay-as-you-go, or nothing spent
				// yet): the provider still works; usage shows after a reading exists.
				status.set({ state: usageRun.code === 0 ? "ready" : "unknown", tier: "", variables: [] });
				return usageRun.code === 0;
			}
			status.set({ state: "ready", tier: reading.tier, variables: [] });
			usage.set({
				at: epochOf(reading.at),
				tier: reading.tier,
				windows: reading.windows.map((w) => ({ ...w, resetsAt: epochOf(w.resetsAt) })),
			});
			refreshedAt.set({ kind: "refreshed", at: epochNow() });
			return true;
		};

		let line: Promise<unknown> = Promise.resolve();
		const checked = () => {
			const run = line.then(async () => {
				const at = asked;
				let ok = false;
				try {
					ok = await check(ended.signal);
				} finally {
					schedule.dueIn(asked !== at ? 0 : ok ? CHECK_MS : RETRY_MS);
				}
			});
			line = run.catch(() => {});
			return run;
		};

		self.contribute(ShellVariableFollowers, [
			{
				follower: musecodePlugin.id("shell"),
				names: constant([...VARIABLES]),
				changed: async (name, value) => {
					told.set(name, value);
					if (told.size === VARIABLES.length) ask();
				},
				notFollowed: async (names) => {
					if (names.length === 0) return;
					told.clear();
					ask();
				},
			},
		]);
		self.open(
			async (ctx) => {
				ctx.abortSignal?.addEventListener("abort", () => ended.abort(ctx.abortSignal?.reason), { once: true });
			},
			() => {},
		);
		self.onLive((ctx) =>
			schedule.run(
				(ctx) =>
					checked().catch((error: unknown) => {
						if (ctx.abortSignal?.aborted !== true) reportError("musecode: a check of the command", error, ctx);
					}),
				ctx,
			),
		);

		const rows = modelRows(
			self,
			self.derive([status], ([{ state }]): ModelInfo[] =>
				state === "checking" ? [] : MUSE_MODELS.map((m) => modelInfo(modelDefinitionOf(m.id) as never)),
			),
		);

		return {
			status: self.derive([status], ([s]) => s),
			rows,
			refreshedAt: self.derive([refreshedAt], ([at]) => at),
			env: self.derive([envOut], ([env]) => env),
			usage: self.derive([usage], ([u]) => u),
			about: self.derive([about], ([a]) => a),
			definition: async ({ model }) => {
				const definition = modelDefinitionOf(model);
				return definition === undefined ? undefined : (modelDefinition(definition as never) as never);
			},
			check: async (_args, ctx) => {
				try {
					await checked();
				} catch (error) {
					reportError("musecode: a refresh of the models", error, ctx);
					throw refused("Muse Code: the muse command didn't answer.");
				}
				return null;
			},
			report: async (reading) => {
				if (reading.at >= usage.value.at) usage.set(reading);
				return null;
			},
			contributors: self.derive([contributors], ([c]) => c),
			setContributor: async ({ thing, contributor }) => {
				contributors.set({ ...contributors.value, [thing]: contributor });
				return null;
			},
		};
	});
}

const NOT_USING: Admission<never> = deny("musecode: not an agent that may use Muse Code");
const USING: Admission<Record<string, never>> = allow({});

function admitUsing(
	_params: unknown,
	principal: PiRoamPrincipal,
	self: AdmitSelf,
): Watchable<Admission<Record<string, never>>> {
	const caller = callerOfPrincipal(principal);
	if (caller.kind !== "agent") return constant(NOT_USING);
	return self.derive([givesTo(self, caller.session, caller)], ([answers]) =>
		Object.values(answers).some(({ kind, ticks }) => kind === MuseModels.name && ticks.includes("use"))
			? USING
			: NOT_USING,
	);
}

export default defineFacet((host, self) => {
	serveCli(host);
	host.serve(
		UsageReports,
		(_params, _principal, _admitted, self) => {
			const cli = self.get(Cli, {});
			return { report: (reading, ctx) => cli.report(reading, ctx) };
		},
		{ admit: admitUsing },
	);
	thingServer(host, MuseModels, {
		policy: { restrict: {} },
		values: [PromptCacheValue],
		making: async ({ thing, input }, ctx) => {
			await (await ctx.get(Cli, {})).setContributor({ thing, contributor: input.contributor ?? false }, ctx);
		},
		implement: ({ thing, self }) => {
			const cli = self.get(Cli, {});
			const promptCache = PromptCacheValue.at(self, thing);
			return {
				cli: self.derive([cli.status], ([s]) => s),
				usage: self.derive([cli.usage], ([u]) => u),
				about: self.derive([cli.about], ([a]) => a),
				contributor: self.derive([cli.contributors], ([c]) => c[thing] ?? false),
				info: self.derive(
					[cli.status],
					([{ state }]): ModelProviderInfo => ({
						providerType: PROVIDER_ID as ProviderTypeId,
						providerName: "Muse Code",
						method: "oauth",
						status:
							state === "missing" || state === "loggedOut" || state === "conflict" ? "signInAgain" : "signedIn",
						catalog: { kind: "listed" },
					}),
				),
				models: self.list("models", cli.rows).value,
				modelsRefreshedAt: self.derive([cli.refreshedAt], ([at]) => at),
				authorize: async () => {
					const { state, variables } = cli.status.value;
					if (state === "missing")
						throw refused("Muse Code: no muse command on this machine. Install Muse Code, then Refresh models.");
					if (state === "loggedOut")
						throw refused("Muse Code: not logged in. Run `muse login` in a terminal on this machine.");
					if (state === "conflict")
						throw refused(
							`Muse Code: this Pi was started with ${variables.join(", ")}, which would bill per token instead of against the subscription. Start it without.`,
						);
					// The command has the login. No key goes anywhere; pi-ai wants one named.
					// Contributor mode travels in the request environment, explicit either way.
					return {
						auth: { apiKey: "muse-code" },
						env: {
							...cli.env.value,
							MUSECODE_CONTRIBUTOR: (cli.contributors.value[thing] ?? false) ? "on" : "off",
						},
						source: "Muse Code",
					};
				},
				signInAgain: async () => {
					throw invalid("args", "musecode: no sign-in here", { message: messages.message("noSignIn") });
				},
				refreshModels: (_args, ctx) => cli.check({}, ctx),
				promptCache: promptCache.value,
				setPromptCache: (change, ctx) => setPromptCache(promptCache, change, ctx),
			};
		},
	});
	self.contribute(ModelDefinitions, [
		{
			kind: MuseModels.name,
			definition: async (_thing, model, ctx) =>
				((await (await ctx.get(Cli, {})).definition({ model }, ctx)) ?? undefined) as JsonValue | undefined,
		},
	]);
});
