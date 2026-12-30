// Server facet for `rcarmo.telemetry`: serves the owner-only `TelemetryAdmin` configuration/status
// contract and `TelemetryHardware` demand-driven meters, contributes the Graphite / VictoriaMetrics
// remote exporter into `rcarmo.usage.exporters`, and runs the owner-configured OTLP exporter whose
// collector header value is sealed with pi.secrets and never leaves the server.

import { setTimeout as delay } from "node:timers/promises";
import {
	allow,
	BACKGROUND_CONTEXT,
	constant,
	contribute,
	defineFacet,
	deny,
	PluginError,
	plugin,
	type TableItem,
} from "@earendil-works/pi-roam/v1";
import { admitOwner, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { type Sealed, Secrets } from "@earendil-works/pi-roam/v1/server/secrets";
import type { UsageExporter } from "../usage/contract.server.ts";
import {
	DEFAULT_CARBON_PORT,
	DEFAULT_INTERVAL_MINUTES,
	DEFAULT_METRIC_PREFIX,
	DEFAULT_OTEL_CONFIG,
	DEFAULT_QUERY_PORT,
	type HardwareSnapshot,
	type OtelStatus,
	TelemetryAdmin,
	TelemetryHardware,
	type TelemetryStatus,
	TelemetryWorkerReader,
	WEEKLY_WINDOW_DAYS,
} from "./contract.ts";
import { DemandMeters, HardwareSampler } from "./hardware.ts";
import { OtelExporter, type SecretSealer } from "./otel.ts";
import { telemetryPlugin } from "./plugin.ts";
import { TokenTelemetryService } from "./service.ts";

// Bound by Chord registry name `"rcarmo.usage.exporters"` (v1) for loose coupling with `rcarmo.usage`.
const UsageExporters = plugin("rcarmo.usage").registry<
	readonly UsageExporter[],
	ReadonlyMap<string, TableItem<UsageExporter>>
>("exporters", { version: 1 });

const INITIAL_STATUS: TelemetryStatus = {
	config: {
		enabled: false,
		host: "",
		port: DEFAULT_CARBON_PORT,
		queryPort: DEFAULT_QUERY_PORT,
		prefix: DEFAULT_METRIC_PREFIX,
		instance: "piroam",
		intervalMinutes: DEFAULT_INTERVAL_MINUTES,
	},
	metricPrefix: `${DEFAULT_METRIC_PREFIX}.piroam.usage`,
	pendingSeries: 0,
	queuedBatches: 0,
	queuedBytes: 0,
	lastSuccess: null,
	lastError: null,
	droppedBatches: 0,
};

const INITIAL_OTEL_STATUS: OtelStatus = {
	config: DEFAULT_OTEL_CONFIG,
	hasHeaderValue: false,
	lastSuccess: null,
	lastError: null,
	exportedBatches: 0,
};

interface TelemetryBundle {
	readonly service: TokenTelemetryService;
	readonly meters: DemandMeters;
	readonly otel: OtelExporter;
}

type SecretsReference = {
	seal: (args: { value: Uint8Array }, ctx: typeof BACKGROUND_CONTEXT) => Promise<Sealed>;
	unseal: (args: { sealed: Sealed }, ctx: typeof BACKGROUND_CONTEXT) => Promise<Uint8Array>;
};

function secretSealer(secrets: SecretsReference): SecretSealer {
	return {
		seal: async (plaintext) => {
			const bytes = new TextEncoder().encode(plaintext);
			for (let attempt = 0; ; attempt++) {
				try {
					return await secrets.seal({ value: bytes }, BACKGROUND_CONTEXT);
				} catch (err) {
					// On a fresh Pi start, pi.secrets provisions its key asynchronously.
					if (err instanceof PluginError && err.code === "pi.secrets.key-missing" && attempt < 20) {
						await delay(50);
						continue;
					}
					throw err;
				}
			}
		},
		unseal: async (sealed) => {
			const raw = await secrets.unseal({ sealed: sealed as Sealed }, BACKGROUND_CONTEXT);
			try {
				return new TextDecoder().decode(raw);
			} finally {
				raw.fill(0);
			}
		},
	};
}

export default defineFacet((host) => {
	let bundle: TelemetryBundle | undefined;
	const statusCell = {
		current: INITIAL_STATUS,
		listeners: new Set<() => void>(),
	};
	const otelCell = {
		current: INITIAL_OTEL_STATUS,
		listeners: new Set<() => void>(),
	};

	const refreshWatchables = async () => {
		if (!bundle) return;
		statusCell.current = await bundle.service.status();
		for (const notify of statusCell.listeners) notify();
	};

	const refreshOtelWatchables = async () => {
		if (!bundle) return;
		otelCell.current = await bundle.otel.status();
		for (const notify of otelCell.listeners) notify();
	};

	const ensureBundle = (
		runtime: { readonly dataDir: string; readonly machine: { readonly hostname: string } },
		secrets: SecretsReference,
	): TelemetryBundle => {
		if (!bundle) {
			const service = new TokenTelemetryService({
				dataDir: runtime.dataDir,
				defaultInstance: runtime.machine.hostname,
				onChange: () => {
					void refreshWatchables().catch(() => {});
				},
			});
			const meters = new DemandMeters(new HardwareSampler());
			const otel = new OtelExporter({
				dataDir: runtime.dataDir,
				meters,
				machineLabel: async () => (await service.config()).instance,
				sealer: secretSealer(secrets),
				onChange: () => {
					void refreshOtelWatchables().catch(() => {});
				},
			});
			bundle = { service, meters, otel };
		}
		return bundle;
	};

	contribute(host, telemetryPlugin.id("service"), (self) => {
		const runtime = self.registry(ServerRuntime);
		const secrets = self.get(Secrets, {});

		const ensureService = (): TokenTelemetryService => ensureBundle(runtime.value, secrets).service;

		const exporter: UsageExporter = {
			id: "rcarmo.telemetry",
			status: async () => {
				const st = await ensureService().status();
				const hostStr = st.config.host.trim();
				return {
					configured: Boolean(hostStr),
					label: hostStr ? `${hostStr}:${st.config.queryPort}` : "Host not configured",
				};
			},
			subscribe: (listener) => {
				statusCell.listeners.add(listener);
				return () => {
					statusCell.listeners.delete(listener);
				};
			},
			recordDeltas: async (records) => {
				await ensureService().recordUsageDeltas(records);
			},
			queryRemote: async ({ scope, windowDays }) => {
				const svc = ensureService();
				const cfg = await svc.config();
				if (!cfg.host.trim()) return null;
				const weekly = await svc.queryWeekly(scope, windowDays);
				if (weekly.backend === "unconfigured") return null;
				const backendTitle = weekly.backend === "victoriametrics" ? "VictoriaMetrics" : "Graphite";
				return {
					scope,
					windowDays,
					source: weekly.backend,
					remoteAvailable: true,
					remoteConfigured: true,
					remoteLabel: `${backendTitle} · ${cfg.host}:${cfg.queryPort}`,
					targetLabel: weekly.targetLabel,
					startDate: weekly.startDate,
					endDate: weekly.endDate,
					generatedAt: weekly.generatedAt,
					observedFirst: weekly.observedFirst,
					observedLast: weekly.observedLast,
					days: weekly.days,
					series: weekly.series,
					instances: weekly.instances,
					totals: weekly.totals,
					cacheRebills: [],
				};
			},
		};

		self.contribute(UsageExporters, [exporter]);

		self.open(
			async () => {
				const active = ensureBundle(runtime.value, secrets);
				await active.service.start();
				await active.otel.start();
				await refreshWatchables();
				await refreshOtelWatchables();
				return active;
			},
			async (active) => {
				if (bundle === active) bundle = undefined;
				active.meters.close();
				await active.otel.close();
				await active.service.close();
			},
		);
	});

	host.serve(
		TelemetryAdmin,
		(_params, _principal, _admitted, self) => {
			const runtime = self.registry(ServerRuntime);
			const secrets = self.get(Secrets, {});
			const statusWatchable = self.writable(statusCell.current);
			const otelWatchable = self.writable(otelCell.current);
			const onUpdate = () => statusWatchable.set(statusCell.current);
			const onOtelUpdate = () => otelWatchable.set(otelCell.current);

			self.onLive(async (ctx) => {
				statusCell.listeners.add(onUpdate);
				otelCell.listeners.add(onOtelUpdate);
				statusWatchable.set(statusCell.current);
				otelWatchable.set(otelCell.current);
				// Load persisted OTel status for the settings page without starting any sampling.
				void refreshOtelWatchables().catch(() => {});
				try {
					await new Promise<void>((resolve) => {
						if (ctx.abortSignal?.aborted) {
							resolve();
							return;
						}
						ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
					});
				} finally {
					statusCell.listeners.delete(onUpdate);
					otelCell.listeners.delete(onOtelUpdate);
				}
			});

			const requireBundle = (): TelemetryBundle => ensureBundle(runtime.value, secrets);
			const requireService = (): TokenTelemetryService => requireBundle().service;

			return {
				status: self.derive([statusWatchable], ([value]) => value),
				otel: self.derive([otelWatchable], ([value]) => value),
				configure: async (next) => {
					const status = await requireService().configure(next);
					await refreshWatchables();
					return status;
				},
				test: async (draft) => {
					const queryBackend = await requireService().test(draft);
					return { ok: true, queryBackend };
				},
				flushNow: async () => {
					const svc = requireService();
					const flushedBatches = await svc.flush(true);
					const status = await svc.status();
					await refreshWatchables();
					return { flushedBatches, status };
				},
				discard: async ({ confirmed }) => {
					const status = await requireService().discard(confirmed);
					await refreshWatchables();
					return status;
				},
				configureOtel: async ({ config, headerValue, clearHeaderValue }) => {
					const status = await requireBundle().otel.configure(config, headerValue, clearHeaderValue);
					await refreshOtelWatchables();
					return status;
				},
				testOtel: async () => {
					const status = await requireBundle().otel.testExport();
					await refreshOtelWatchables();
					return { ok: true, status };
				},
				queryWeekly: async ({ scope, windowDays }) =>
					requireService().queryWeekly(scope, windowDays ?? WEEKLY_WINDOW_DAYS),
			};
		},
		{ admit: admitOwner },
	);

	host.serve(
		TelemetryWorkerReader,
		() => ({
			status: async () => (bundle ? bundle.service.status() : statusCell.current),
		}),
		{
			admit: (_params, principal) =>
				principal?.kind === "worker" || principal?.kind === "server"
					? constant(allow({}))
					: constant(deny("rcarmo.telemetry: worker reader only")),
		},
	);

	// Owner-only live meters: subscribing onLive is the demand signal — sampling starts with the
	// first viewer and stops when the last one leaves (zero idle polling).
	host.serve(
		TelemetryHardware,
		(_params, _principal, _admitted, self) => {
			const runtime = self.registry(ServerRuntime);
			const secrets = self.get(Secrets, {});
			const snapshotWatchable = self.writable<HardwareSnapshot | null>(null);

			self.onLive(async (ctx) => {
				const { meters } = ensureBundle(runtime.value, secrets);
				const unsubscribe = meters.subscribe((snapshot) => snapshotWatchable.set(snapshot));
				try {
					await new Promise<void>((resolve) => {
						if (ctx.abortSignal?.aborted) {
							resolve();
							return;
						}
						ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
					});
				} finally {
					unsubscribe();
				}
			});

			return {
				snapshot: self.derive([snapshotWatchable], ([value]) => value),
			};
		},
		{ admit: admitOwner },
	);
});
