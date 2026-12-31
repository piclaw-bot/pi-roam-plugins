import { randomUUID } from "node:crypto";
import { appendFileSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	type Context,
	type PersonId,
	type PiRoamPrincipal,
	type SessionId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import type { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { ApiError, type PrivateAccount, type PrivateItem, type PrivateRepository } from "./api.ts";
import { openPrivateReadScope, type PrivateReadScope } from "./private-read-guard.ts";
import {
	PRIVATE_READ_TTL,
	PRIVATE_REPO_LIMIT,
	PRIVATE_REVIEW_TTL,
	type PrivateInspectInput,
	type PrivateListInput,
	type PrivateOperation,
	type PrivateReadGrant,
	type PrivateReadReview,
	privateReadRefused,
} from "./private-reads-contract.ts";
import type { PrivateConnection, Store, Vault } from "./store.ts";

const MAX_SESSIONS = 16;
const MAX_SELECTED = 200;
const selectKey = (repo: number, number: number, pr: boolean) => `${repo}:${number}:${pr}`;
const sameAccount = (a: PrivateAccount, b: PrivateAccount) => a.id === b.id && a.login === b.login;
type AuditEvent = "prepare" | "grant" | "revoke" | "metadata" | "list" | "inspect";
type Binding = Readonly<{
	host: PrivateReadScope;
	connection: PrivateConnection;
	account: PrivateAccount;
	repos: readonly PrivateRepository[];
	operations: readonly PrivateOperation[];
	expires: number;
}>;
type Review = Binding & { ticket: string; timer: ReturnType<typeof setTimeout> };
type Grant = Binding & { timer: ReturnType<typeof setTimeout>; selected: Map<string, PrivateItem>; reading: boolean };
const view = (binding: Binding): PrivateReadGrant => ({
	origin: binding.connection.origin,
	account: binding.account.login,
	accountId: binding.account.id,
	generation: binding.connection.generation,
	repos: binding.repos.map((row) => ({ ...row })),
	operations: [...binding.operations],
	expires: binding.expires,
});

export class PrivateReadService {
	readonly listeners = new Set<() => void>();
	readonly #reviews = new Map<SessionId, Review>();
	readonly #grants = new Map<SessionId, Grant>();
	readonly #preparing = new Set<SessionId>();
	readonly #auditPath: string;
	readonly store: Store;
	readonly lifetime: AbortSignal;
	constructor(store: Store, lifetime: AbortSignal) {
		this.store = store;
		this.lifetime = lifetime;
		this.#auditPath = join(dirname(store.file), "private-read-audit.jsonl");
		const prune = () => {
			for (const review of this.#reviews.values()) if (!this.#current(review)) this.#discard(review);
			for (const grant of this.#grants.values()) if (!this.#current(grant)) this.#retire(grant);
		};
		store.listeners.add(prune);
		lifetime.addEventListener(
			"abort",
			() => {
				prune();
				store.listeners.delete(prune);
			},
			{ once: true },
		);
	}

	#audit(event: AuditEvent, outcome: "allowed" | "refused" | "invalidated") {
		try {
			// No principal, session, repository, item ID, input, result or error text.
			// Keep the current bounded log and one previous segment on the server.
			const info = statSync(this.#auditPath, { throwIfNoEntry: false });
			if (info && info.size >= 64 * 1024) renameSync(this.#auditPath, `${this.#auditPath}.old`);
			appendFileSync(this.#auditPath, `${JSON.stringify({ at: Date.now(), event, outcome })}\n`, { mode: 0o600 });
			return true;
		} catch {
			return false;
		}
	}

	#emit() {
		for (const listener of this.listeners) listener();
	}
	#current(binding: Binding) {
		return (
			!this.lifetime.aborted &&
			binding.expires > Date.now() &&
			binding.host.current() &&
			this.store.privateReadCurrent(binding.connection)
		);
	}
	#discard(review: Review, keepHost = false) {
		if (this.#reviews.get(review.host.session) !== review) return false;
		this.#reviews.delete(review.host.session);
		clearTimeout(review.timer);
		if (!keepHost) review.host.close();
		return true;
	}
	#retire(grant: Grant, outcome: "allowed" | "invalidated" = "invalidated") {
		if (this.#grants.get(grant.host.session) !== grant) return false;
		this.#grants.delete(grant.host.session);
		clearTimeout(grant.timer);
		grant.selected.clear();
		grant.host.close();
		this.#audit("revoke", outcome);
		this.#emit();
		return true;
	}

	grant(session: SessionId, owner: PersonId): PrivateReadGrant | null {
		const found = this.#grants.get(session);
		return found?.host.owner === owner && this.#current(found) ? view(found) : null;
	}

	async prepare(
		runtime: ServerRuntime,
		session: SessionId,
		owner: Extract<PiRoamPrincipal, { kind: "person" }>,
		names: string[],
		operations: PrivateOperation[],
		vault: Vault,
		ctx: Context,
	): Promise<PrivateReadReview | null> {
		let host: PrivateReadScope | undefined;
		let retained = false;
		let held = false;
		try {
			if (
				!names.length ||
				names.length > PRIVATE_REPO_LIMIT ||
				!operations.length ||
				new Set(operations).size !== operations.length ||
				(operations.includes("inspect") && !operations.includes("list")) ||
				this.#preparing.has(session) ||
				this.#grants.has(session) ||
				this.#preparing.size + this.#reviews.size + this.#grants.size >= MAX_SESSIONS
			)
				return null;
			const connection = this.store.privateReadConnection(names);
			if (!connection) return null;
			const earlier = this.#reviews.get(session);
			if (earlier && earlier.host.owner !== owner.person) return null;
			if (earlier) this.#discard(earlier);
			this.#preparing.add(session);
			held = true;
			host = await openPrivateReadScope(runtime, session, owner, this.lifetime);
			if (!host) return null;
			const scope = host;
			const active = AbortSignal.any([
				scope.signal,
				AbortSignal.timeout(40_000),
				...(ctx.abortSignal ? [ctx.abortSignal] : []),
			]);
			const call = withAbortSignal(active, ctx);
			if (!(await scope.fresh(call))) return null;
			const target = await this.store.withPrivateRead(
				connection,
				vault,
				scope.current,
				active,
				async (api, allowed, signal) => {
					const account = await api.privateAccount(allowed, signal);
					if (account.login !== connection.account) return null;
					const repos: PrivateRepository[] = [];
					for (const name of connection.names) {
						const repo = await api.privateRepository(name, allowed, signal);
						if (repos.some(({ id }) => id === repo.id)) return null;
						repos.push(Object.freeze({ ...repo }));
					}
					return { account: Object.freeze({ ...account }), repos: Object.freeze(repos) };
				},
			);
			if (!target || !(await scope.fresh(call)) || !this.store.privateReadCurrent(connection) || active.aborted)
				return null;
			if (!this.#audit("prepare", "allowed")) return null;
			const review: Review = {
				host: scope,
				connection,
				...target,
				operations: Object.freeze([...operations]),
				expires: Date.now() + PRIVATE_REVIEW_TTL,
				ticket: randomUUID(),
				timer: setTimeout(() => this.#discard(review), PRIVATE_REVIEW_TTL),
			};
			review.timer.unref();
			this.#reviews.set(session, review);
			scope.signal.addEventListener("abort", () => this.#discard(review), { once: true });
			retained = true;
			return { ...view(review), review: review.ticket };
		} catch {
			return null;
		} finally {
			if (held) this.#preparing.delete(session);
			if (!retained) {
				host?.close();
				this.#audit("prepare", "refused");
			}
		}
	}

	async activate(session: SessionId, owner: PersonId, ticket: string, vault: Vault, ctx: Context) {
		const review = this.#reviews.get(session);
		if (
			!review ||
			review.host.owner !== owner ||
			review.ticket !== ticket ||
			this.#preparing.has(session) ||
			this.#grants.has(session)
		) {
			this.#audit("grant", "refused");
			return false;
		}
		this.#discard(review, true);
		this.#preparing.add(session);
		let retained = false;
		try {
			const { host, connection } = review;
			const active = AbortSignal.any([
				host.signal,
				AbortSignal.timeout(40_000),
				...(ctx.abortSignal ? [ctx.abortSignal] : []),
			]);
			const call = withAbortSignal(active, ctx);
			const valid = () => this.#current(review);
			if (!valid() || !(await host.fresh(call))) return false;
			const verified = await this.store.withPrivateRead(
				connection,
				vault,
				valid,
				active,
				async (api, allowed, signal) => {
					if (!sameAccount(review.account, await api.privateAccount(allowed, signal))) return false;
					for (const repo of review.repos) {
						const current = await api.privateRepository(repo.name, allowed, signal);
						if (current.id !== repo.id || current.name !== repo.name) return false;
					}
					return true;
				},
			);
			if (!verified || !(await host.fresh(call)) || !valid() || active.aborted || !this.#audit("grant", "allowed"))
				return false;
			const grant: Grant = {
				host,
				connection,
				account: review.account,
				repos: review.repos,
				operations: review.operations,
				expires: Date.now() + PRIVATE_READ_TTL,
				selected: new Map(),
				reading: false,
				timer: setTimeout(() => this.#retire(grant), PRIVATE_READ_TTL),
			};
			grant.timer.unref();
			this.#grants.set(session, grant);
			host.signal.addEventListener("abort", () => this.#retire(grant), { once: true });
			retained = true;
			this.#emit();
			return true;
		} catch {
			return false;
		} finally {
			this.#preparing.delete(session);
			if (!retained) {
				review.host.close();
				this.#audit("grant", "refused");
			}
		}
	}

	cancel(session: SessionId, owner: PersonId, ticket: string) {
		const found = this.#reviews.get(session);
		if (!found || found.host.owner !== owner || ticket !== found.ticket) return false;
		this.#audit("prepare", "invalidated");
		return this.#discard(found);
	}
	revoke(session: SessionId, owner: PersonId) {
		const found = this.#grants.get(session);
		return found?.host.owner === owner ? this.#retire(found, "allowed") : false;
	}

	async request(
		session: SessionId,
		operation: PrivateOperation,
		input: { repo: string } & Partial<PrivateListInput & PrivateInspectInput>,
		vault: Vault,
		ctx: Context,
	) {
		let ok = false;
		let reading = false;
		const grant = this.#grants.get(session);
		try {
			if (!grant || grant.reading || !grant.operations.includes(operation) || !this.#current(grant))
				return privateReadRefused;
			const repo = grant.repos.find((row) => row.name.toLowerCase() === input.repo.toLowerCase());
			if (!repo) return privateReadRefused;
			const selected = operation === "inspect" && grant.selected.get(selectKey(repo.id, input.number!, input.pr!));
			if (operation === "inspect" && !selected) return privateReadRefused;
			grant.reading = reading = true;
			const active = AbortSignal.any([
				grant.host.signal,
				AbortSignal.timeout(40_000),
				...(ctx.abortSignal ? [ctx.abortSignal] : []),
			]);
			const call = withAbortSignal(active, ctx);
			const allowed = () => this.#grants.get(session) === grant && this.#current(grant);
			if (!(await grant.host.fresh(call))) return privateReadRefused;
			const result = await this.store.withPrivateRead(
				grant.connection,
				vault,
				allowed,
				active,
				async (api, current, signal) => {
					const same = async () => {
						if (sameAccount(grant.account, await api.privateAccount(current, signal))) return true;
						this.#retire(grant);
						return false;
					};
					if (!(await same())) return undefined;
					const result = await (async () => {
						switch (operation) {
							case "metadata":
								return { operation, value: await api.privateMetadata(repo, current, signal) };
							case "list": {
								const { page, selected, units } = await api.privatePage(
									repo,
									input as PrivateListInput,
									current,
									signal,
								);
								return { operation, value: page, selected, units };
							}
							case "inspect": {
								if (!selected) return undefined;
								const { item, units } = await api.privateInspection(repo, selected, current, signal);
								return { operation, value: item, units };
							}
						}
					})();
					if (!result || !(await same())) return undefined;
					// Check the target after both the payload and the account check.
					// No result is delivered for a reused name or lost issue/PR unit.
					await api.verifyPrivateRepository(repo, result.units, current, signal);
					return result;
				},
			);
			if (
				!result ||
				!(await grant.host.fresh(call)) ||
				!allowed() ||
				active.aborted ||
				!this.#audit(operation, "allowed")
			)
				return privateReadRefused;
			if ("selected" in result && result.selected) {
				for (const item of result.selected) {
					const key = selectKey(repo.id, item.number, item.pr);
					grant.selected.delete(key);
					grant.selected.set(key, item);
				}
				while (grant.selected.size > MAX_SELECTED) grant.selected.delete(grant.selected.keys().next().value!);
			}
			ok = true;
			switch (result.operation) {
				case "metadata":
					return { ok: true as const, operation: "metadata" as const, value: result.value };
				case "list":
					return { ok: true as const, operation: "list" as const, value: result.value };
				case "inspect":
					return { ok: true as const, operation: "inspect" as const, value: result.value };
			}
		} catch (error) {
			if (
				grant &&
				error instanceof ApiError &&
				(error.kind === "identity" || (error.status !== undefined && [401, 403, 404, 410].includes(error.status)))
			)
				this.#retire(grant);
			return privateReadRefused;
		} finally {
			if (reading && grant) grant.reading = false;
			if (!ok) this.#audit(operation, "refused");
		}
	}
}
