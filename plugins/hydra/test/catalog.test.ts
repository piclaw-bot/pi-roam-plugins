import assert from "node:assert/strict";
import { it } from "node:test";
import {
	type Ctx,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	RolePlaces,
	ThingsList,
	Workspace,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { listEverywhereMachines, selectMachines } from "../catalog.server.ts";
import type { CatalogRow } from "../metrics.ts";

const ws = (name: string) => name as WorkspaceId;
const row = (thing: string, ticks: string[], extra: object = {}) => ({
	thing,
	name: thing,
	hidden: false,
	letIn: true,
	ticks,
	...extra,
});

it("selectMachines keeps only let-in, visible, read machines and dedupes", () => {
	const seen = new Set<string>();
	const out: CatalogRow[] = [];
	selectMachines(
		ws("a"),
		[
			row("m1", ["read", "pair"]),
			row("m2", ["read"], { hidden: true }),
			row("m3", ["read"], { letIn: false }),
			row("m4", ["use"]),
			row("m5", ["read"]),
		],
		seen,
		out,
	);
	selectMachines(ws("b"), [row("m1", ["read"]), row("m6", ["read"])], seen, out);
	assert.deepEqual(
		out.map((r) => [r.workspace, r.machine, r.canPair]),
		[
			["a", "m1", true],
			["a", "m5", false],
			["b", "m6", false],
		],
	);
});

function watchable<T>(value: T) {
	return { watch: async () => ({ value, stop: async () => {} }) };
}

it("enumeration excludes session containers and lists per home workspace", async () => {
	const calls: unknown[] = [];
	const ctx = {
		principal: { kind: "person", person: "p1" },
		get: async (ref: unknown, params: Record<string, unknown>) => {
			calls.push([ref === RolePlaces ? "places" : ref === ThingsList ? "things" : "workspace", params]);
			if (ref === Workspace) return { info: watchable({ workspace: ws("root") }) };
			if (ref === RolePlaces)
				return { list: watchable({ rows: [{ workspace: ws("proj") }, { workspace: ws("root") }] }) };
			const workspace = params.workspace as string;
			return {
				list: watchable({
					rows: workspace === "root" ? [row("rootbox", ["read"])] : [row("projbox", ["read", "pair"])],
				}),
			};
		},
	} as unknown as Ctx<PiRoamPrincipal>;
	const rows = await listEverywhereMachines(ctx);
	assert.deepEqual(
		rows.map((r) => [r.workspace, r.machine]),
		[
			["root", "rootbox"],
			["proj", "projbox"],
		],
	);
	const places = (calls as [string, Record<string, unknown>][]).find(([kind]) => kind === "places")!;
	assert.equal(places[1].under, PI_WORKSPACE);
	assert.equal(places[1].containers, false, "session-local machines excluded");
	for (const [kind, params] of calls as [string, Record<string, unknown>][])
		if (kind === "things") assert.equal(params.from, "here");
});

it("enumeration refuses non-person principals", async () => {
	const ctx = { principal: { kind: "worker", session: "s" }, get: async () => assert.fail("no enumeration") };
	await assert.rejects(listEverywhereMachines(ctx as unknown as Ctx<PiRoamPrincipal>));
});
