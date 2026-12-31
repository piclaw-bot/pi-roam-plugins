import { allow, constant, deny, type FacetHost, type PiRoamPrincipal, type Self } from "@earendil-works/pi-roam/v1";
import { admitOwner, callerKey, OwnerAccess, ServerRuntime, SessionAccess } from "@earendil-works/pi-roam/v1/server";
import { PrivateReadService } from "./private-read-service.ts";
import { PrivateReadOwners, PrivateReads, privateReadRefused } from "./private-reads-contract.ts";
import type { Store, Vault } from "./store.ts";

const denied = deny("Private Gitea reads are not admitted");
const mayRead = (ticks: readonly string[] | undefined) => ticks?.includes("read") === true;
const mayGrant = (ticks: readonly string[] | undefined) => mayRead(ticks) && ticks?.includes("send") === true;

export function servePrivateReads(
	host: FacetHost<PiRoamPrincipal>,
	ensure: (dir: string) => Store,
	vaultFor: (self: Self<PiRoamPrincipal>) => Vault,
	lifetime: AbortSignal,
) {
	let service: PrivateReadService | undefined;
	const from = (dir: string) => {
		service ??= new PrivateReadService(ensure(dir), lifetime);
		return service;
	};
	host.serve(
		PrivateReads,
		(_params, principal, _admitted, self) => {
			const runtime = self.registry(ServerRuntime);
			const vault = vaultFor(self);
			const reads = from(runtime.value.dataDir);
			const sessionFor = (caller: PiRoamPrincipal | undefined) =>
				principal.kind === "worker" && caller?.kind === "worker" && caller.session === principal.session
					? principal.session
					: undefined;
			return {
				metadata: async (args, ctx) => {
					const session = sessionFor(ctx.principal);
					const result = session && (await reads.request(session, "metadata", args, vault, ctx));
					return result?.ok && result.operation === "metadata"
						? { ok: true, value: result.value }
						: privateReadRefused;
				},
				list: async (args, ctx) => {
					const session = sessionFor(ctx.principal);
					const result = session && (await reads.request(session, "list", args, vault, ctx));
					return result?.ok && result.operation === "list"
						? { ok: true, value: result.value }
						: privateReadRefused;
				},
				inspect: async (args, ctx) => {
					const session = sessionFor(ctx.principal);
					const result = session && (await reads.request(session, "inspect", args, vault, ctx));
					return result?.ok && result.operation === "inspect"
						? { ok: true, value: result.value }
						: privateReadRefused;
				},
			};
		},
		{
			admit: (_params, principal, self) => {
				if (principal.kind !== "worker") return constant(denied);
				const { answer } = self.get(SessionAccess, { session: principal.session, callerKey: callerKey(principal) });
				return self.derive([answer], ([access]) => (mayRead(access?.ticks) ? allow({}) : denied));
			},
		},
	);
	host.serve(
		PrivateReadOwners,
		({ session }, principal, _admitted, self) => {
			const runtime = self.registry(ServerRuntime);
			const vault = vaultFor(self);
			const reads = from(runtime.value.dataDir);
			const key = callerKey(principal);
			const { answer } = self.get(SessionAccess, { session, callerKey: key });
			const { owner } = self.get(OwnerAccess, { callerKey: key });
			const reviewer = (caller: PiRoamPrincipal | undefined) =>
				principal.kind === "person" &&
				caller?.kind === "person" &&
				principal.person === caller.person &&
				owner.value &&
				mayGrant(answer.value?.ticks)
					? caller
					: undefined;
			const grant = () => (principal.kind === "person" ? reads.grant(session, principal.person) : null);
			const cell = self.writable(grant());
			self.onLive(async ({ abortSignal }) => {
				if (!abortSignal || abortSignal.aborted) return;
				const sync = () => {
					if (!abortSignal.aborted) cell.set(grant());
				};
				reads.listeners.add(sync);
				try {
					sync();
					await new Promise<void>((resolve) =>
						abortSignal.addEventListener("abort", () => resolve(), { once: true }),
					);
				} finally {
					reads.listeners.delete(sync);
				}
			});
			return {
				grant: self.derive([cell], ([value]) => value),
				prepare: async ({ repos, operations }, ctx) => {
					const person = reviewer(ctx.principal);
					return person ? reads.prepare(runtime.value, session, person, repos, operations, vault, ctx) : null;
				},
				activate: async ({ review }, ctx) => {
					const person = reviewer(ctx.principal);
					return person ? reads.activate(session, person.person, review, vault, ctx) : false;
				},
				cancel: async ({ review }, ctx) => {
					const person = reviewer(ctx.principal);
					return person ? reads.cancel(session, person.person, review) : false;
				},
				revoke: async (_args, ctx) => {
					const person = reviewer(ctx.principal);
					return person ? reads.revoke(session, person.person) : false;
				},
			};
		},
		{
			admit: (params, principal, self) => {
				if (principal.kind !== "person") return constant(denied);
				const admission = admitOwner(params, principal, self);
				const { answer } = self.get(SessionAccess, { session: params.session, callerKey: callerKey(principal) });
				return self.derive([admission, answer], ([own, access]) => (mayGrant(access?.ticks) ? own : denied));
			},
		},
	);
}
