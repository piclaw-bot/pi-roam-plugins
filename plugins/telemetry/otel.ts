// OpenTelemetry OTLP/HTTP JSON metrics export slice for `rcarmo.telemetry` (issue #6).
//
// Owner-configured endpoint only. The optional collector header value is sealed with pi.secrets
// on the server (injected sealer) and never returned over the wire contract or written in plain
// text. Exported attributes carry only the owner-chosen machine label plus mount/interface/sensor
// names — no hostname, process command lines, or user data. Responses are bounded and redirects
// are refused.

import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PluginError } from "@earendil-works/pi-roam/v1";
import {
	DEFAULT_OTEL_CONFIG,
	type HardwareSnapshot,
	type OtelConfig,
	type OtelStatus,
	parseOtelConfig,
} from "./contract.ts";
import type { DemandMeters } from "./hardware.ts";
import { telemetryPlugin } from "./plugin.ts";
import type { FetchLike } from "./query.ts";

/** Seals/unseals the collector header value; backed by pi.secrets in `server.ts`. */
export interface SecretSealer {
	seal(plaintext: string): Promise<unknown>;
	unseal(sealed: unknown): Promise<string>;
}

interface OtlpAttribute {
	readonly key: string;
	readonly value: { readonly stringValue: string };
}

interface OtlpDataPoint {
	readonly attributes: OtlpAttribute[];
	readonly timeUnixNano: string;
	readonly asDouble: number;
}

interface OtlpMetric {
	readonly name: string;
	readonly unit: string;
	readonly description: string;
	readonly gauge: { readonly dataPoints: OtlpDataPoint[] };
}

const MAX_RESPONSE_BYTES = 64 * 1024;
const EXPORT_TIMEOUT_MS = 5_000;

function attribute(key: string, value: string): OtlpAttribute {
	return { key, value: { stringValue: value } };
}

/** Builds an OTLP/HTTP JSON `ExportMetricsServiceRequest` from one hardware snapshot. */
export function buildOtlpMetrics(
	snapshot: HardwareSnapshot,
	options: { readonly machineLabel: string },
): { resourceMetrics: unknown[] } {
	const timeUnixNano = String(BigInt(Date.parse(snapshot.sampledAt)) * 1_000_000n);
	const metrics: OtlpMetric[] = [];
	const gauge = (
		name: string,
		unit: string,
		description: string,
		points: { value: number | null; attributes?: OtlpAttribute[] }[],
	) => {
		const dataPoints = points
			.filter((point): point is { value: number; attributes?: OtlpAttribute[] } => point.value !== null)
			.map((point) => ({ attributes: point.attributes ?? [], timeUnixNano, asDouble: point.value }));
		if (dataPoints.length > 0) metrics.push({ name, unit, description, gauge: { dataPoints } });
	};

	gauge("system.cpu.utilization", "1", "CPU utilisation ratio", [
		{ value: snapshot.cpuPercent === null ? null : snapshot.cpuPercent / 100 },
	]);
	gauge("system.memory.utilization", "1", "Memory utilisation ratio", [{ value: snapshot.memory.percent / 100 }]);
	gauge("system.memory.usage", "By", "Memory in use", [
		{ value: snapshot.memory.usedBytes, attributes: [attribute("state", "used")] },
	]);
	gauge(
		"system.filesystem.utilization",
		"1",
		"Filesystem utilisation ratio",
		snapshot.disks.map((disk) => ({
			value: disk.percent / 100,
			attributes: [attribute("mountpoint", disk.mount)],
		})),
	);
	gauge(
		"system.filesystem.free",
		"By",
		"Filesystem free space",
		snapshot.disks.map((disk) => ({
			value: disk.freeBytes,
			attributes: [attribute("mountpoint", disk.mount)],
		})),
	);
	if (snapshot.pressure) {
		const points: { value: number; attributes: OtlpAttribute[] }[] = [];
		for (const resource of ["cpu", "memory", "io"] as const) {
			const reading = snapshot.pressure[resource];
			if (!reading) continue;
			points.push({
				value: reading.someAvg10 / 100,
				attributes: [attribute("resource", resource), attribute("kind", "some")],
			});
			points.push({
				value: reading.fullAvg10 / 100,
				attributes: [attribute("resource", resource), attribute("kind", "full")],
			});
		}
		gauge("piroam.pressure.avg10", "1", "Pressure stall avg10 ratio", points);
	}
	gauge(
		"piroam.network.receive.rate",
		"By/s",
		"Network receive rate",
		snapshot.network.map((iface) => ({
			value: iface.rxBytesPerSec,
			attributes: [attribute("device", iface.name)],
		})),
	);
	gauge(
		"piroam.network.transmit.rate",
		"By/s",
		"Network transmit rate",
		snapshot.network.map((iface) => ({
			value: iface.txBytesPerSec,
			attributes: [attribute("device", iface.name)],
		})),
	);
	gauge(
		"hw.temperature",
		"Cel",
		"Hardware temperature",
		snapshot.temperatures.map((temp) => ({
			value: temp.celsius,
			attributes: [attribute("sensor", temp.label)],
		})),
	);
	gauge(
		"piroam.accelerator.utilization",
		"1",
		"Accelerator utilisation ratio",
		snapshot.accelerators.map((accel) => ({
			value: accel.percent === null ? null : accel.percent / 100,
			attributes: [attribute("device", accel.label), attribute("kind", accel.kind)],
		})),
	);

	return {
		resourceMetrics: [
			{
				resource: {
					attributes: [
						attribute("service.name", "rcarmo.telemetry"),
						attribute("piroam.machine", options.machineLabel),
					],
				},
				scopeMetrics: [{ scope: { name: "rcarmo.telemetry", version: "0.4.0" }, metrics }],
			},
		],
	};
}

