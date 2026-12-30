// Web facet for `rcarmo.telemetry`: provides `Your preferences -> Telemetry` for configuring
// remote Carbon TCP shipping, VictoriaMetrics / Graphite multi-instance queries in `rcarmo.usage`,
// and OpenTelemetry export, plus the owner-only Hardware meters session pane. Holding the pane
// open is the demand signal that starts server sampling; closing it stops sampling.

import { Button, Field, Input, Stack } from "@earendil-works/elanor-react";
import { type Context, contribute, defineFacet, type SessionId, Translations } from "@earendil-works/pi-roam/v1";
import {
	CheckRow,
	type Command,
	ConfirmSheet,
	command,
	ErrorLine,
	type Held,
	pageHold,
	RowHeading,
	RowList,
	RowNote,
	SettingsIcon,
	useAction,
	useCommand,
	useEvents,
	useHeld,
	useMe,
	useMessages,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { MeModalRoute } from "@earendil-works/pi-roam/v1/web/chrome";
import { useSessionTabs } from "@earendil-works/pi-roam/v1/web/coding";
import { openModalRoute } from "@earendil-works/pi-roam/v1/web/kit";
import { preferenceSection } from "@earendil-works/pi-roam/v1/web/preferences";
import {
	type SessionPart,
	SessionParts,
	type SideCommandsProps,
	type SidePartProps,
	sidePart,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import { closableSidePaneIds } from "../../shared/pane-close/pane-close.ts";
import {
	DEFAULT_CARBON_PORT,
	DEFAULT_INTERVAL_MINUTES,
	DEFAULT_METRIC_PREFIX,
	DEFAULT_OTEL_INTERVAL_SECONDS,
	DEFAULT_QUERY_PORT,
	type HardwareSnapshot,
	type OtelStatus,
	TelemetryAdmin,
	type TelemetryConfig,
	TelemetryHardware,
	TelemetryPaneClose,
	type TelemetryStatus,
	telemetryMetricPrefix,
} from "./contract.ts";
import { HardwarePaneToken } from "./contract.web.ts";
import { TelemetryIcon } from "./icon.tsx";
import { messages } from "./messages.ts";
import { telemetryPlugin } from "./plugin.ts";
import styles from "./telemetry.module.css";

export { TelemetryIcon } from "./icon.tsx";

const STATUS_READ = ["status", "otel"] as const;
const SNAPSHOT_READ = ["snapshot"] as const;
const CLOSE_READ = [] as const;
const dateFmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });
const intFmt = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });

export const OpenTelemetryCommand: Command = {
	id: telemetryPlugin.id("open-settings"),
	title: messages.message("commandOpenSettings"),
	icon: SettingsIcon,
};

export const OpenHardwareCommand: Command = {
	id: telemetryPlugin.id("open-pane"),
	title: messages.message("commandOpenHardware"),
	icon: TelemetryIcon,
};

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${intFmt.format(bytes)} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function HardwareSessionCommands({ open }: SideCommandsProps<undefined>) {
	useCommand(OpenHardwareCommand, () => open());
	return null;
}

const HARDWARE_PARTS: readonly SessionPart[] = [
	sidePart({
		token: HardwarePaneToken,
		title: messages.message("paneTitle"),
		icon: TelemetryIcon,
		component: HardwarePane,
		tabName: HardwarePaneCloseWatcher,
		route: { parse: () => ({ value: undefined, inner: [] }), format: () => [] },
		opens: "menu",
		commands: HardwareSessionCommands,
	}),
];

export default defineFacet((host, self) => {
	self.contribute(Translations, messages.translations);

	contribute(host, telemetryPlugin.id("session-parts"), (contribSelf) => {
		contribSelf.contribute(SessionParts, HARDWARE_PARTS);
	});

	const TelemetryPageHold = () => <TelemetryCommandFollower />;
	pageHold(self, TelemetryPageHold);
	command(self, OpenTelemetryCommand);
	command(self, OpenHardwareCommand);

	preferenceSection(self, {
		name: "telemetry",
		title: messages.message("sectionTitle"),
		icon: TelemetryIcon,
		component: TelemetryPreferenceSection,
	});
});

