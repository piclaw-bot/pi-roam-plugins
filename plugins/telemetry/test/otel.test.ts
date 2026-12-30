// OTLP config validation, payload privacy, sealed header handling, and bounded export.

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, it } from "node:test";
import { type HardwareSnapshot, parseOtelConfig } from "../contract.ts";
import { DemandMeters, HardwareSampler } from "../hardware.ts";
import { buildOtlpMetrics, OtelExporter, otlpMetricsUrl } from "../otel.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

const SNAPSHOT: HardwareSnapshot = {
	sampledAt: "2026-12-30T07:00:00.000Z",
	platform: "linux",
	machineLabel: "This device",
	cpuPercent: 25,
	cpuCores: 8,
	load1: 1.5,
	memory: { totalBytes: 16 * 1024 ** 3, usedBytes: 8 * 1024 ** 3, percent: 50 },
	disks: [{ mount: "/", totalBytes: 100 * 1024 ** 3, freeBytes: 40 * 1024 ** 3, percent: 60 }],
	pressure: {
		cpu: { someAvg10: 2, fullAvg10: 0 },
		memory: null,
		io: { someAvg10: 3, fullAvg10: 1 },
	},
	network: [{ name: "eth0", rxBytesPerSec: 2000, txBytesPerSec: null }],
	temperatures: [{ label: "cpu_thermal", celsius: 55 }],
	accelerators: [{ label: "GPU card0", kind: "gpu", percent: null, memoryPercent: 25 }],
	unavailable: [],
	history: [],
};

it("validates OTLP endpoints: HTTPS or loopback HTTP, no embedded credentials", () => {
	assert.equal(
		parseOtelConfig({
			enabled: true,
			endpoint: "https://collector.example:4318/",
			headerName: "Authorization",
			intervalSeconds: 60,
		}).endpoint,
		"https://collector.example:4318",
	);
	assert.equal(
		parseOtelConfig({ enabled: true, endpoint: "http://localhost:4318", headerName: "", intervalSeconds: 30 })
			.enabled,
		true,
	);
	for (const endpoint of [
		"http://collector.example:4318",
		"https://user:pass@collector.example:4318",
		"https://collector.example:4318?api_key=secret",
		"collector.example:4318",
		"ftp://collector.example",
	]) {
		assert.throws(
			() => parseOtelConfig({ enabled: true, endpoint, headerName: "", intervalSeconds: 60 }),
			/OpenTelemetry|OTLP|credentials|HTTPS|loopback|query/,
			endpoint,
		);
	}
	assert.throws(() => parseOtelConfig({ enabled: true, endpoint: "", headerName: "", intervalSeconds: 60 }));
	assert.throws(() =>
		parseOtelConfig({ enabled: false, endpoint: "https://c.example", headerName: "Bad Header", intervalSeconds: 60 }),
	);
	assert.equal(otlpMetricsUrl("https://c.example:4318"), "https://c.example:4318/v1/metrics");
	assert.equal(otlpMetricsUrl("https://c.example/v1/metrics"), "https://c.example/v1/metrics");
});