/** Appends `/v1/metrics` unless the owner already gave the full metrics path. */
export function otlpMetricsUrl(endpoint: string): string {
	return endpoint.endsWith("/v1/metrics") ? endpoint : `${endpoint}/v1/metrics`;
}

export interface OtelExporterOptions {
	readonly dataDir: string;
	readonly meters: DemandMeters;
	/** Owner-chosen machine label (telemetry instance name); never the hostname. */
	readonly machineLabel: () => Promise<string>;
	readonly sealer?: SecretSealer | undefined;
	readonly fetch?: FetchLike;
	readonly now?: () => number;
	readonly onChange?: () => void;
}

interface PersistedOtel {
	readonly config: OtelConfig;
	readonly sealedHeader: unknown | null;
}

/**
 * Periodic OTLP exporter. Sampling happens only while export is enabled (exporter-active demand)
 * or for a single owner-triggered test export; there is no idle polling when disabled.
 */
export class OtelExporter {
	readonly #path: string;
	readonly #meters: DemandMeters;
	readonly #machineLabel: () => Promise<string>;
	readonly #sealer: SecretSealer | undefined;
	readonly #fetch: FetchLike;
	readonly #now: () => number;
	readonly #onChange: (() => void) | undefined;
	#persisted: PersistedOtel = { config: DEFAULT_OTEL_CONFIG, sealedHeader: null };
	#loaded: Promise<void> | undefined;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#lastSuccess: string | null = null;
	#lastError: string | null = null;
	#exportedBatches = 0;
	#closed = false;

	constructor(options: OtelExporterOptions) {
		this.#path = join(options.dataDir, "telemetry", "otel.json");
		this.#meters = options.meters;
		this.#machineLabel = options.machineLabel;
		this.#sealer = options.sealer;
		this.#fetch = options.fetch ?? fetch;
		this.#now = options.now ?? Date.now;
		this.#onChange = options.onChange;
	}