function TelemetryCommandFollower() {
	const me = useMe();
	const signedIn = me?.kind === "person";
	useCommand(OpenTelemetryCommand, signedIn ? () => openModalRoute(MeModalRoute, ["telemetry"]) : undefined);
	return null;
}

export function TelemetryPreferenceSection() {
	const { t } = useMessages(messages);
	const me = useMe();
	const isOwner = me?.kind === "person" && me.owner;
	const hold = useHeld(TelemetryAdmin, isOwner ? {} : undefined, STATUS_READ);

	if (!isOwner || hold.kind === "unavailable") {
		return (
			<div className={styles.section} data-telemetry-settings="readonly">
				<RowNote>{t("ownerOnly")}</RowNote>
			</div>
		);
	}

	if (hold.kind === "loading") {
		return (
			<div className={styles.section} data-telemetry-settings="loading">
				<LoadingStatus label={t("loadingSettings")} />
				<RowNote>{t("sectionNote")}</RowNote>
			</div>
		);
	}

	if (hold.kind === "failed") {
		return (
			<div className={styles.section} data-telemetry-settings="failed">
				<ErrorLine text={hold.error} />
			</div>
		);
	}

	return <TelemetryPreferenceForm held={hold.held} otel={hold.held.data.otel} status={hold.held.data.status} />;
}

