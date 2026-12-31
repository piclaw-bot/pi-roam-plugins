import { isAbsolute, join, normalize } from "node:path";
import {
	AllPeople,
	BACKGROUND_CONTEXT,
	type Context,
	type FollowAttach,
	InviteLinks,
	type NativeWatchable,
	NO_THING,
	type PersonId,
	type PiRoamPrincipal,
	type PluginName,
	SessionElevations,
	type SessionId,
	ShareList,
	type ThingId,
	Workspace,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { callerKey, OwnerAccess, type ServerRuntime, SessionAccess, Things } from "@earendil-works/pi-roam/v1/server";

const broker = "pi.agent-to-agent" as PluginName;
const gitea = "rcarmo.gitea" as PluginName;
const requiredFields = ["ownFolder", "sources", "allowSources", "deny"].map((name) => `/plugins/${name}`);
const fail = () => {
	throw new Error("Private Gitea reads are not admitted");
};
const identity = (row: { plugin: string; root: string; dir: string }) =>
	JSON.stringify([row.plugin, row.root, row.dir]);

// Read the actual runtime's followed state, not the Plugins UI or a file switch.
// A changed/ended observation permanently revokes this lease, even if it later
// returns to the same value. Config generations are also checked synchronously.
async function profile(runtime: ServerRuntime, ctx: Context, revoke: () => void) {
	const config = runtime.config.piConfig;
	const admin = config.layers.admin;
	if (
		config.problems.length ||
		admin.kind !== "read" ||
		!admin.sources.length ||
		admin.sources.some((row) => row.kept) ||
		config.layers.pi.kind === "unreadable" ||
		(config.layers.pi.kind === "read" && config.layers.pi.sources.some((row) => row.kept))
	)
		return fail();
	const policy = admin.value.plugins;
	const source = policy?.sources?.[0];
	if (
		!policy ||
		policy.ownFolder !== false ||
		!Array.isArray(policy.allowSources) ||
		policy.allowSources.length ||
		policy.deny?.length !== 1 ||
		policy.deny[0] !== broker ||
		policy.sources?.length !== 1 ||
		!source ||
		!isAbsolute(source) ||
		normalize(source) !== source ||
		policy.required?.some((name) => name !== gitea)
	)
		return fail();
	const detach: (() => void)[] = [];
	const observe = async <T>(attach: FollowAttach<T>) => {
		const held = await attach({ advance: revoke, end: revoke }, ctx);
		if (!held) return fail();
		detach.push(held.detach);
		return held.value;
	};
	try {
		const v = runtime.plugins;
		const projection = await observe(v.projection);
		const view = await observe(v.policy);
		const discovery = await observe(v.discovery);
		const applied = await observe(v.applied);
		const owed = await observe(v.owed);
		const marks = await observe(v.marks);
		const selected = v.rows();
		const bridge = selected.byName(broker);
		const plug = selected.byName(gitea);
		if (
			!plug ||
			!bridge ||
			plug.origin !== "installed" ||
			plug.verdict.kind !== "chosen" ||
			plug.switch?.kind !== "required" ||
			plug.switch.why.kind !== "admin_source" ||
			plug.switch.why.source !== source ||
			plug.dir !== join(source, "plugins", "gitea") ||
			plug.switch.why.origin.kind !== "file" ||
			!admin.sources.some(
				({ source }) =>
					source.kind === "file" &&
					plug.switch?.kind === "required" &&
					plug.switch.why.kind === "admin_source" &&
					plug.switch.why.origin.kind === "file" &&
					source.path === plug.switch.why.origin.path,
			) ||
			bridge.origin !== "earendil" ||
			bridge.verdict.kind !== "chosen" ||
			bridge.switch?.kind !== "locked" ||
			bridge.switch.on !== false ||
			bridge.switch.by.kind !== "denied" ||
			!projection.some(
				(row) =>
					row.plugin === broker &&
					row.switch.kind === "locked" &&
					row.switch.on === false &&
					row.switch.by.kind === "denied",
			) ||
			!runtime.excluded().includes(broker) ||
			view.change.kind !== "same" ||
			view.ownFolder.on ||
			!view.ownFolder.origin ||
			discovery.problems.length ||
			discovery.plugins.some(
				(row) =>
					!row.manifest ||
					row.verdict.kind !== "chosen" ||
					(row.origin !== "earendil" && identity(row) !== identity(plug)),
			) ||
			discovery.plugins.filter((row) => row.origin !== "earendil").length !== 1 ||
			owed.repositories.length ||
			Object.keys(owed.plugins).length ||
			marks.set ||
			marks.dirty.length ||
			marks.install.length ||
			marks.restart.length ||
			marks.base.length
		)
			return fail();
		const byPath = new Map(discovery.plugins.map((row) => [identity(row), row]));
		const kinds = Object.entries(applied.kinds);
		if (
			!applied.kinds.server?.some((row) => row.name === gitea && identity(row) === identity(plug)) ||
			!applied.kinds.worker?.some((row) => row.name === gitea && identity(row) === identity(plug)) ||
			kinds.some(
				([kind, rows]) =>
					!["server", "worker", "web"].includes(kind) ||
					rows.some(
						(row) => !row.name || row.name === broker || byPath.get(identity(row))?.manifest?.name !== row.name,
					),
			)
		)
			return fail();
		const exactApplied = JSON.stringify(applied);
		const current = () =>
			!ctx.abortSignal?.aborted &&
			runtime.config.current(config.name, config.generation) &&
			JSON.stringify(runtime.plugins.rows().applied()) === exactApplied &&
			runtime.excluded().includes(broker);
		const fresh = async (call: Context) => {
			const report = (await runtime.config.reports(call)).find((file) => file.name === config.name);
			// Pending reports have not judged this generation. The view's last `same`
			// by itself could describe the preceding generation during a recompile.
			return (
				current() &&
				!call.abortSignal?.aborted &&
				!!report &&
				!report.unchecked &&
				!report.problems.length &&
				!report.pending.includes("pi.plugin-policy") &&
				requiredFields.every((at) =>
					report.entries.some(
						(entry) =>
							entry.reporter === "pi.plugin-policy" &&
							entry.layer === "admin" &&
							entry.at === at &&
							entry.status === "applied",
					),
				)
			);
		};
		if (!(await fresh(ctx))) return fail();
		return {
			current,
			fresh,
			detach: () => {
				for (const stop of detach) stop();
			},
		};
	} catch (error) {
		for (const stop of detach) stop();
		throw error;
	}
}

export type PrivateReadScope = {
	readonly session: SessionId;
	readonly agent: ThingId;
	readonly owner: PersonId;
	readonly signal: AbortSignal;
	current(): boolean;
	fresh(ctx: Context): Promise<boolean>;
	close(): void;
};

const untilClosed = (signal: AbortSignal) =>
	new Promise<void>((resolve) => {
		if (signal.aborted) resolve();
		else signal.addEventListener("abort", () => resolve(), { once: true });
	});

// AllPeople is only served to Pi owners. Keep the authenticated grantor's
// watch separate: the server's own root is needed for worker SessionAccess.
function observeOnlyOwner(
	runtime: ServerRuntime,
	principal: Extract<PiRoamPrincipal, { kind: "person" }>,
	signal: AbortSignal,
	close: () => void,
) {
	const ready = Promise.withResolvers<() => boolean>();
	void runtime.host
		.root(
			async (ctx) => {
				const { list } = await ctx.get(AllPeople, {});
				const watch = await list.watch(ctx);
				void watch.closed.then(close);
				watch.start(async () => close());
				ready.resolve(() => {
					const { rows, moreAfter } = list.value;
					const only = rows[0];
					return (
						!signal.aborted &&
						moreAfter === false &&
						rows.length === 1 &&
						only?.person === principal.person &&
						only.owner === true &&
						only.machineOwner === true
					);
				});
				try {
					await untilClosed(signal);
				} finally {
					await watch.stop();
				}
			},
			withAbortSignal(signal, BACKGROUND_CONTEXT),
			{ principal },
		)
		.catch(() => undefined)
		.finally(() => {
			close();
			ready.resolve(() => false);
		});
	return ready.promise;
}

// Server-root holds live authorization facts for both principals. No session,
// agent or owner supplied by a worker is used here.
export function openPrivateReadScope(
	runtime: ServerRuntime,
	session: SessionId,
	principal: Extract<PiRoamPrincipal, { kind: "person" }>,
	end: AbortSignal,
): Promise<PrivateReadScope | undefined> {
	const owner = principal.person;
	const ready = Promise.withResolvers<PrivateReadScope | undefined>();
	const controller = new AbortController();
	const signal = AbortSignal.any([end, controller.signal]);
	const close = () => controller.abort();
	const starting = setTimeout(close, 8000);
	starting.unref();
	void runtime.host
		.root(
			async (ctx) => {
				const rules = await profile(runtime, ctx, close);
				try {
					const person = callerKey(principal);
					const onlyOwner = await observeOnlyOwner(runtime, principal, signal, close);
					if (!onlyOwner()) return fail();
					const { owner: ownerAccess } = await ctx.get(OwnerAccess, { callerKey: person });
					const { answer: ownerAnswer } = await ctx.get(SessionAccess, { session, callerKey: person });
					const { answer: workerAnswer } = await ctx.get(SessionAccess, {
						session,
						callerKey: callerKey({ kind: "worker", session }),
					});
					const { info } = await ctx.get(Workspace, { workspace: session });
					const agent = ownerAnswer.value?.agentThing;
					if (!agent || agent !== workerAnswer.value?.agentThing) return fail();
					const place = (await ctx.get(ShareList, { workspace: session, thing: NO_THING })).list;
					const thing = (await ctx.get(ShareList, { workspace: session, thing: agent })).list;
					const elevations = (await ctx.get(SessionElevations, { workspace: session })).elevations;
					const invites = (await ctx.get(InviteLinks, { workspace: session })).list;
					// An Admin row above a Private workspace passes through its boundary.
					// Observe links in each ancestor as well as the exact session.
					const ancestors: { workspace: typeof info; links: typeof invites }[] = [];
					let parent = info.value.parent;
					const known = new Set<string>([session]);
					while (parent !== null) {
						if (known.has(parent) || ancestors.length >= 16) return fail();
						known.add(parent);
						const { info: workspace } = await ctx.get(Workspace, { workspace: parent });
						const { list: links } = await ctx.get(InviteLinks, { workspace: parent });
						if (!workspace.value.present || workspace.value.workspace !== parent) return fail();
						ancestors.push({ workspace, links });
						parent = workspace.value.parent;
					}

					const things = await ctx.get(Things, {});
					const shares = ({ rows, moreAfter }: typeof place.value) =>
						!moreAfter &&
						rows.length === 2 &&
						rows.every((row) => !row.elevation && !row.extras.length && !row.extrasHere.length) &&
						rows.some(
							(row) =>
								row.party.kind === "person" && row.party.person === owner && row.owner && row.role === "admin",
						) &&
						rows.some(
							(row) =>
								row.party.kind === "agent" &&
								row.party.session === session &&
								!row.owner &&
								row.role === "editor" &&
								row.set === "editor" &&
								row.by.kind === "system" &&
								row.by.as === "own-agents",
						);
					const current = () => {
						try {
							const w = info.value;
							const o = ownerAnswer.value;
							const a = workerAnswer.value;
							return (
								!signal.aborted &&
								rules.current() &&
								onlyOwner() &&
								w.workspace === session &&
								w.kind === "pi.sessions.session" &&
								w.present &&
								w.private &&
								ownerAccess.value &&
								o?.agentThing === agent &&
								a?.agentThing === agent &&
								o.ticks.includes("read") &&
								o.ticks.includes("send") &&
								a.ticks.includes("read") &&
								shares(place.value) &&
								shares(thing.value) &&
								!invites.value.rows.length &&
								!invites.value.moreAfter &&
								ancestors.every(
									({ workspace, links }) =>
										workspace.value.present && !links.value.rows.length && !links.value.moreAfter,
								) &&
								!elevations.value.rows.length &&
								!elevations.value.moreAfter
							);
						} catch {
							return false;
						}
					};
					const fresh = async (call: Context) => {
						try {
							if (!current() || !(await rules.fresh(call))) {
								close();
								return false;
							}
							const [row] = await things.archivedOf({ workspaces: [session] }, call);
							if (row?.workspace === session && !row.archived && !call.abortSignal?.aborted && current())
								return true;
						} catch {
							/* Treat unknown or interrupted evidence as denial. */
						}
						close();
						return false;
					};
					const observe = async <T>(source: NativeWatchable<T>) => {
						const watch = await source.watch(ctx);
						void watch.closed.then(close);
						watch.start(async () => close());
						return watch;
					};
					const watches = await Promise.all([
						observe(info),
						observe(ownerAccess),
						observe(ownerAnswer),
						observe(workerAnswer),
						observe(place),
						observe(thing),
						observe(elevations),
						observe(invites),
						...ancestors.flatMap(({ workspace, links }) => [observe(workspace), observe(links)]),
					]);
					try {
						if (!(await fresh(ctx))) return;
						clearTimeout(starting);
						ready.resolve({ session, agent, owner, signal, current, fresh, close });
						// Archive visibility and config generations also have synchronous or
						// method-only checks. Never depend on this timer for an external read.
						let checking = false;
						const timer = setInterval(() => {
							if (checking) return;
							checking = true;
							void fresh(ctx).finally(() => {
								checking = false;
							});
						}, 2000);
						timer.unref();
						try {
							await untilClosed(signal);
						} finally {
							clearInterval(timer);
						}
					} finally {
						for (const watch of watches) await watch.stop();
					}
				} finally {
					rules.detach();
				}
			},
			withAbortSignal(signal, BACKGROUND_CONTEXT),
		)
		.catch(() => undefined)
		.finally(() => {
			clearTimeout(starting);
			close();
			ready.resolve(undefined);
		});
	return ready.promise;
}