it("builds OTLP metrics with only the machine label, no hostname or user data", () => {
	const payload = buildOtlpMetrics(SNAPSHOT, { machineLabel: "msr1" });
	const text = JSON.stringify(payload);
	assert.match(text, /"piroam\.machine"/);
	assert.match(text, /msr1/);
	assert.doesNotMatch(text, /host\.name|hostname|\/home\//);
	const metrics = (
		payload.resourceMetrics[0] as {
			scopeMetrics: { metrics: { name: string; gauge: { dataPoints: { asDouble: number }[] } }[] }[];
		}
	).scopeMetrics[0]!.metrics;
	const byName = new Map(metrics.map((metric) => [metric.name, metric]));
	assert.equal(byName.get("system.cpu.utilization")?.gauge.dataPoints[0]?.asDouble, 0.25);
	assert.equal(byName.get("system.memory.utilization")?.gauge.dataPoints[0]?.asDouble, 0.5);
	assert.equal(byName.get("system.filesystem.utilization")?.gauge.dataPoints[0]?.asDouble, 0.6);
	assert.ok(byName.has("piroam.pressure.avg10"));
	assert.ok(byName.has("piroam.network.receive.rate"));
	assert.ok(!byName.has("piroam.network.transmit.rate"), "null rates are omitted, not zero-filled");
	assert.ok(!byName.has("piroam.accelerator.utilization"), "unknown accelerator use is omitted");
});

async function tempExporter(fetchImpl: (url: string | URL, init?: RequestInit) => Promise<Response>) {
	const dataDir = await mkdtemp(join(tmpdir(), "telemetry-otel-"));
	cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
	const meters = new DemandMeters(
		new HardwareSampler(
			{
				platform: "linux",
				mounts: ["/"],
				readText: async () => null,
				listDir: async () => [],
				statfs: async () => ({ totalBytes: 100, freeBytes: 40 }),
				cpuTimes: () => ({ idle: 800, total: 1000, cores: 4 }),
				memory: () => ({ totalBytes: 100, freeBytes: 50 }),
				load1: () => null,
			},
			() => 1_700_000_000_000,
		),
	);
	const sealer = {
		seal: async (plaintext: string) => ({ sealed: Buffer.from(plaintext).toString("base64") }),
		unseal: async (sealed: unknown) => Buffer.from((sealed as { sealed: string }).sealed, "base64").toString("utf8"),
	};
	const exporter = new OtelExporter({
		dataDir,
		meters,
		machineLabel: async () => "msr1",
		sealer,
		fetch: fetchImpl,
		now: () => 1_700_000_000_000,
	});
	cleanups.push(() => exporter.close());
	return { dataDir, exporter };
}

it("seals the collector header, never persists or returns it in plain text, and exports with it", async () => {
	const requests: { url: string; headers: Record<string, string>; body: string }[] = [];
	const { dataDir, exporter } = await tempExporter(async (url, init) => {
		requests.push({
			url: String(url),
			headers: init?.headers as Record<string, string>,
			body: String(init?.body),
		});
		return new Response("{}", { status: 200 });
	});

	const status = await exporter.configure(
		{ enabled: false, endpoint: "https://collector.example:4318", headerName: "Authorization", intervalSeconds: 60 },
		"Bearer top-secret-value",
	);
	assert.equal(status.hasHeaderValue, true);
	assert.doesNotMatch(JSON.stringify(status), /top-secret-value/);
	const persisted = await readFile(join(dataDir, "telemetry", "otel.json"), "utf8");
	assert.doesNotMatch(persisted, /top-secret-value/, "header value is sealed at rest");

	const tested = await exporter.testExport();
	assert.equal(tested.exportedBatches, 1);
	assert.equal(requests[0]?.url, "https://collector.example:4318/v1/metrics");
	assert.equal(requests[0]?.headers.Authorization, "Bearer top-secret-value");
	assert.match(requests[0]?.body ?? "", /system\.memory\.utilization/);
	assert.doesNotMatch(requests[0]?.body ?? "", /top-secret-value/);

	const cleared = await exporter.configure(
		{ enabled: false, endpoint: "https://collector.example:4318", headerName: "Authorization", intervalSeconds: 60 },
		undefined,
		true,
	);
	assert.equal(cleared.hasHeaderValue, false);
});

it("refuses oversized and non-2xx collector responses without echoing bodies", async () => {
	const { exporter } = await tempExporter(async () => new Response("x".repeat(70 * 1024), { status: 200 }));
	await exporter.configure({
		enabled: false,
		endpoint: "https://collector.example:4318",
		headerName: "",
		intervalSeconds: 60,
	});
	await assert.rejects(() => exporter.testExport(), /exceeded 64 KiB/);
	assert.equal((await exporter.status()).exportedBatches, 0);

	const { exporter: failing } = await tempExporter(async () => new Response("secret-echo-body", { status: 401 }));
	await failing.configure({
		enabled: false,
		endpoint: "https://collector.example:4318",
		headerName: "",
		intervalSeconds: 60,
	});
	await assert.rejects(
		() => failing.testExport(),
		(error: Error) => /HTTP 401/.test(error.message) && !error.message.includes("secret-echo-body"),
	);
});