function TelemetryPreferenceForm({
	held,
	otel,
	status,
}: {
	readonly held: Held<typeof TelemetryAdmin, typeof STATUS_READ>;
	readonly otel: OtelStatus;
	readonly status: TelemetryStatus;
}) {
	const { t } = useMessages(messages);
	const saveAction = useAction();
	const testAction = useAction();
	const flushAction = useAction();
	const [discarding, setDiscarding] = useState(false);
	const statusHeading = useRef<HTMLSpanElement>(null);

	const [enabled, setEnabled] = useState(status.config.enabled);
	const [host, setHost] = useState(status.config.host);
	const [port, setPort] = useState(String(status.config.port || DEFAULT_CARBON_PORT));
	const [queryPort, setQueryPort] = useState(String(status.config.queryPort || DEFAULT_QUERY_PORT));
	const [prefix, setPrefix] = useState(status.config.prefix || DEFAULT_METRIC_PREFIX);
	const [instance, setInstance] = useState(status.config.instance);
	const [intervalMinutes, setIntervalMinutes] = useState(
		String(status.config.intervalMinutes || DEFAULT_INTERVAL_MINUTES),
	);
	const [dirty, setDirty] = useState(false);
	const [confirmingDiscard, setConfirmingDiscard] = useState(false);
	const [notice, setNotice] = useState<string | null>(null);

	useEffect(() => {
		if (dirty) return;
		setEnabled(status.config.enabled);
		setHost(status.config.host);
		setPort(String(status.config.port));
		setQueryPort(String(status.config.queryPort));
		setPrefix(status.config.prefix);
		setInstance(status.config.instance);
		setIntervalMinutes(String(status.config.intervalMinutes));
	}, [dirty, status.config]);

	const draftConfig = (): TelemetryConfig => ({
		enabled,
		host: host.trim(),
		port: Number(port),
		queryPort: Number(queryPort),
		prefix: prefix.trim(),
		instance: instance.trim(),
		intervalMinutes: Number(intervalMinutes),
	});

	const previewPrefix = `${telemetryMetricPrefix({
		prefix: prefix.trim() || DEFAULT_METRIC_PREFIX,
		instance: instance.trim() || "piroam",
	})}.<provider>.<model>`;

	const busy = saveAction.pending || testAction.pending || flushAction.pending || discarding;
	const hasQueuedWork = status.pendingSeries > 0 || status.queuedBatches > 0;

	const handleSave = (event: FormEvent) => {
		event.preventDefault();
		if (busy || confirmingDiscard) return;
		setNotice(null);
		void saveAction.run(async (ctx) => {
			await held.plain.configure(draftConfig(), ctx);
			setDirty(false);
			setNotice(t("savedNotice"));
		});
	};

	const handleTest = () => {
		setNotice(null);
		void testAction.run(async (ctx) => {
			const res = await held.plain.test(draftConfig(), ctx);
			setNotice(res.queryBackend === "graphite" ? t("testedGraphiteNotice") : t("testedVmNotice"));
		});
	};

	const handleFlush = () => {
		setNotice(null);
		void flushAction.run(async (ctx) => {
			const res = await held.plain.flushNow({}, ctx);
			setNotice(res.flushedBatches > 0 ? t("flushedNotice") : t("flushedEmptyNotice"));
		});
	};

	const handleDiscard = async (ctx: Context) => {
		if (!hasQueuedWork) return;
		setDiscarding(true);
		try {
			await held.plain.discard({ confirmed: true }, ctx);
			if (!ctx.abortSignal?.aborted) setNotice(t("discardedNotice"));
		} finally {
			setDiscarding(false);
		}
	};

	const closeDiscard = () => {
		setConfirmingDiscard(false);
		// Let the sheet restore focus unless its trigger has disappeared or is still disabled.
		if (!hasQueuedWork || discarding) requestAnimationFrame(() => statusHeading.current?.focus());
	};

	const activeError = saveAction.error ?? testAction.error ?? flushAction.error;

	const form = (
		<form className={styles.section} data-telemetry-settings="ready" onSubmit={handleSave}>
			<RowNote>{t("sectionNote")}</RowNote>

			<RowList>
				<CheckRow
					checked={enabled}
					data={{ "data-telemetry-enable-checkbox": "" }}
					description={t("enableNote")}
					disabled={busy}
					label={t("enableLabel")}
					onChange={(next) => {
						setEnabled(next);
						setDirty(true);
						setNotice(null);
					}}
				/>
			</RowList>

			<div className={styles.formGrid}>
				<Field.Root className={styles.fieldWide} disabled={busy}>
					<Field.Label>{t("hostLabel")}</Field.Label>
					<Input
						autoComplete="off"
						maxLength={253}
						name="host"
						onValueChange={(next) => {
							setHost(next);
							setDirty(true);
							setNotice(null);
						}}
						placeholder={t("hostPlaceholder")}
						type="text"
						value={host}
					/>
				</Field.Root>

				{/* Elanor Input is text-only; Field.Control keeps native numeric validation. */}
				<Field.Root disabled={busy}>
					<Field.Label>{t("portLabel")}</Field.Label>
					<Field.Control
						className={styles.numberInput}
						max={65535}
						min={1}
						name="port"
						onValueChange={(next) => {
							setPort(next);
							setDirty(true);
							setNotice(null);
						}}
						required
						type="number"
						value={port}
					/>
				</Field.Root>

				<Field.Root disabled={busy}>
					<Field.Label>{t("queryPortLabel")}</Field.Label>
					<Field.Control
						className={styles.numberInput}
						max={65535}
						min={1}
						name="queryPort"
						onValueChange={(next) => {
							setQueryPort(next);
							setDirty(true);
							setNotice(null);
						}}
						required
						type="number"
						value={queryPort}
					/>
				</Field.Root>

				<Field.Root disabled={busy}>
					<Field.Label>{t("intervalLabel")}</Field.Label>
					<Field.Control
						className={styles.numberInput}
						max={60}
						min={1}
						name="intervalMinutes"
						onValueChange={(next) => {
							setIntervalMinutes(next);
							setDirty(true);
							setNotice(null);
						}}
						required
						type="number"
						value={intervalMinutes}
					/>
				</Field.Root>

				<Field.Root disabled={busy}>
					<Field.Label>{t("prefixLabel")}</Field.Label>
					<Input
						autoComplete="off"
						maxLength={64}
						name="prefix"
						onValueChange={(next) => {
							setPrefix(next);
							setDirty(true);
							setNotice(null);
						}}
						required
						type="text"
						value={prefix}
					/>
				</Field.Root>

				<Field.Root disabled={busy}>
					<Field.Label>{t("instanceLabel")}</Field.Label>
					<Input
						autoComplete="off"
						maxLength={80}
						name="instance"
						onValueChange={(next) => {
							setInstance(next);
							setDirty(true);
							setNotice(null);
						}}
						required
						type="text"
						value={instance}
					/>
				</Field.Root>
			</div>

			<div className={styles.previewBox}>
				<span className={styles.label}>{t("previewLabel")}</span>
				<code className={styles.codePath} data-telemetry-preview="">
					{previewPrefix}
				</code>
			</div>

			<RowNote>{t("securityNote")}</RowNote>

			{activeError ? <ErrorLine text={activeError} /> : null}
			{status.lastError && !activeError ? <ErrorLine text={status.lastError} /> : null}
			{notice ? (
				<output className={styles.notice} data-telemetry-notice="">
					{notice}
				</output>
			) : null}

			<div className={styles.buttonRow}>
				<span data-telemetry-save="" style={{ display: "contents" }}>
					<Button disabled={busy} hierarchy="primary" pending={saveAction.pending} type="submit">
						{t("saveAction")}
					</Button>
				</span>
				<span data-telemetry-test="" style={{ display: "contents" }}>
					<Button
						disabled={busy}
						hierarchy="secondary"
						onClick={handleTest}
						pending={testAction.pending}
						type="button"
					>
						{t("testAction")}
					</Button>
				</span>
				<span data-telemetry-flush="" style={{ display: "contents" }}>
					<Button
						disabled={busy || !status.config.host}
						hierarchy="secondary"
						onClick={handleFlush}
						pending={flushAction.pending}
						type="button"
					>
						{t("flushAction")}
					</Button>
				</span>
			</div>

			<Stack gap="xSmall">
				<RowHeading>
					<span ref={statusHeading} tabIndex={-1}>
						{t("statusHeading")}
					</span>
				</RowHeading>
				<RowList>
					<ValueRow
						label={t("stateLabel")}
						value={status.config.enabled ? t("statusEnabled") : t("statusDisabled")}
					/>
					<ValueRow label={t("pendingSeriesLabel")} value={intFmt.format(status.pendingSeries)} />
					<ValueRow
						label={t("queuedBatchesLabel")}
						value={`${intFmt.format(status.queuedBatches)} (${formatBytes(status.queuedBytes)})`}
					/>
					<ValueRow label={t("droppedBatchesLabel")} value={intFmt.format(status.droppedBatches)} />
					<ValueRow
						label={t("lastDeliveryLabel")}
						value={status.lastSuccess ? dateFmt.format(new Date(status.lastSuccess)) : t("lastDeliveryNever")}
					/>
				</RowList>
				<RowNote>{t("retentionNote")}</RowNote>
			</Stack>

			{hasQueuedWork ? (
				<div className={styles.buttonRow}>
					<span data-telemetry-discard="" style={{ display: "contents" }}>
						<Button
							aria-haspopup="dialog"
							disabled={busy}
							hierarchy="secondary"
							onClick={() => setConfirmingDiscard(true)}
							semantic="negative"
							type="button"
						>
							{t("discardAction")}
						</Button>
					</span>
				</div>
			) : null}
		</form>
	);

	return (
		<>
			{form}
			<OtelPreferenceForm held={held} otel={otel} />
			{confirmingDiscard ? (
				<ConfirmSheet
					act={t("confirmDiscardAction")}
					onClose={closeDiscard}
					onConfirm={handleDiscard}
					text={t("discardConsequence")}
					title={t("discardQuestion")}
				/>
			) : null}
		</>
	);
}

