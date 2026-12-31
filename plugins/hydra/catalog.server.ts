import {
	type Context,
	type Ctx,
	forbidden,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	RolePlaces,
	ThingsList,
	type Watchable,
	Workspace,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Hydra, type HydraId } from "./contract.ts";
import type { CatalogRow } from "./metrics.ts";

async function valueOnce<T>(member: Watchable<T>, ctx: Context): Promise<T> {
	const watched = await member.watch(ctx);
	try {
		return watched.value;
	} finally {
		await watched.stop();
	}
}

type ListedRow = {
	thing: string;
	name: string;
	hidden: boolean;
	letIn: boolean;
	ticks: readonly string[];
};

/** Keep only machines this person is let in on with read; first home workspace wins. */
export function selectMachines(
	workspace: WorkspaceId,
	rows: readonly ListedRow[],
	seen: Set<string>,
	out: CatalogRow[],
): void {
	for (const row of rows) {
		if (!row.letIn || row.hidden || !row.ticks.includes("read")) continue;
		if (seen.has(row.thing)) continue;
		seen.add(row.thing);
		out.push({
			workspace,
			machine: row.thing as HydraId,
			name: row.name,
			canPair: row.ticks.includes("pair"),
		});
	}
}

async function listCallerWorkspaces(ctx: Ctx<PiRoamPrincipal>): Promise<WorkspaceId[]> {
	const ids = new Set<WorkspaceId>();
	try {
		const root = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
		const info = await valueOnce(root.info, ctx);
		if (info.workspace) ids.add(info.workspace);
	} catch {
		// Continue to RolePlaces.
	}
	try {
		const places = await ctx.get(RolePlaces, {
			under: PI_WORKSPACE,
			kind: "",
			// Session-local machines were scoped to one session deliberately; exclude containers.
			containers: false,
			makes: "",
			activity: false,
		});
		for (const row of (await valueOnce(places.list, ctx)).rows) if (row.workspace) ids.add(row.workspace);
	} catch {
		// Keep discovered root workspace.
	}
	return [...ids];
}

/** All Hydra machines visible to the caller, enumerated as the caller so nothing leaks. */
export async function listEverywhereMachines(ctx: Ctx<PiRoamPrincipal>): Promise<CatalogRow[]> {
	if (ctx.principal?.kind !== "person") throw forbidden("Hydra dashboard requires sign-in");
	const rows: CatalogRow[] = [];
	const seen = new Set<string>();
	for (const workspace of await listCallerWorkspaces(ctx)) {
		const things = await ctx.get(ThingsList, { workspace, kind: Hydra.name, from: "here" }).catch(() => null);
		if (!things) continue;
		const listed = await valueOnce(things.list, ctx).catch(() => null);
		if (!listed) continue;
		selectMachines(workspace, listed.rows, seen, rows);
	}
	return rows;
}
