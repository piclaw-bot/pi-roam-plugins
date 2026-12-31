import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { type Ctx, BACKGROUND_CONTEXT as context, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { ids, type TestServer, testServer } from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { ContainerMachine, STOCK_BOOTSTRAP } from "../machine-contract.ts";
import { SandboxStoreProbe } from "./fixtures/sandbox-store-probe.ts";

const skip = process.platform !== "linux" && "Portainer Machines are served only on Linux";
const machineWithHost = ids.thing("sandbox-old-host", ContainerMachine);
const machineWithoutHost = ids.thing("sandbox-old-no-host", ContainerMachine);
const enrolled = ids.thing("sandbox-old-enrolled", ContainerMachine);
const neverWritten = ids.thing("sandbox-old-absent", ContainerMachine);
const baseRecord = {
	machine: machineWithoutHost,
	workspace: "saved-workspace",
	source: "saved-source",
	environment: 3,
	container: "a".repeat(64),
	workload: "d7c3d720-0d3a-42ea-9fd8-452b3fa63ba0",
	ownerHash: "b".repeat(16),
	image: "example.test/alpine:fixture",
	imageId: `sha256:${"c".repeat(64)}`,
	preset: "small",
	network: "none",
	storage: "tmpfs",
	docker: false,
	user: "sandbox",
	createdBy: "saved-person",
	createdAt: 1_800_000_000_000,
	expiresAt: Date.UTC(2099, 0, 1),
	state: "active",
};
const withHost = {
	...baseRecord,
	machine: machineWithHost,
	container: "d".repeat(64),
	host: { instance: "saved-instance", engine: "saved-engine", backend: "unix:///var/run/docker.sock" },
	state: "gone",
};
const audit = [
	{
		at: baseRecord.createdAt,
		event: "created",
		machine: baseRecord.machine,
		source: baseRecord.source,
		environment: baseRecord.environment,
		container: baseRecord.container,
		preset: baseRecord.preset,
		docker: baseRecord.docker,
		actor: baseRecord.createdBy,
	},
	{
		at: withHost.createdAt + 1,
		event: "reconciled",
		machine: withHost.machine,
		source: withHost.source,
		environment: withHost.environment,
		container: withHost.container,
		preset: withHost.preset,
		docker: withHost.docker,
		actor: "other-person",
		replacement: "replacement-source",
	},
];

// Keep production's thingServer and registry owner/address; only the schema and test
// access to that store are staged. No Docker or Portainer connection is configured.
async function stage(root: string, version: "released" | "unbumped" | "fixed" | "invalid-v1" | "v3") {
	const dir = await stagePlugin(root, "portainer");
	for (const name of ["plugin.json", "package.json"]) {
		const path = join(dir, name);
		const manifest = JSON.parse(await readFile(path, "utf8"));
		if (name === "plugin.json") manifest.default = "on";
		if (version === "released" || version === "unbumped") manifest.version = "1.1.0";
		await writeFile(path, JSON.stringify(manifest));
	}
	const path = join(dir, "machine.server.ts");
	let source = await readFile(path, "utf8");
	if (version !== "fixed") {
		for (const [schema, oldSchema] of [
			["SandboxValueSchema", "union([SandboxRecord, nul()])"],
			["SandboxRegistrySchema", "obj({ records: arr(SandboxRecord), audit: arr(AuditEvent) })"],
		]) {
			const declaration = `version: 2,\n\tschema: ${schema},`;
			assert.ok(source.includes(declaration));
			source = source.replace(declaration, `version: ${version === "v3" ? 3 : 1},\n\tschema: ${oldSchema},`);
			const migrate = `\tmigrate: keepSandboxV1<Static<typeof ${schema}>>,\n`;
			assert.ok(source.includes(migrate));
			source = source.replace(migrate, "");
		}
	}
	if (version === "released") {
		// Use the checked-in record shape from the actual previous revision, including optional host.
		assert.ok(source.includes("\tSandboxRecord,\n"));
		source = `import { SandboxRecord } from "./test/fixtures/sandbox-record-v1.ts";\n${source.replace("\tSandboxRecord,\n", "")}`;
	} else if (version === "invalid-v1") {
		const contract = join(dir, "machine-contract.ts");
		const text = await readFile(contract, "utf8");
		assert.ok(text.includes("\townerHash: str({ min: 16, max: 16 }),"));
		await writeFile(contract, text.replace("\townerHash: str({ min: 16, max: 16 }),", "\townerHash: str(),"));
	}
	const hook = "\tthingServer(host, ContainerMachine, {";
	assert.ok(source.includes(hook));
	await writeFile(
		path,
		`import { SandboxStoreProbe } from "./test/fixtures/sandbox-store-probe.ts";\n${source.replace(
			hook,
			`\thost.serve(SandboxStoreProbe, () => ({
		async getValue({ machine }, ctx) {
			const store = await ctx.get(SandboxValue["~owner"].Store, {});
			return (await store.values.get(machine, ctx)) ?? null;
		},
		setValue: ({ machine, value }, ctx) => SandboxValue.start(machine, value, ctx),
		getRegistry: async () => registry.value,
		async setRegistry({ value }, ctx) {
			await registry.change((draft) => { Object.assign(draft, value); }, ctx);
			return null;
		},
	}));\n${hook}`,
		)}`,
	);
}

const getStore = (ctx: Ctx<PiRoamPrincipal>) => ctx.get(SandboxStoreProbe, {});

async function withStore<T>(
	server: TestServer,
	use: (probe: Awaited<ReturnType<typeof getStore>>, ctx: Ctx<PiRoamPrincipal>) => Promise<T>,
): Promise<T> {
	return server.host.root(async (ctx) => use(await getStore(ctx), ctx), context);
}

async function applyServer(server: TestServer) {
	const applied = await server.apply(context);
	const loaded = applied.steps.find((step) => step.name === "server")?.hosts.find((host) => host.kind === "reloaded");
	assert.ok(loaded?.kind === "reloaded", JSON.stringify(applied));
	return loaded.report.failed;
}

async function stagedServer(t: TestContext, version: Parameters<typeof stage>[1]) {
	const root = await mkdtemp(join(tmpdir(), "portainer-upgrade-"));
	let server: TestServer | undefined;
	t.after(async () => {
		try {
			await server?.close(context);
		} finally {
			await rm(root, { force: true, recursive: true });
		}
	});
	await stage(root, version);
	server = await testServer({ plugins: [root] }, context);
	return {
		root,
		get server() {
			return server!;
		},
		async restart() {
			server = await server!.restart(context);
		},
	};
}

for (const version of ["released", "unbumped"] as const) {
	test(
		`native apply preserves the ${version} Portainer v1 store and its next writes survive restart`,
		{ skip, timeout: 180_000 },
		async (t) => {
			const fixture = await stagedServer(t, version);
			const old = version === "released" ? withHost : { ...withHost, bootstrap: STOCK_BOOTSTRAP };
			const saved = { records: [baseRecord, old], audit };
			await withStore(fixture.server, async (probe, ctx) => {
				// Write a non-default first; setting a new key to its default alone is a no-op.
				await probe.setValue({ machine: enrolled, value: { ...baseRecord, machine: enrolled } }, ctx);
				await probe.setValue({ machine: enrolled, value: null }, ctx);
				await probe.setValue({ machine: machineWithoutHost, value: baseRecord }, ctx);
				await probe.setValue({ machine: machineWithHost, value: old }, ctx);
				await probe.setRegistry({ value: saved }, ctx);
				assert.deepEqual(await probe.getRegistry({}, ctx), saved);
			});

			if (version === "released") {
				await stage(fixture.root, "unbumped");
				assert.match(
					(await applyServer(fixture.server)).map(({ error }) => String(error)).join("\n"),
					/schema changed without a version bump/,
				);
			}
			await stage(fixture.root, "fixed");
			assert.deepEqual(await applyServer(fixture.server), []);
			const marked = { ...withHost, bootstrap: STOCK_BOOTSTRAP, state: "active" };
			const updated = { records: [baseRecord, marked], audit };
			await withStore(fixture.server, async (probe, ctx) => {
				assert.equal(await probe.getValue({ machine: neverWritten }, ctx), null);
				assert.deepEqual(await probe.getValue({ machine: enrolled }, ctx), { value: null });
				assert.deepEqual(await probe.getValue({ machine: machineWithoutHost }, ctx), { value: baseRecord });
				assert.deepEqual(await probe.getValue({ machine: machineWithHost }, ctx), { value: old });
				assert.deepEqual(await probe.getRegistry({}, ctx), saved);
				await probe.setValue({ machine: machineWithHost, value: marked }, ctx);
				await probe.setRegistry({ value: updated }, ctx);
			});

			await fixture.restart();
			await withStore(fixture.server, async (probe, ctx) => {
				assert.equal(await probe.getValue({ machine: neverWritten }, ctx), null);
				assert.deepEqual(await probe.getValue({ machine: enrolled }, ctx), { value: null });
				assert.deepEqual(await probe.getValue({ machine: machineWithoutHost }, ctx), { value: baseRecord });
				assert.deepEqual(await probe.getValue({ machine: machineWithHost }, ctx), { value: marked });
				assert.deepEqual(await probe.getRegistry({}, ctx), updated);
			});
			assert.deepEqual(fixture.server.errors, []);

			if (version === "released") {
				await stage(fixture.root, "released");
				assert.match(
					(await applyServer(fixture.server)).map(({ error }) => String(error)).join("\n"),
					/version 1 is older|stored at version 2, newer/,
				);
				await stage(fixture.root, "fixed");
				assert.deepEqual(await applyServer(fixture.server), []);
				await withStore(fixture.server, async (probe, ctx) => {
					assert.deepEqual(await probe.getValue({ machine: machineWithHost }, ctx), { value: marked });
					assert.deepEqual(await probe.getRegistry({}, ctx), updated);
				});
			}
		},
	);
}

for (const [version, record, reason] of [
	["invalid-v1", { ...withHost, ownerHash: "invalid" }, /migrate\(\) from version 1 does not match the schema/],
	["v3", withHost, /stored at version 3, newer than the code.s 2/],
] as const) {
	test(
		`native migration refuses ${version} Thing data without discarding it`,
		{ skip, timeout: 120_000 },
		async (t) => {
			const fixture = await stagedServer(t, version);
			await withStore(fixture.server, async (probe, ctx) => {
				await probe.setValue({ machine: machineWithHost, value: record }, ctx);
				assert.deepEqual(await probe.getValue({ machine: machineWithHost }, ctx), { value: record });
			});
			await stage(fixture.root, "fixed");
			await fixture.restart();
			await withStore(fixture.server, async (probe, ctx) => {
				await assert.rejects(probe.getValue({ machine: machineWithHost }, ctx), reason);
			});
			// Reopen the scratch store with its writer to prove the refused read left the exact value on disk.
			await stage(fixture.root, version);
			await fixture.restart();
			await withStore(fixture.server, async (probe, ctx) => {
				assert.deepEqual(await probe.getValue({ machine: machineWithHost }, ctx), { value: record });
			});
		},
	);
}