// --- Hardware meters pane -------------------------------------------------------------------
// Owner-only. Holding this pane open subscribes to TelemetryHardware on the server, which is the
// demand signal for 2s sampling; unmounting/closing stops it. Unavailable sensors are labelled,
// never estimated.

function HardwarePaneCloseWatcher({ session }: { readonly session: SessionId }) {
	const tabs = useSessionTabs();
	const hold = useHeld(TelemetryPaneClose, tabs ? { session } : undefined, CLOSE_READ);
	const read = hold.kind === "ready" ? hold.held.can.read : undefined;
	useEvents(read?.requested, () => {
		if (!tabs) return;
		const ids = closableSidePaneIds(tabs.views, HardwarePaneToken.part);
		if (ids.length > 0) tabs.close(ids);
	});
	return null;
}

function formatGiB(bytes: number): string {
	return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}

function formatRate(bytesPerSec: number | null): string {
	if (bytesPerSec === null) return "…";
	if (bytesPerSec < 1024) return `${bytesPerSec.toFixed(0)} B/s`;
	if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(1)} KiB/s`;
	return `${(bytesPerSec / (1024 * 1024)).toFixed(2)} MiB/s`;
}

function Sparkline({ values, label }: { readonly values: readonly (number | null)[]; readonly label: string }) {
	const points = values
		.map((value, index) =>
			value === null ? null : `${(index / Math.max(1, values.length - 1)) * 100},${24 - (value / 100) * 22 - 1}`,
		)
		.filter((point): point is string => point !== null)
		.join(" ");
	if (!points) return null;
	return (
		<svg aria-label={label} className={styles.sparkline} preserveAspectRatio="none" role="img" viewBox="0 0 100 24">
			<polyline
				fill="none"
				points={points}
				stroke="currentColor"
				strokeWidth="1.5"
				vectorEffect="non-scaling-stroke"
			/>
		</svg>
	);
}

function MeterBar({
	label,
	percent,
	valueText,
	values,
}: {
	readonly label: string;
	readonly percent: number | null;
	readonly valueText: string;
	readonly values?: readonly (number | null)[];
}) {
	return (
		<div className={styles.meter} data-telemetry-meter={label}>
			<div className={styles.meterHead}>
				<span className={styles.label}>{label}</span>
				<span className={styles.meterValue}>{valueText}</span>
			</div>
			{values ? <Sparkline label={label} values={values} /> : null}
			<meter aria-label={label} className={styles.bar} max={100} min={0} value={percent ?? 0} />
		</div>
	);
}

export function HardwarePane(_props?: Partial<SidePartProps<undefined>>) {
	const { t } = useMessages(messages);
	const me = useMe();
	const isOwner = me?.kind === "person" && me.owner;
	const hold = useHeld(TelemetryHardware, isOwner ? {} : undefined, SNAPSHOT_READ);

	if (!isOwner || hold.kind === "unavailable") {
		return (
			<div className={styles.pane} data-telemetry-hardware="readonly">
				<RowNote>{t("hardwareOwnerOnly")}</RowNote>
			</div>
		);
	}
	const snapshot = hold.kind === "ready" ? hold.held.data.snapshot : null;
	if (hold.kind === "loading" || (hold.kind === "ready" && snapshot === null)) {
		return (
			<div className={styles.pane} data-telemetry-hardware="loading">
				<LoadingStatus label={t("hardwareLoading")} />
			</div>
		);
	}
	if (hold.kind === "failed") {
		return (
			<div className={styles.pane} data-telemetry-hardware="failed">
				<ErrorLine text={hold.error} />
			</div>
		);
	}
	return snapshot === null ? null : <HardwareMeters snapshot={snapshot} />;
}

function HardwareMeters({ snapshot }: { readonly snapshot: HardwareSnapshot }) {
	const { t } = useMessages(messages);
	const percentText = (value: number | null) => (value === null ? t("warmingUp") : `${value.toFixed(0)}%`);
	const pressureRows = snapshot.pressure
		? ([
				[t("pressureCpu"), snapshot.pressure.cpu],
				[t("pressureMemory"), snapshot.pressure.memory],
				[t("pressureIo"), snapshot.pressure.io],
			] as const)
		: [];
	return (
		<section aria-label={t("paneTitle")} className={styles.pane} data-telemetry-hardware="ready">
			<RowHeading>{snapshot.machineLabel}</RowHeading>
			<div className={styles.meterGrid}>
				<MeterBar
					label={t("cpuLabel")}
					percent={snapshot.cpuPercent}
					valueText={`${percentText(snapshot.cpuPercent)}${snapshot.load1 === null ? "" : ` · ${t("loadLabel")} ${snapshot.load1.toFixed(2)}`}`}
					values={snapshot.history.map((point) => point.cpuPercent)}
				/>
				<MeterBar
					label={t("memoryLabel")}
					percent={snapshot.memory.percent}
					valueText={`${percentText(snapshot.memory.percent)} · ${formatGiB(snapshot.memory.usedBytes)} / ${formatGiB(snapshot.memory.totalBytes)}`}
					values={snapshot.history.map((point) => point.memoryPercent)}
				/>
				{snapshot.disks.map((disk) => (
					<MeterBar
						key={disk.mount}
						label={`${t("diskLabel")} ${disk.mount}`}
						percent={disk.percent}
						valueText={`${percentText(disk.percent)} · ${formatGiB(disk.freeBytes)} ${t("freeLabel")}`}
					/>
				))}
				{snapshot.accelerators.map((accel) => (
					<MeterBar
						key={accel.label}
						label={accel.label}
						percent={accel.percent}
						valueText={accel.percent === null ? t("sensorUnavailable") : percentText(accel.percent)}
					/>
				))}
			</div>
			{pressureRows.length > 0 ? (
				<Stack gap="xSmall">
					<RowHeading>{t("pressureLabel")}</RowHeading>
					<RowList>
						{pressureRows.map(([label, reading]) => (
							<ValueRow
								key={label}
								label={label}
								value={
									reading === null
										? t("sensorUnavailable")
										: `${reading.someAvg10.toFixed(1)}% / ${reading.fullAvg10.toFixed(1)}%`
								}
							/>
						))}
					</RowList>
				</Stack>
			) : null}
			{snapshot.network.length > 0 ? (
				<Stack gap="xSmall">
					<RowHeading>{t("networkLabel")}</RowHeading>
					<RowList>
						{snapshot.network.map((iface) => (
							<ValueRow
								key={iface.name}
								label={iface.name}
								value={`↓ ${formatRate(iface.rxBytesPerSec)} · ↑ ${formatRate(iface.txBytesPerSec)}`}
							/>
						))}
					</RowList>
				</Stack>
			) : null}
			{snapshot.temperatures.length > 0 ? (
				<Stack gap="xSmall">
					<RowHeading>{t("temperatureLabel")}</RowHeading>
					<RowList>
						{snapshot.temperatures.map((temp) => (
							<ValueRow key={temp.label} label={temp.label} value={`${temp.celsius.toFixed(1)} °C`} />
						))}
					</RowList>
				</Stack>
			) : null}
			{snapshot.unavailable.length > 0 ? (
				<RowNote data-telemetry-unavailable="">
					{t("unavailableLabel")}: {snapshot.unavailable.join(", ")}
				</RowNote>
			) : null}
		</section>
	);
}

// --- OpenTelemetry settings -----------------------------------------------------------------
// Owner-only (inside TelemetryAdmin). The header value is write-only: blank keeps the sealed
// value, and it is never read back into the page.

function OtelPreferenceForm({
	held,
	otel,
}: {
	readonly held: Held<typeof TelemetryAdmin, typeof STATUS_READ>;
	readonly otel: OtelStatus;
}) {
	const { t } = useMessages(messages);
	const saveAction = useAction();
	const testAction = useAction();
	const [enabled, setEnabled] = useState(otel.config.enabled);
	const [endpoint, setEndpoint] = useState(otel.config.endpoint);
	const [headerName, setHeaderName] = useState(otel.config.headerName);
	const [headerValue, setHeaderValue] = useState("");
	const [clearHeader, setClearHeader] = useState(false);
	const [intervalSeconds, setIntervalSeconds] = useState(
		String(otel.config.intervalSeconds || DEFAULT_OTEL_INTERVAL_SECONDS),
	);
	const [dirty, setDirty] = useState(false);
	const [notice, setNotice] = useState<string | null>(null);

	useEffect(() => {
		if (dirty) return;
		setEnabled(otel.config.enabled);
		setEndpoint(otel.config.endpoint);
		setHeaderName(otel.config.headerName);
		setIntervalSeconds(String(otel.config.intervalSeconds));
	}, [dirty, otel.config]);

	const busy = saveAction.pending || testAction.pending;
	const markDirty = () => {
		setDirty(true);
		setNotice(null);
	};

	const handleSave = (event: FormEvent) => {
		event.preventDefault();
		if (busy) return;
		setNotice(null);
		void saveAction.run(async (ctx) => {
			await held.plain.configureOtel(
				{
					config: {
						enabled,
						endpoint: endpoint.trim(),
						headerName: headerName.trim(),
						intervalSeconds: Number(intervalSeconds),
					},
					...(headerValue ? { headerValue } : {}),
					...(clearHeader ? { clearHeaderValue: true } : {}),
				},
				ctx,
			);
			setHeaderValue("");
			setClearHeader(false);
			setDirty(false);
			setNotice(t("otelSavedNotice"));
		});
	};

	const handleTest = () => {
		setNotice(null);
		void testAction.run(async (ctx) => {
			await held.plain.testOtel({}, ctx);
			setNotice(t("otelTestedNotice"));
		});
	};

	const activeError = saveAction.error ?? testAction.error;

	return (
		<form className={styles.section} data-telemetry-otel="ready" onSubmit={handleSave}>
			<RowHeading>{t("otelHeading")}</RowHeading>
			<RowNote>{t("otelNote")}</RowNote>
			<RowList>
				<CheckRow
					checked={enabled}
					data={{ "data-telemetry-otel-enable-checkbox": "" }}
					description={t("otelEnableNote")}
					disabled={busy}
					label={t("otelEnableLabel")}
					onChange={(next) => {
						setEnabled(next);
						markDirty();
					}}
				/>
			</RowList>
			<div className={styles.formGrid}>
				<Field.Root className={styles.fieldWide} disabled={busy}>
					<Field.Label>{t("otelEndpointLabel")}</Field.Label>
					<Input
						autoComplete="off"
						maxLength={500}
						name="otelEndpoint"
						onValueChange={(next) => {
							setEndpoint(next);
							markDirty();
						}}
						placeholder={t("otelEndpointPlaceholder")}
						type="text"
						value={endpoint}
					/>
				</Field.Root>
				<Field.Root disabled={busy}>
					<Field.Label>{t("otelHeaderNameLabel")}</Field.Label>
					<Input
						autoComplete="off"
						maxLength={64}
						name="otelHeaderName"
						onValueChange={(next) => {
							setHeaderName(next);
							markDirty();
						}}
						placeholder={t("otelHeaderNamePlaceholder")}
						type="text"
						value={headerName}
					/>
				</Field.Root>
				<Field.Root disabled={busy}>
					<Field.Label>{t("otelHeaderValueLabel")}</Field.Label>
					<Input
						autoComplete="off"
						maxLength={4096}
						name="otelHeaderValue"
						onValueChange={(next) => {
							setHeaderValue(next);
							markDirty();
						}}
						type="password"
						value={headerValue}
					/>
				</Field.Root>
				<Field.Root disabled={busy}>
					<Field.Label>{t("otelIntervalLabel")}</Field.Label>
					<Field.Control
						className={styles.numberInput}
						max={300}
						min={10}
						name="otelIntervalSeconds"
						onValueChange={(next) => {
							setIntervalSeconds(next);
							markDirty();
						}}
						required
						type="number"
						value={intervalSeconds}
					/>
				</Field.Root>
			</div>
			<RowNote>{otel.hasHeaderValue ? t("otelHeaderSavedNote") : t("otelHeaderValueNote")}</RowNote>
			{otel.hasHeaderValue ? (
				<RowList>
					<CheckRow
						checked={clearHeader}
						description={t("otelHeaderValueNote")}
						disabled={busy}
						label={t("otelClearHeaderLabel")}
						onChange={(next) => {
							setClearHeader(next);
							markDirty();
						}}
					/>
				</RowList>
			) : null}
			{activeError ? <ErrorLine text={activeError} /> : null}
			{otel.lastError && !activeError ? <ErrorLine text={otel.lastError} /> : null}
			{notice ? (
				<output className={styles.notice} data-telemetry-otel-notice="">
					{notice}
				</output>
			) : null}
			<div className={styles.buttonRow}>
				<span data-telemetry-otel-save="" style={{ display: "contents" }}>
					<Button disabled={busy} hierarchy="primary" pending={saveAction.pending} type="submit">
						{t("otelSaveAction")}
					</Button>
				</span>
				<span data-telemetry-otel-test="" style={{ display: "contents" }}>
					<Button
						disabled={busy || !otel.config.endpoint}
						hierarchy="secondary"
						onClick={handleTest}
						pending={testAction.pending}
						type="button"
					>
						{t("otelTestAction")}
					</Button>
				</span>
			</div>
			<RowList>
				<ValueRow
					label={t("otelStateLabel")}
					value={otel.config.enabled ? t("statusEnabled") : t("statusDisabled")}
				/>
				<ValueRow label={t("otelExportedLabel")} value={intFmt.format(otel.exportedBatches)} />
				<ValueRow
					label={t("otelLastExportLabel")}
					value={otel.lastSuccess ? dateFmt.format(new Date(otel.lastSuccess)) : t("lastDeliveryNever")}
				/>
			</RowList>
		</form>
	);
}
