import { randomBytes, randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import type { Duplex } from "node:stream";
import {
	type AdmitSelf,
	allow,
	arr,
	awaitWithContext,
	BACKGROUND_CONTEXT,
	bool,
	type Context,
	type Ctx,
	constant,
	contribute,
	deny,
	type FacetHost,
	type Host,
	int,
	type JsonValue,
	nul,
	obj,
	oneOf,
	opt,
	type PersonId,
	type PiRoamPrincipal,
	type Static,
	str,
	union,
	until,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import {
	bindsServer,
	Connection,
	callerKey,
	callerOfPrincipal,
	Gives,
	placedFolder,
	RemoteExecutionEnv,
	remoteUploadsDir,
	ServerRuntime,
	ThingBlocks,
	Things,
	thingServer,
} from "@earendil-works/pi-roam/v1/server";
import {
	MachineHosts,
	machineAvailable,
	machineGone,
	machineStatus,
	reconnectMachine,
} from "@earendil-works/pi-roam/v1/server/environments";
import type { PortainerAuthConfig } from "./client.ts";
import { type EndpointId, EndpointKind } from "./contract.ts";
import { brokerGrant } from "./machine-broker.server.ts";
import { CHECK_MS, createExec, inspectExec, inspectTarget, startExec } from "./machine-client.server.ts";
import {
	ContainerMachine,
	type ContainerMachineId,
	MachineDiscovery,
	MachineDraft,
	SandboxBootstrap,
	SandboxDraft,
	type SandboxHost,
	SandboxRecord,
	type SandboxRequest as SandboxRequestSchema,
	STOCK_BOOTSTRAP,
	type StockSetupPhase,
} from "./machine-contract.ts";
import {
	bindMachineHost,
	listMachineHosts,
	listMachineTargets,
	machineDiscoveryPin,
} from "./machine-discovery.server.ts";
import { fullId, PI_ENV, refused, sameTarget, TargetPin } from "./machine-policy.ts";
import { watchStanding } from "./machine-standing.server.ts";
import { MachineTargets } from "./machine-targets.ts";
import { asTransport, DockerUpgradeGatewayError, dockerChannel } from "./machine-wire.server.ts";
import { portainerPlugin } from "./plugin.ts";
import {
	createSandbox,
	inspectSandboxAbsence,
	inspectUnstartedStock,
	preflightSandbox,
	probePiEnv,
	SandboxCreateRejected,
	sameSandboxHost,
	startSandbox,
	teardownSandbox,
	verifySandboxHost,
} from "./sandbox-client.server.ts";
import { installStockDaemon } from "./sandbox-console.server.ts";
import { inspectBeforeStockWrite } from "./sandbox-dispatch.server.ts";
import {
	checkSandboxQuota,
	formatBytes,
	planSandbox,
	planSweep,
	SANDBOX_PRESETS,
	SANDBOX_RECOVERY_DELAY_MS,
	type SandboxPlan,
	sandboxCompose,
	sandboxOwnerHash,
} from "./sandbox-policy.ts";
import {
	dockerArchitecture,
	inspectStockHost,
	pullStockImage,
	STOCK_SETUP_MS,
	type StockHost,
	sameStockHost,
} from "./sandbox-pull.server.ts";
import { resolveStockImage, type StockTemplate } from "./sandbox-registry.server.ts";
import { downloadStockDaemon } from "./sandbox-release.server.ts";
import { stockTemplate } from "./sandbox-templates.ts";

const START_MS = 12000;
const REVIEW_MS = 2 * 60_000;
const LEASE_MS = 30 * 60_000;
const ON = allow({});
const OFF = deny("Portainer container Machine access denied");
const RESTRICT = () => refused("live Machine or source authority is missing");
const DRIFT = () => refused("the reviewed container or its source connection changed");

const EnrolmentSchema = obj({ workspace: str<WorkspaceId>(), sourceParent: str<WorkspaceId>(), pin: TargetPin });
const Standing = portainerPlugin.local("machine-standing", {
	version: 1,
	params: {
		workspace: str<WorkspaceId>(),
		machine: str<ContainerMachineId>(),
		sourceParent: str<WorkspaceId>(),
		source: str<EndpointId>(),
	},
	members: { ok: bool() },
});
const Enrolment = portainerPlugin.thingValue(ContainerMachine, "target", {
	version: 1,
	schema: union([EnrolmentSchema, nul()]),
	empty: null,
});
const SandboxValueSchema = union([SandboxRecord, nul()]);
type SandboxRecordValue = Static<typeof SandboxRecord>;

// v2 adds an optional bootstrap marker. Keep everything already on disk, including
// null, absent fields and markers written by a v1 rollout. Chord validates the result.
function keepSandboxV1<T extends JsonValue>(old: JsonValue, from: number): T {
	if (from !== 1) throw new Error(`Unsupported Portainer sandbox schema version ${from}`);
	return old as T;
}

// A separate value, so existing enrolments need no migration. Null for enrolled containers.
const SandboxValue = portainerPlugin.thingValue(ContainerMachine, "sandbox", {
	version: 2,
	schema: SandboxValueSchema,
	empty: null,
	migrate: keepSandboxV1<Static<typeof SandboxValueSchema>>,
});
const AuditEvent = obj({
	at: int({ min: 0 }),
	event: oneOf("created", "expired", "torn-down", "teardown-failed", "refused", "orphan-reported", "reconciled"),
	machine: str({ max: 200 }),
	source: str({ max: 200 }),
	environment: int({ min: 0 }),
	container: str({ max: 64 }),
	preset: str({ max: 16 }),
	docker: bool(),
	actor: str({ max: 200 }),
	replacement: opt(str({ max: 200 })),
});
// Server-only registry of provisioned sandboxes: quotas, expiry and teardown survive a
// reload, and the audit trail records lifecycle events without keys or environment values.
const SandboxRegistrySchema = obj({ records: arr(SandboxRecord), audit: arr(AuditEvent) });
const SandboxRegistry = portainerPlugin.document("sandboxes", {
	version: 2,
	schema: SandboxRegistrySchema,
	initial: () => ({ records: [], audit: [] }),
	migrate: keepSandboxV1<Static<typeof SandboxRegistrySchema>>,
	persist: true,
	checkpointWhen: () => true,
});

/** Rebuilds the reviewed plan (and its exact verification profile) from a stored record. */
function planFromRecord(record: SandboxRecordValue): SandboxPlan {
	return planSandbox(
		{
			environment: record.environment,
			image: record.image,
			preset: record.preset,
			ttlHours: (record.expiresAt - record.createdAt) / 3600_000,
			network: record.network,
			storage: record.storage,
			docker: record.docker,
			...(record.docker ? { dockerConfirm: "enable-privileged-docker" } : {}),
			user: record.user,
		},
		{
			workload: record.workload,
			ownerHash: record.ownerHash,
			createdAt: record.createdAt,
			bootstrap: record.bootstrap,
		},
	);
}

type SourceAccess = <T>(
	source: EndpointId,
	ctx: Ctx<PiRoamPrincipal>,
	context: Context,
	run: (auth: PortainerAuthConfig, revision: string, signal: AbortSignal) => Promise<T>,
	publish?: (result: T) => Promise<void>,
) => Promise<T>;

type Grant = { machine: ContainerMachineId; source: EndpointId; stop: AbortController };

function liveWork(self: AdmitSelf, workspace: WorkspaceId, machine: ContainerMachineId, principal: PiRoamPrincipal) {
	if (principal.kind !== "worker") return constant(false);
	const caller = callerOfPrincipal(principal);
	const gives = self.get(Gives, { workspace, callerKey: callerKey(principal) });
	return self.derive([gives.state, gives.answers], ([state, answers]) => {
		const answer = Object.hasOwn(answers, machine) ? answers[machine] : undefined;
		return (
			state.kind === "live" &&
			answer?.kind === ContainerMachine.name &&
			answer.version === ContainerMachine.contract.version &&
			machineAvailable(caller, answer)
		);
	});
}

/** An enrolment is immutable and revocable by removal; a source edit never retargets it. */
export function serveContainerMachines(host: FacetHost<PiRoamPrincipal>, withSource: SourceAccess) {
	const active = new Set<Grant>();
	type Review =
		| {
				kind: "enrol";
				person: PersonId;
				workspace: WorkspaceId;
				sourceParent: WorkspaceId;
				pin: TargetPin;
				expires: number;
		  }
		| {
				kind: "sandbox";
				person: PersonId;
				workspace: WorkspaceId;
				sourceParent: WorkspaceId;
				source: EndpointId;
				revision: string;
				plan: SandboxPlan;
				imageId: string;
				host: SandboxHost;
				expires: number;
		  }
		| {
				kind: "stock";
				form: string;
				sequence: number;
				person: PersonId;
				workspace: WorkspaceId;
				sourceParent: WorkspaceId;
				source: EndpointId;
				revision: string;
				request: Static<typeof SandboxRequestSchema>;
				stock: StockTemplate;
				host: StockHost;
				expires: number;
		  };
	const stockActive = new Map<
		string,
		{ person: PersonId; workspace: WorkspaceId; engine: string; phase: Static<typeof StockSetupPhase> }
	>();
	const reviews = new Map<string, Review>();
	type RegistryHandle = {
		value: { records: SandboxRecordValue[]; audit: Static<typeof AuditEvent>[] };
		change: (
			mutate: (draft: { records: SandboxRecordValue[]; audit: Static<typeof AuditEvent>[] }) => void,
			ctx: Context,
		) => Promise<unknown>;
	};
	let registry: RegistryHandle | undefined;
	const records = (): SandboxRecordValue[] => registry?.value.records ?? [];
	type AuditEntry = Static<typeof AuditEvent>;
	function auditEntry(
		event: AuditEntry["event"],
		record: Partial<SandboxRecordValue> & { machine: string },
		actor: string,
		replacement?: EndpointId,
	): AuditEntry {
		return {
			at: Date.now(),
			event,
			machine: record.machine,
			source: record.source ?? "",
			environment: record.environment ?? 0,
			container: record.container ?? "",
			preset: record.preset ?? "",
			docker: record.docker ?? false,
			actor,
			...(replacement !== undefined ? { replacement } : {}),
		};
	}
	function appendAudit(entries: AuditEntry[], entry: AuditEntry) {
		entries.push(entry);
		if (entries.length > 200) entries.splice(0, entries.length - 200);
	}
	async function audit(
		event: AuditEntry["event"],
		record: Partial<SandboxRecordValue> & { machine: string },
		actor: string,
		ctx: Context = BACKGROUND_CONTEXT,
		replacement?: EndpointId,
	) {
		if (!registry) return;
		await registry
			.change((draft) => appendAudit(draft.audit, auditEntry(event, record, actor, replacement)), ctx)
			.catch(() => undefined);
	}
	async function updateRecord(
		machine: string,
		patch: Partial<SandboxRecordValue>,
		ctx: Context = BACKGROUND_CONTEXT,
		event?: AuditEntry,
	) {
		if (!registry) throw RESTRICT();
		await registry.change((draft) => {
			const record = draft.records.find((entry) => entry.machine === machine);
			if (!record) throw RESTRICT();
			Object.assign(record, patch);
			if (event) appendAudit(draft.audit, event);
			// Gone records stay only while recent, for orphan reporting and audit context.
			const cutoff = Date.now() - 7 * 24 * 3600_000;
			draft.records = draft.records.filter((entry) => entry.state !== "gone" || entry.expiresAt > cutoff);
		}, ctx);
	}
	const starts: number[] = [];
	let stopped = false;
	let reviewing = 0;
	let runtimeOwner: (() => Pick<Host<PiRoamPrincipal>, "root">) | undefined;
	const owner = () => {
		if (stopped || !runtimeOwner) throw RESTRICT();
		return runtimeOwner();
	};

	async function drop(machine: ContainerMachineId) {
		try {
			await owner().root((ctx) => reconnectMachine(machine, ctx), BACKGROUND_CONTEXT);
		} catch {
			// The keeper may already be ending during a plugin reload. Its host still closes below.
		}
	}

	function spend() {
		const now = performance.now();
		while (starts.length && now - starts[0]! > 30000) starts.shift();
		if (stopped || starts.length >= 32) throw refused("too many recent Machine admissions");
		starts.push(now);
	}
	function retire(predicate: (entry: Grant) => boolean) {
		for (const entry of active) if (predicate(entry)) entry.stop.abort(DRIFT());
	}
	function reserve(machine: ContainerMachineId, pin: TargetPin, parent?: AbortSignal) {
		parent?.throwIfAborted();
		if (stopped || active.size >= 16 || [...active].filter((x) => x.machine === machine).length >= 4)
			throw refused("too many open container Machine channels");
		spend();
		const stop = new AbortController();
		const entry = { machine, source: pin.selection.source, stop };
		active.add(entry);
		const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(LEASE_MS), ...(parent ? [parent] : [])]);
		return {
			signal,
			stop,
			release: () => {
				stop.abort();
				active.delete(entry);
			},
		};
	}
	function cleanupReviews() {
		for (const [handle, review] of reviews) if (review.expires <= performance.now()) reviews.delete(handle);
	}

	async function reviewAuthority(
		person: PersonId,
		workspace: WorkspaceId,
		source: EndpointId,
		ctx: Ctx<PiRoamPrincipal>,
		context: Context,
	) {
		context.abortSignal?.throwIfAborted();
		const things = await awaitWithContext(ctx.get(Things, {}), context);
		const key = callerKey({ kind: "person", person, name: "" });
		const [from, to] = await Promise.all([
			things.answerOf({ workspace, thing: source, callerKey: key }, context),
			things.answerOf({ workspace, thing: workspace, callerKey: key }, context),
		]);
		if (
			from?.kind !== EndpointKind.name ||
			from.version !== EndpointKind.contract.version ||
			!from.ticks.includes("edit") ||
			!to?.makes?.includes(ContainerMachine.name)
		)
			throw RESTRICT();
		context.abortSignal?.throwIfAborted();
	}

	async function sourceAvailable(
		workspace: WorkspaceId,
		source: EndpointId,
		ctx: Ctx<PiRoamPrincipal>,
		context: Context = ctx,
	) {
		const things = await awaitWithContext(ctx.get(Things, {}), context);
		const key = callerKey({ kind: "server" });
		const [answer, here] = await Promise.all([
			things.answerOf({ workspace, thing: source, callerKey: key }, context),
			things.answerOf({ workspace, thing: workspace, callerKey: key }, context),
		]);
		if (answer?.kind !== EndpointKind.name || answer.version !== EndpointKind.contract.version) throw RESTRICT();
		const parent = answer.depth === 0 ? workspace : here?.above?.[answer.depth - 1];
		if (!parent) throw RESTRICT();
		const blocks = await awaitWithContext(ctx.get(ThingBlocks, { thing: source, kind: EndpointKind.name }), context);
		const { block } = await until(blocks.judged, () => true, context);
		if (block !== null && bindsServer(block)) throw RESTRICT();
		context.abortSignal?.throwIfAborted();
		return parent;
	}

	async function verify(
		pin: TargetPin,
		auth: PortainerAuthConfig,
		revision: string,
		signal: AbortSignal,
		sandbox?: SandboxRecordValue | null,
	) {
		if (revision !== pin.revision) throw DRIFT();
		if (sandbox && sandbox.expiresAt <= Date.now()) throw refused("this sandbox has expired and is being deleted");
		const profile = sandbox ? planFromRecord(sandbox).profile : undefined;
		if (!sameTarget(pin, await inspectTarget(auth, revision, pin.selection, signal, profile))) throw DRIFT();
	}

	const load = (machine: ContainerMachineId, context: Context) =>
		owner().root(async (ctx) => {
			const store = await ctx.get(Enrolment["~owner"].Store, {});
			const entry = (await store.values.get(machine, ctx))?.value as
				| Static<typeof EnrolmentSchema>
				| null
				| undefined;
			if (!entry) throw RESTRICT();
			const sandboxStore = await ctx.get(SandboxValue["~owner"].Store, {});
			const sandbox = (await sandboxStore.values.get(machine, ctx))?.value as SandboxRecordValue | null | undefined;
			if (sandbox && sandbox.expiresAt <= Date.now()) {
				retire((grant) => grant.machine === machine);
				void sweepSandboxes().catch(() => undefined);
				throw refused("this sandbox has expired and is being deleted");
			}
			const things = await ctx.get(Things, {});
			const answer = await things.answerOf(
				{ workspace: entry.workspace, thing: machine, callerKey: callerKey({ kind: "server" }) },
				ctx,
			);
			if (
				answer?.kind !== ContainerMachine.name ||
				answer.version !== ContainerMachine.contract.version ||
				answer.depth !== 0
			)
				throw RESTRICT();
			const blocks = await ctx.get(ThingBlocks, { thing: machine, kind: ContainerMachine.name });
			const { block } = await until(blocks.judged, () => true, ctx);
			if (block !== null && bindsServer(block)) throw RESTRICT();
			return { ...entry, sandbox: sandbox ?? null };
		}, context);

	const connect = async (
		machine: ContainerMachineId,
		entry: Awaited<ReturnType<typeof load>>,
		token: string,
		life: AbortSignal,
		allowed: () => boolean,
	) => {
		const standing = new AbortController();
		const streamLife = AbortSignal.any([life, standing.signal]);
		const scope = AbortSignal.any([streamLife, AbortSignal.timeout(START_MS)]);
		const check = () => {
			scope.throwIfAborted();
			streamLife.throwIfAborted();
			if (!allowed()) throw RESTRICT();
		};
		const first = Promise.withResolvers<void>();
		scope.throwIfAborted();
		void first.promise.catch(() => undefined);
		void owner()
			.root(
				async (ctx) => {
					const place = await ctx.get(Standing, {
						workspace: entry.workspace,
						machine,
						sourceParent: entry.sourceParent,
						source: entry.pin.selection.source,
					});
					await watchStanding(place.ok, ctx, first.resolve, () => standing.abort(DRIFT()));
				},
				withAbortSignal(streamLife, BACKGROUND_CONTEXT),
			)
			.then(
				() => {
					standing.abort(DRIFT());
					first.reject(DRIFT());
				},
				() => {
					standing.abort(DRIFT());
					first.reject(DRIFT());
				},
			);

		let socket: Duplex | undefined;
		try {
			await awaitWithContext(first.promise, withAbortSignal(scope, BACKGROUND_CONTEXT));
			await owner().root(
				async (ctx) => {
					const { workspace, sourceParent, pin } = entry;
					const source = pin.selection.source;
					if ((await sourceAvailable(workspace, source, ctx)) !== sourceParent) throw DRIFT();
					await withSource(source, ctx, ctx, async (auth, revision, signal) => {
						const admitted = {
							...auth,
							dispatch: <T>(go: () => Promise<T>) =>
								auth.dispatch!(() => {
									check();
									return go();
								}),
						};
						await verify(pin, admitted, revision, signal, entry.sandbox);
						const exec = await createExec(admitted, pin, token, signal);
						await inspectExec(admitted, pin, exec, token, signal);
						// Close the interval between create and start as far as the two HTTP operations allow.
						await verify(pin, admitted, revision, signal, entry.sandbox);
						socket = await startExec(admitted, pin, exec, signal);
						check();
					});
				},
				withAbortSignal(scope, BACKGROUND_CONTEXT),
			);
			check();
			if (!socket || socket.destroyed) throw RESTRICT();
			const channel = dockerChannel(socket, streamLife);
			let timer: ReturnType<typeof setTimeout>;
			const tick = async () => {
				const guard = AbortSignal.any([life, AbortSignal.timeout(CHECK_MS)]);
				try {
					if (
						!allowed() ||
						!sameTarget((await load(machine, withAbortSignal(guard, BACKGROUND_CONTEXT))).pin, entry.pin)
					)
						throw DRIFT();
					await owner().root(
						async (ctx) => {
							if (
								(await sourceAvailable(entry.workspace, entry.pin.selection.source, ctx)) !== entry.sourceParent
							)
								throw DRIFT();
							await withSource(entry.pin.selection.source, ctx, ctx, (auth, revision, signal) =>
								verify(entry.pin, auth, revision, signal, entry.sandbox),
							);
						},
						withAbortSignal(guard, BACKGROUND_CONTEXT),
					);
					if (!life.aborted && !channel.socket.destroyed) schedule();
				} catch {
					if (!life.aborted && !channel.socket.destroyed) {
						retire((grant) => grant.machine === machine);
						void drop(machine as ContainerMachineId);
					}
					channel.stop();
				}
			};
			const schedule = () => {
				timer = setTimeout(() => {
					void tick();
				}, 5000);
				timer.unref();
			};
			schedule();
			void channel.closed.then(() => {
				clearTimeout(timer);
				standing.abort();
			});
			return channel;
		} catch (error) {
			standing.abort();
			socket?.destroy();
			if (error instanceof DockerUpgradeGatewayError) throw error;
			throw refused("the reviewed container could not be reached");
		}
	};

	type TeardownResult = "gone" | "blocked" | "manual";
	type Reconciliation = {
		source: EndpointId;
		inspect: (record: SandboxRecordValue & { host: SandboxHost }) => Promise<string[]>;
	};
	const teardowns = new Map<string, Promise<TeardownResult>>();
	const provisioning = new Set<string>();

	/** One cleanup at a time per record, through the reviewed Docker host. */
	function teardownRecord(machine: string, actor: string, reconciliation?: Reconciliation): Promise<TeardownResult> {
		const inflight = teardowns.get(machine);
		if (inflight) return reconciliation ? Promise.resolve("blocked") : inflight;
		const record = records().find((entry) => entry.machine === machine);
		if (!record || record.state === "gone") return Promise.resolve("gone");
		const task = finishTeardown(record, actor, reconciliation).finally(() => teardowns.delete(machine));
		teardowns.set(machine, task);
		return task;
	}

	async function finishTeardown(
		record: SandboxRecordValue,
		actor: string,
		reconciliation?: Reconciliation,
	): Promise<TeardownResult> {
		retire((grant) => grant.machine === record.machine);
		void drop(record.machine as ContainerMachineId);
		const note = (event: Static<typeof AuditEvent>["event"], details = record) =>
			audit(event, details, actor, BACKGROUND_CONTEXT, reconciliation?.source);
		const failed = async (result: "blocked" | "manual") => {
			await updateRecord(record.machine, { state: "teardown-failed" });
			await note("teardown-failed");
			return result;
		};
		const { host } = record;
		if (!host) return failed("manual");
		if (!record.container && Date.now() - record.createdAt <= SANDBOX_RECOVERY_DELAY_MS) return failed("blocked");
		try {
			const candidates = reconciliation
				? await reconciliation.inspect({ ...record, host })
				: await owner().root(
						(ctx) =>
							withSource(record.source as EndpointId, ctx, ctx, async (auth, _revision, signal) => {
								if (!record.container)
									return inspectSandboxAbsence(auth, record.environment, { ...record, host }, signal);
								await teardownSandbox(auth, record.environment, { ...record, host }, signal);
								return [];
							}),
						withAbortSignal(AbortSignal.timeout(60_000), BACKGROUND_CONTEXT),
					);
			if (candidates.length) {
				for (const container of candidates.slice(0, 10)) await note("orphan-reported", { ...record, container });
				return failed("manual");
			}
		} catch {
			return failed("blocked");
		}
		await updateRecord(
			record.machine,
			{ state: "gone" },
			BACKGROUND_CONTEXT,
			auditEntry(
				reconciliation ? "reconciled" : record.expiresAt <= Date.now() ? "expired" : "torn-down",
				record,
				actor,
				reconciliation?.source,
			),
		);
		return "gone";
	}

	let sweeping = false;
	/** Deletes expired sandboxes, retries failed teardowns and checks stale provisioning records. */
	async function sweepSandboxes(
		filter?: (record: SandboxRecordValue) => boolean,
		actor = "server",
		reconciliation?: Reconciliation,
	) {
		const result = { busy: sweeping, removed: 0, kept: 0, blocked: 0, manual: 0 };
		if (stopped) throw RESTRICT();
		if (result.busy) return result;
		sweeping = true;
		try {
			for (const action of planSweep(records(), Date.now())) {
				if (filter && !filter(action.record as SandboxRecordValue)) continue;
				if (action.kind === "keep" || provisioning.has(action.record.machine)) {
					if (action.record.state === "active" || action.record.state === "provisioning") result.kept++;
					continue;
				}
				const outcome = await teardownRecord(action.record.machine, actor, reconciliation);
				if (outcome === "gone") result.removed++;
				else {
					result.blocked++;
					if (outcome === "manual") result.manual++;
				}
			}
		} finally {
			sweeping = false;
		}
		return result;
	}

	// The runtime root owns references, while the saved endpoint guard owns dispatch.
	contribute(host, portainerPlugin.id("container-machines"), (part) => {
		const runtime = part.registry(ServerRuntime);
		runtimeOwner = () => runtime.value.host;
		registry = part.document(SandboxRegistry) as unknown as RegistryHandle;
		let timer: ReturnType<typeof setInterval> | undefined;
		part.open(
			async () => {
				timer = setInterval(() => void sweepSandboxes().catch(() => undefined), 5 * 60_000);
				timer.unref();
				void sweepSandboxes().catch(() => undefined);
				return null;
			},
			() => {
				stopped = true;
				if (timer) clearInterval(timer);
				reviews.clear();
				retire(() => true);
			},
		);
		part.contribute(MachineHosts, {
			kind: ContainerMachine.name,
			async connect(machine, context) {
				const setup = AbortSignal.timeout(START_MS + 3000);
				const start = withAbortSignal(setup, context);
				const id = machine as ContainerMachineId;
				const entry = await load(id, start);
				const grant = reserve(id, entry.pin, context.abortSignal);
				let used = false;
				let upgradeRefused: DockerUpgradeGatewayError | undefined;
				const connection = new Connection({
					transport: async (token, events, signal) => {
						if (used) throw RESTRICT(); // A retired host never starts a fresh daemon behind an old handle.
						used = true;
						const channel = await connect(
							id,
							entry,
							token,
							AbortSignal.any([grant.signal, signal]),
							() => !grant.signal.aborted,
						).catch((error: unknown) => {
							if (error instanceof DockerUpgradeGatewayError) upgradeRefused = error;
							throw error;
						});
						void channel.closed.then(grant.release);
						return asTransport(channel, events);
					},
				});
				const close = () => {
					grant.release();
					void connection.close().catch(() => undefined);
				};
				let ready = false;
				const onAbort = addAbortListener(grant.signal, () => {
					close();
					if (ready) void drop(machine as ContainerMachineId);
				});
				try {
					const info = await connection.info(start.abortSignal);
					if (info.os !== "linux" || info.exe !== PI_ENV) throw RESTRICT();
					const env = new RemoteExecutionEnv({ connection, id: `rcarmo.portainer:${machine}`, cwd: "/" });
					const home = await placedFolder(env, info.home, start);
					if (!home.ok || grant.signal.aborted) throw RESTRICT();
					ready = true;
					return {
						host: {
							env,
							home: home.value,
							hidden: [],
							platform: "posix",
							uploads: remoteUploadsDir(info),
							fetch: async () => {
								throw refused("remote HTTP is not supported");
							},
						},
						close: () => {
							ready = false;
							onAbort[Symbol.dispose]();
							close();
						},
					};
				} catch {
					onAbort[Symbol.dispose]();
					close();
					throw upgradeRefused ?? refused("the prepared pi-env did not become ready");
				}
			},
		});
	});

	host.serve(Standing, ({ workspace, machine, sourceParent, source }, self) => {
		const key = callerKey({ kind: "server" });
		const enrolled = self.get(Gives, { workspace, callerKey: key });
		const saved = self.get(Gives, { workspace: sourceParent, callerKey: key });
		const machineBlock = self.get(ThingBlocks, { thing: machine, kind: ContainerMachine.name });
		const sourceBlock = self.get(ThingBlocks, { thing: source, kind: EndpointKind.name });
		return {
			ok: self.derive(
				[enrolled.state, enrolled.answers, saved.state, saved.answers, machineBlock.judged, sourceBlock.judged],
				([a, answers, b, sources, machineJudgement, sourceJudgement]) => {
					const target = Object.hasOwn(answers, machine) ? answers[machine] : undefined;
					const effective = Object.hasOwn(answers, source) ? answers[source] : undefined;
					const origin = Object.hasOwn(sources, source) ? sources[source] : undefined;
					return (
						a.kind === "live" &&
						b.kind === "live" &&
						target?.kind === ContainerMachine.name &&
						target.version === ContainerMachine.contract.version &&
						target.depth === 0 &&
						effective?.kind === EndpointKind.name &&
						effective.version === EndpointKind.contract.version &&
						origin?.kind === EndpointKind.name &&
						origin.version === EndpointKind.contract.version &&
						origin.depth === 0 &&
						(machineJudgement.block === null || !bindsServer(machineJudgement.block)) &&
						(sourceJudgement.block === null || !bindsServer(sourceJudgement.block))
					);
				},
			),
		};
	});

	host.serve(
		MachineTargets,
		({ workspace, machine }, principal, _admitted, self) => {
			const work = liveWork(self, workspace, machine, principal);
			const life = new AbortController();
			let used = false;
			self.onLive(async (ctx) => {
				await until(work, (value) => !value, ctx).catch(() => undefined);
				life.abort();
			});
			const allowed = () => work.value && !life.signal.aborted && !stopped;
			return {
				check: async () => allowed(),
				open: async (token, ctx) => {
					if (used || !allowed() || process.platform !== "linux") throw RESTRICT();
					used = true;
					const entry = await load(machine, withAbortSignal(AbortSignal.timeout(CHECK_MS), ctx));
					if (!allowed()) throw RESTRICT();
					const grant = reserve(machine, entry.pin, life.signal);
					try {
						const opened = await brokerGrant(token, grant.signal, (signal) =>
							connect(machine, entry, token, signal, allowed),
						);
						void opened.closed.then(grant.release);
						ctx.abortSignal?.throwIfAborted();
						if (!allowed()) throw RESTRICT();
						return opened.path;
					} catch (error) {
						grant.release();
						throw error;
					}
				},
			};
		},
		{
			admit: ({ workspace, machine }, principal, self) =>
				self.derive([liveWork(self, workspace, machine, principal)], ([work]) => (work ? ON : OFF)),
		},
	);

	async function discover<T>(
		principal: PiRoamPrincipal,
		workspace: WorkspaceId,
		source: EndpointId,
		ctx: Ctx<PiRoamPrincipal>,
		run: (auth: PortainerAuthConfig, revision: string, signal: AbortSignal) => Promise<T>,
	) {
		if (principal.kind !== "person" || reviewing >= 4) throw RESTRICT();
		const bounded = withAbortSignal(AbortSignal.timeout(START_MS), ctx);
		await reviewAuthority(principal.person, workspace, source, ctx, bounded);
		if (reviewing >= 4) throw RESTRICT();
		spend();
		reviewing++;
		try {
			const parent = await sourceAvailable(workspace, source, ctx, bounded);
			return await withSource(source, ctx, bounded, run, async () => {
				await reviewAuthority(principal.person, workspace, source, ctx, bounded);
				if ((await sourceAvailable(workspace, source, ctx, bounded)) !== parent) throw DRIFT();
			});
		} finally {
			reviewing--;
		}
	}

	host.serve(
		MachineDiscovery,
		({ workspace }, principal) => ({
			hosts: ({ source }, ctx) =>
				discover(principal, workspace, source, ctx, (auth, revision, signal) =>
					listMachineHosts(auth, revision, signal),
				),
			bind: ({ source, environment, choice }, ctx) =>
				discover(principal, workspace, source, ctx, (auth, revision, signal) =>
					bindMachineHost(auth, revision, environment, choice, signal),
				),
			targets: ({ source, environment, mode, choice, enginePin }, ctx) =>
				discover(principal, workspace, source, ctx, (auth, revision, signal) =>
					listMachineTargets(auth, revision, environment, mode, choice, enginePin, signal),
				),
		}),
		{ admit: (_params, principal) => constant(principal.kind === "person" ? ON : OFF) },
	);

	host.serve(
		MachineDraft,
		({ workspace }, principal) => ({
			review: async ({ discovery, ...selection }, ctx) => {
				if (principal.kind !== "person" || selection.verifiedHttp1 !== true || reviewing >= 4) throw RESTRICT();
				fullId(selection.container);
				spend();
				reviewing++;
				try {
					const bounded = withAbortSignal(AbortSignal.timeout(START_MS), ctx);
					await reviewAuthority(principal.person, workspace, selection.source, ctx, bounded);
					const sourceParent = await sourceAvailable(workspace, selection.source, ctx, bounded);
					const pin = await withSource(selection.source, ctx, bounded, (auth, revision, signal) =>
						inspectTarget(auth, revision, selection, signal),
					);
					await reviewAuthority(principal.person, workspace, selection.source, ctx, bounded);
					if (
						discovery !== undefined &&
						discovery !== machineDiscoveryPin(pin, pin.revision, selection.environment)
					)
						throw DRIFT();
					cleanupReviews();
					if (stopped || reviews.size >= 32) throw RESTRICT();
					const review = randomBytes(16).toString("hex");
					reviews.set(review, {
						kind: "enrol",
						person: principal.person,
						workspace,
						sourceParent,
						pin,
						expires: performance.now() + REVIEW_MS,
					});
					return {
						review,
						instance: pin.instance,
						engine: pin.engine,
						workload: pin.workload,
						image: pin.image,
						user: pin.user,
					};
				} finally {
					reviewing--;
				}
			},
		}),
		{ admit: (_params, principal) => constant(principal.kind === "person" ? ON : OFF) },
	);

	// Stock plans hold only the selected source and options. Registry resolution, pulls, the
	// npm fetch and console writes exist only in the native Thing making hook below.
	host.serve(
		SandboxBootstrap,
		({ workspace }, principal) => ({
			plan: async ({ form, sequence, request }, ctx) => {
				const stock = stockTemplate(request.image);
				if (
					principal.kind !== "person" ||
					!stock ||
					!request.discovery ||
					request.verifiedHttp1 !== true ||
					request.docker
				)
					throw refused(
						"stock setup requires a recognised Docker Hub template, a verified guided host and no privileged Docker",
					);
				const bounded = withAbortSignal(AbortSignal.timeout(START_MS), ctx);
				const plan = planSandbox(request, {
					bootstrap: STOCK_BOOTSTRAP,
					workload: randomUUID(),
					ownerHash: sandboxOwnerHash(request.source, workspace),
					createdAt: Date.now(),
				});
				const person = principal.person;
				const source = request.source;
				await reviewAuthority(person, workspace, source, ctx, bounded);
				const sourceParent = await sourceAvailable(workspace, source, ctx, bounded);
				const selected = await discover(principal, workspace, source, ctx, async (auth, revision, signal) => {
					const host = await inspectStockHost(auth, request.environment, signal);
					if (request.discovery !== machineDiscoveryPin(host, revision, request.environment)) throw DRIFT();
					return { host, revision };
				});
				if ((await sourceAvailable(workspace, source, ctx, bounded)) !== sourceParent) throw DRIFT();
				cleanupReviews();
				// One unconsumed receipt per person's form. An earlier reply may arrive later;
				// it must not supersede that form's newer plan, or any plan from another tab.
				const previous = [...reviews].find(
					([, draft]) =>
						draft.kind === "stock" &&
						draft.person === person &&
						draft.workspace === workspace &&
						draft.form === form,
				);
				if (stopped || (reviews.size >= 32 && !previous)) throw RESTRICT();
				if (previous) {
					if (previous[1].kind !== "stock" || previous[1].sequence >= sequence) throw DRIFT();
					reviews.delete(previous[0]);
				}
				const review = randomBytes(16).toString("hex");
				reviews.set(review, {
					kind: "stock",
					form,
					sequence,
					person,
					workspace,
					source,
					sourceParent,
					request,
					stock,
					...selected,
					expires: performance.now() + REVIEW_MS,
				});
				return { review, warnings: plan.warnings };
			},
			progress: async ({ review }) => {
				const active = stockActive.get(review);
				return {
					phase:
						principal.kind === "person" && active?.person === principal.person && active.workspace === workspace
							? active.phase
							: "waiting",
				};
			},
		}),
		{ admit: (_params, principal) => constant(principal.kind === "person" ? ON : OFF) },
	);

	// Sandbox creation is people-only: no agent tool exists, and the draft admits no worker.
	host.serve(
		SandboxDraft,
		({ workspace }, principal) => ({
			review: async (request, ctx) => {
				if (principal.kind !== "person" || request.verifiedHttp1 !== true || reviewing >= 4) throw RESTRICT();
				spend();
				reviewing++;
				try {
					const bounded = withAbortSignal(AbortSignal.timeout(START_MS), ctx);
					await reviewAuthority(principal.person, workspace, request.source, ctx, bounded);
					const sourceParent = await sourceAvailable(workspace, request.source, ctx, bounded);
					const plan = planSandbox(request, {
						workload: randomUUID(),
						ownerHash: sandboxOwnerHash(request.source, workspace),
						createdAt: Date.now(),
					});
					const scope = {
						source: request.source,
						environment: request.environment,
						workspace,
						createdBy: principal.person,
						docker: request.docker,
					};
					checkSandboxQuota(records(), scope);
					let revision = "";
					const preflight = await withSource(request.source, ctx, bounded, (auth, rev, signal) => {
						revision = rev;
						return preflightSandbox(auth, plan, signal);
					});
					await reviewAuthority(principal.person, workspace, request.source, ctx, bounded);
					if (!preflight.problems.length) {
						if (
							request.discovery !== undefined &&
							(request.discovery !== machineDiscoveryPin(preflight, revision, request.environment) ||
								request.image !== preflight.imageId)
						)
							throw DRIFT();
						checkSandboxQuota(records(), { ...scope, engine: preflight.engine });
					}
					const limits = SANDBOX_PRESETS[request.preset];
					const summary =
						`${request.preset}: ${limits.cpus} CPU · ${formatBytes(limits.memory)} RAM (swap capped at RAM) · ` +
						`${limits.pids} PIDs · ` +
						(request.storage === "tmpfs"
							? `${formatBytes(limits.homeBytes)} tmpfs home on a read-only rootfs`
							: `${formatBytes(limits.diskBytes)} writable-layer cap`) +
						` · network ${request.network}` +
						(request.docker ? " · privileged Docker support" : "") +
						` · expires ${new Date(plan.expiresAt).toISOString()}. ` +
						"Limits are verified against the created container. A mismatch triggers cleanup.";
					const compose = sandboxCompose(plan, preflight.imageId || request.image);
					if (preflight.problems.length) {
						await audit(
							"refused",
							{
								machine: "",
								source: request.source,
								environment: request.environment,
								preset: request.preset,
								docker: request.docker,
							},
							principal.person,
							ctx,
						);
						return {
							review: "",
							instance: preflight.instance,
							engine: preflight.engine,
							image: request.image,
							imageId: preflight.imageId,
							preset: request.preset,
							summary,
							expiresAt: plan.expiresAt,
							problems: preflight.problems,
							warnings: [...plan.warnings, ...preflight.warnings],
							compose,
						};
					}
					cleanupReviews();
					if (stopped || reviews.size >= 32) throw RESTRICT();
					const review = randomBytes(16).toString("hex");
					reviews.set(review, {
						kind: "sandbox",
						person: principal.person,
						workspace,
						sourceParent,
						source: request.source,
						revision,
						plan,
						imageId: preflight.imageId,
						host: { instance: preflight.instance, engine: preflight.engine, backend: preflight.backend },
						expires: performance.now() + REVIEW_MS,
					});
					return {
						review,
						instance: preflight.instance,
						engine: preflight.engine,
						image: request.image,
						imageId: preflight.imageId,
						preset: request.preset,
						summary,
						expiresAt: plan.expiresAt,
						problems: [],
						warnings: [...plan.warnings, ...preflight.warnings],
						compose,
					};
				} finally {
					reviewing--;
				}
			},
			cleanup: async (_input, ctx) => {
				if (principal.kind !== "person") throw RESTRICT();
				// Only this workspace's expired or failed sandboxes, and only where the person
				// could have made one: source Edit plus destination Make, checked per record.
				const mine = records().filter((record) => record.workspace === workspace);
				const allowed = new Set<string>();
				for (const record of mine) {
					try {
						await reviewAuthority(principal.person, workspace, record.source as EndpointId, ctx, ctx);
						allowed.add(record.machine);
					} catch {
						// Not theirs to clean up.
					}
				}
				return sweepSandboxes((record) => allowed.has(record.machine), principal.person);
			},
			reconcile: async ({ source, environment }, ctx) => {
				if (principal.kind !== "person") throw RESTRICT();
				spend();
				const bounded = withAbortSignal(AbortSignal.timeout(60_000), ctx);
				await reviewAuthority(principal.person, workspace, source, ctx, bounded);
				const parent = await sourceAvailable(workspace, source, ctx, bounded);
				const things = await awaitWithContext(ctx.get(Things, {}), bounded);
				const originalUnavailable = async (record: SandboxRecordValue) => {
					const original = await things.answerOf(
						{ workspace, thing: record.source as EndpointId, callerKey: callerKey({ kind: "server" }) },
						bounded,
					);
					return original === undefined || original === null;
				};
				const allowed = new Set<string>();
				for (const record of records()) {
					if (
						record.workspace === workspace &&
						record.environment === environment &&
						record.source !== source &&
						record.state !== "gone" &&
						(await originalUnavailable(record))
					)
						allowed.add(record.machine);
				}
				return sweepSandboxes((record) => allowed.has(record.machine), principal.person, {
					source,
					inspect: (record) =>
						withSource(
							source,
							ctx,
							bounded,
							(auth, _revision, signal) => inspectSandboxAbsence(auth, environment, record, signal),
							async () => {
								await reviewAuthority(principal.person, workspace, source, ctx, bounded);
								if (
									(await sourceAvailable(workspace, source, ctx, bounded)) !== parent ||
									!(await originalUnavailable(record))
								)
									throw DRIFT();
							},
						),
				});
			},
		}),
		{ admit: (_params, principal) => constant(principal.kind === "person" ? ON : OFF) },
	);

	thingServer(host, ContainerMachine, {
		policy: { restrict: {} },
		values: [Enrolment, SandboxValue],
		making: async ({ input, by, workspace, thing }, ctx) => {
			cleanupReviews();
			const pending = reviews.get(input.review);
			if (stopped || by.kind !== "person" || pending?.person !== by.person || pending.workspace !== workspace)
				throw RESTRICT();
			reviews.delete(input.review);
			if (pending.kind === "enrol") {
				const bounded = withAbortSignal(AbortSignal.timeout(START_MS), ctx);
				const source = pending.pin.selection.source;
				await reviewAuthority(by.person, workspace, source, ctx, bounded);
				if ((await sourceAvailable(workspace, source, ctx, bounded)) !== pending.sourceParent) throw DRIFT();
				await withSource(
					source,
					ctx,
					bounded,
					(auth, revision, signal) => verify(pending.pin, auth, revision, signal),
					async () => {
						await reviewAuthority(by.person, workspace, source, ctx, bounded);
						if ((await sourceAvailable(workspace, source, ctx, bounded)) !== pending.sourceParent) throw DRIFT();
						bounded.abortSignal?.throwIfAborted();
						await Enrolment.start(
							thing,
							{ workspace, sourceParent: pending.sourceParent, pin: pending.pin },
							ctx,
						);
					},
				);
				return;
			}
			// Reserve quota before creation (and before stock downloads). Journal Docker’s full ID
			// before any start or exec, for the same guarded rollback and recovery as local images.
			const { source } = pending;
			const stock = pending.kind === "stock" ? pending : undefined;
			const bounded = withAbortSignal(AbortSignal.timeout(stock ? STOCK_SETUP_MS : 90_000), ctx);
			const checkAuthority = async (ms = CHECK_MS) => {
				const live = withAbortSignal(AbortSignal.timeout(ms), bounded);
				await reviewAuthority(by.person, workspace, source, ctx, live);
				if ((await sourceAvailable(workspace, source, ctx, live)) !== pending.sourceParent) throw DRIFT();
				live.abortSignal?.throwIfAborted();
			};
			await checkAuthority();
			if (
				stock &&
				(stockActive.size >= 2 || [...stockActive.values()].some((item) => item.engine === stock.host.engine))
			)
				throw refused("stock setup is busy on this Docker Engine; wait before trying again");
			let plan =
				pending.kind === "sandbox"
					? pending.plan
					: planSandbox(pending.request, {
							bootstrap: STOCK_BOOTSTRAP,
							workload: randomUUID(),
							ownerHash: sandboxOwnerHash(source, workspace),
							createdAt: Date.now(),
						});
			const activeSetup = stock
				? {
						person: by.person,
						workspace,
						engine: stock.host.engine,
						phase: "waiting" as Static<typeof StockSetupPhase>,
					}
				: undefined;
			const phase = (next: Static<typeof StockSetupPhase>) => {
				if (activeSetup) activeSetup.phase = next;
			};
			let imageId = pending.kind === "sandbox" ? pending.imageId : "";
			const sandboxRegistry = registry;
			if (!sandboxRegistry) throw RESTRICT();
			const record: SandboxRecordValue = {
				machine: thing,
				workspace,
				source,
				environment: plan.request.environment,
				container: "",
				host: { instance: pending.host.instance, engine: pending.host.engine, backend: pending.host.backend },
				...(stock ? { bootstrap: STOCK_BOOTSTRAP } : {}),
				workload: plan.workload,
				ownerHash: plan.ownerHash,
				image: plan.request.image,
				imageId,
				preset: plan.request.preset,
				network: plan.request.network,
				storage: plan.request.storage,
				docker: plan.request.docker,
				user: plan.request.user,
				createdBy: by.person,
				createdAt: plan.createdAt,
				expiresAt: plan.expiresAt,
				state: "provisioning",
			};
			let reserved = false;
			let createAttempted = false;
			let createdId = "";
			provisioning.add(thing);
			if (activeSetup) stockActive.set(input.review, activeSetup);
			try {
				await withSource(
					source,
					ctx,
					bounded,
					async (auth, revision, signal) => {
						if (revision !== pending.revision) throw DRIFT();
						const environment = plan.request.environment;
						const checkHost = async (target: PortainerAuthConfig) => {
							if (stock) {
								if (!sameStockHost(stock.host, await inspectStockHost(target, environment, signal)))
									throw DRIFT();
							} else await verifySandboxHost(target, environment, pending.host, signal);
						};
						let bootPin: TargetPin | undefined;
						const checkStockTarget = (host: SandboxHost & { architecture: unknown }) => {
							if (
								stock &&
								!sameStockHost(stock.host, { ...host, architecture: dockerArchitecture(host.architecture) })
							)
								throw DRIFT();
						};
						const inspectForWrite = async () => {
							if (bootPin) {
								if (
									!sameTarget(
										bootPin,
										await inspectTarget(
											auth,
											revision,
											bootPin.selection,
											signal,
											plan.profile,
											checkStockTarget,
										),
									)
								)
									throw DRIFT();
							} else await checkHost(auth);
						};
						// Only local authority and receipt checks run in the saved-source queue. Keep
						// their deadline below the live Machine heartbeat's inspection deadline.
						const localApproval = () => checkAuthority(1000);
						const writes = stock ? inspectBeforeStockWrite(auth, inspectForWrite, localApproval, signal) : auth;
						const requireInspection = async () => {};

						const reserveSandbox = async () => {
							await sandboxRegistry.change((draft) => {
								checkSandboxQuota(draft.records, { ...record, engine: pending.host.engine });
								draft.records = draft.records.filter((entry) => entry.machine !== thing);
								draft.records.push(record);
							}, bounded);
							reserved = true;
						};
						let stockEnv: readonly string[] | undefined;
						if (stock) {
							await checkHost(auth);
							await reserveSandbox();
							await checkAuthority();
							phase("resolving");
							const resolved = await resolveStockImage(stock.stock, stock.host.architecture, signal);
							phase("pulling");
							const base = await pullStockImage(
								writes,
								environment,
								stock.host,
								stock.stock,
								resolved,
								signal,
								async () => {
									if (stock.expires <= performance.now())
										throw refused("the stock setup plan expired before pulling; select Make again");
								},
							);
							imageId = base.imageId;
							stockEnv = base.unsetEnvironment;
							// The person's sandbox lifetime begins at creation, not while fetching the base.
							plan = planSandbox(stock.request, {
								bootstrap: STOCK_BOOTSTRAP,
								workload: plan.workload,
								ownerHash: plan.ownerHash,
								createdAt: Date.now(),
							});
							Object.assign(record, { imageId, createdAt: plan.createdAt, expiresAt: plan.expiresAt });
							await updateRecord(
								thing,
								{ imageId, createdAt: plan.createdAt, expiresAt: plan.expiresAt },
								bounded,
							);
						}
						const preflight = await preflightSandbox(auth, plan, signal, stock ? imageId : undefined);
						if (preflight.problems.length || preflight.imageId !== imageId)
							throw refused(preflight.problems[0] ?? "the reviewed image changed before the sandbox was made");
						if (!sameSandboxHost(preflight, pending.host)) throw DRIFT();
						if (!reserved) await reserveSandbox();
						await checkHost(auth);
						phase("creating");
						if (!stock) createAttempted = true;
						createdId = await createSandbox(
							writes,
							plan,
							imageId,
							signal,
							stockEnv,
							stock
								? async () => {
										createAttempted = true;
									}
								: undefined,
						);
						// Use the runtime context so loss of the Make request does not lose Docker's ID.
						await updateRecord(thing, { container: createdId });
						const startAccess = stock
							? inspectBeforeStockWrite(
									auth,
									async () => {
										await checkHost(auth);
										await inspectUnstartedStock(auth, plan, imageId, createdId, signal);
									},
									localApproval,
									signal,
								)
							: auth;
						const started = await startSandbox(
							startAccess,
							plan,
							pending.host,
							imageId,
							createdId,
							signal,
							stock ? requireInspection : undefined,
						);

						const selection = { source, environment, container: createdId, verifiedHttp1: true as const };
						if (stock) {
							bootPin = { selection, revision, ...record.host!, ...started };
							await checkAuthority();
							await checkHost(auth);
							phase("downloading");
							const binary = await downloadStockDaemon(stock.host.architecture, signal);
							phase("installing");
							await installStockDaemon(
								writes,
								environment,
								createdId,
								plan.request.user,
								binary,
								signal,
								requireInspection,
								async () => {
									await inspectForWrite();
									await checkAuthority();
								},
							);
						}
						phase("verifying");
						await probePiEnv(
							writes,
							environment,
							createdId,
							plan.request.user,
							signal,
							stock ? requireInspection : undefined,
						);
						const pin = await inspectTarget(
							auth,
							revision,
							selection,
							signal,
							plan.profile,
							stock ? checkStockTarget : undefined,
						);
						if (bootPin && !sameTarget(bootPin, pin)) throw DRIFT();
						if (
							!sameSandboxHost(pin, pending.host) ||
							pin.workload !== plan.workload ||
							pin.image !== imageId ||
							pin.user !== plan.request.user
						)
							throw DRIFT();
						return pin;
					},
					async (pin) => {
						await checkAuthority();
						phase("enrolling");
						await Enrolment.start(thing, { workspace, sourceParent: pending.sourceParent, pin }, ctx);
						await SandboxValue.start(
							thing,
							{ ...record, container: pin.selection.container, state: "active" },
							ctx,
						);
						await updateRecord(thing, { container: pin.selection.container, state: "active" }, ctx);
						await audit("created", { ...record, container: pin.selection.container }, by.person, ctx);
					},
				);
			} catch (error) {
				if (!reserved) throw error;
				phase("cleanup");
				if (!createAttempted || error instanceof SandboxCreateRejected) {
					await updateRecord(thing, { state: "gone" });
					throw error;
				}
				// If the initial journal write failed, retry it before leaving the record to cleanup.
				let result: TeardownResult;
				try {
					if (createdId && !records().find((entry) => entry.machine === thing)?.container)
						await updateRecord(thing, { container: createdId });
					result = await teardownRecord(thing, by.person);
				} catch {
					throw refused(
						"sandbox setup failed and its cleanup could not be recorded. Check the reviewed host in Portainer.",
					);
				}
				if (result === "gone") throw error;
				throw refused(
					"sandbox setup failed and cleanup is pending. Use Clean up expired sandboxes or check the reviewed host in Portainer.",
				);
			} finally {
				provisioning.delete(thing);
				stockActive.delete(input.review);
			}
		},
		implement: ({ thing, self }) => ({ status: machineStatus(self, thing) }),
		deleted: async (thing, ctx) => {
			retire((entry) => entry.machine === thing);
			await machineGone(thing, ctx);
			// Removing a sandbox Machine destroys its container. Enrolled containers are
			// never touched: they have no registry record.
			const record = records().find((entry) => entry.machine === thing && entry.state !== "gone");
			if (record && !provisioning.has(thing)) await teardownRecord(thing, "server").catch(() => undefined);
		},
	});

	return {
		invalidateSource: (source: EndpointId) => retire((entry) => entry.source === source),
		sweepSandboxes,
	};
}