	async #load(): Promise<void> {
		this.#loaded ??= (async () => {
			try {
				const raw = JSON.parse(await readFile(this.#path, "utf8")) as Partial<PersistedOtel>;
				this.#persisted = {
					config: parseOtelConfig(raw.config ?? DEFAULT_OTEL_CONFIG),
					sealedHeader: raw.sealedHeader ?? null,
				};
			} catch (error) {
				if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
					this.#lastError = error instanceof Error ? error.message : String(error);
				}
				this.#persisted = { config: DEFAULT_OTEL_CONFIG, sealedHeader: null };
			}
		})();
		await this.#loaded;
	}

	async #persist(): Promise<void> {
		await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 });
		const tmp = `${this.#path}.${process.pid}.${this.#now()}.tmp`;
		await writeFile(tmp, `${JSON.stringify(this.#persisted, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
		await chmod(tmp, 0o600).catch(() => {});
		await rename(tmp, this.#path);
	}

	async status(): Promise<OtelStatus> {
		await this.#load();
		return {
			config: { ...this.#persisted.config },
			hasHeaderValue: this.#persisted.sealedHeader !== null,
			lastSuccess: this.#lastSuccess,
			lastError: this.#lastError,
			exportedBatches: this.#exportedBatches,
		};
	}

	async configure(input: unknown, headerValue?: string, clearHeaderValue?: boolean): Promise<OtelStatus> {
		await this.#load();
		const config = parseOtelConfig(input);
		let sealedHeader = this.#persisted.sealedHeader;
		if (clearHeaderValue) sealedHeader = null;
		if (headerValue !== undefined && headerValue.length > 0) {
			if (!config.headerName) {
				throw new PluginError(
					telemetryPlugin.id("otel-header-name-required"),
					"Name the collector header before saving its value.",
				);
			}
			if (!this.#sealer) {
				throw new PluginError(
					telemetryPlugin.id("otel-secrets-unavailable"),
					"pi.secrets is unavailable, so the collector header value cannot be stored safely.",
				);
			}
			sealedHeader = await this.#sealer.seal(headerValue);
		}
		this.#persisted = { config, sealedHeader };
		await this.#persist();
		this.#schedule();
		this.#onChange?.();
		return this.status();
	}

	/** One owner-triggered export against the saved endpoint (works while periodic export is off). */
	async testExport(): Promise<OtelStatus> {
		await this.#load();
		if (!this.#persisted.config.endpoint) {
			throw new PluginError(
				telemetryPlugin.id("otel-endpoint-required"),
				"Save an OTLP endpoint before sending a test export.",
			);
		}
		await this.#exportOnce();
		return this.status();
	}

	async #exportOnce(): Promise<void> {
		const { config, sealedHeader } = this.#persisted;
		const snapshot = await this.#meters.sampleOnce();
		const payload = buildOtlpMetrics(snapshot, { machineLabel: await this.#machineLabel() });
		const headers: Record<string, string> = { "content-type": "application/json" };
		if (config.headerName && sealedHeader !== null) {
			if (!this.#sealer) {
				throw new PluginError(
					telemetryPlugin.id("otel-secrets-unavailable"),
					"pi.secrets is unavailable, so the collector header cannot be read.",
				);
			}
			headers[config.headerName] = await this.#sealer.unseal(sealedHeader);
		}
		try {
			const response = await this.#fetch(otlpMetricsUrl(config.endpoint), {
				method: "POST",
				headers,
				body: JSON.stringify(payload),
				redirect: "error",
				signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS),
			});
			// Bounded drain: never buffer an unbounded collector response.
			const declared = Number(response.headers.get("content-length") ?? 0);
			if (declared > MAX_RESPONSE_BYTES) {
				await response.body?.cancel().catch(() => {});
				throw new Error("OTLP collector response exceeded 64 KiB.");
			}
			const text = await response.text();
			if (text.length > MAX_RESPONSE_BYTES) throw new Error("OTLP collector response exceeded 64 KiB.");
			if (!response.ok) throw new Error(`OTLP collector refused the export (HTTP ${response.status}).`);
		} catch (error) {
			this.#lastError = error instanceof Error ? error.message : String(error);
			this.#onChange?.();
			throw error instanceof PluginError
				? error
				: new PluginError(telemetryPlugin.id("otel-export-failed"), this.#lastError);
		}
		this.#exportedBatches += 1;
		this.#lastSuccess = new Date(this.#now()).toISOString();
		this.#lastError = null;
		this.#onChange?.();
	}

	#schedule(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		if (this.#closed || !this.#persisted.config.enabled) return;
		this.#timer = setTimeout(() => {
			void this.#exportOnce()
				.catch(() => {})
				.finally(() => this.#schedule());
		}, this.#persisted.config.intervalSeconds * 1000);
		this.#timer.unref?.();
	}

	async start(): Promise<void> {
		await this.#load();
		this.#schedule();
	}

	async close(): Promise<void> {
		this.#closed = true;
		clearTimeout(this.#timer);
		this.#timer = undefined;
	}
}
