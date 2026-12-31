import { obj, type Static, str } from "@earendil-works/pi-roam/v1";
import { MachineSelection } from "./machine-contract.ts";

export const PI_ENV = "/usr/local/libexec/pi-env";
export const WORKLOAD_LABEL = "dev.pi-roam.workload";
const FULL_ID = /^[a-f0-9]{64}$/;
const USER = /^[1-9][0-9]{0,9}:[1-9][0-9]{0,9}$/;
const IDENTITY = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const WORKLOAD = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const EMPTY = (value: unknown) => value === null || (Array.isArray(value) && value.length === 0);
const NO_MAP = (value: unknown) => EMPTY(value) || (value !== undefined && Object.keys(field(value)).length === 0);
const TLS_FILE = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 2048;
const ONE = (value: unknown, item: string) => Array.isArray(value) && value.length === 1 && value[0] === item;

export const TargetPin = obj({
	selection: MachineSelection,
	revision: str(),
	instance: str(),
	engine: str(),
	backend: str(),
	workload: str(),
	image: str(),
	user: str(),
	started: str(),
	created: str(),
});
export type TargetPin = Static<typeof TargetPin>;
export type Selection = Static<typeof MachineSelection>;

export function refused(reason: string) {
	return new Error(`Portainer container Machine: ${reason}`);
}
export function field(value: unknown): Record<string, unknown> {
	if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
	throw refused("required inspection data is missing");
}
function identity(value: unknown) {
	if (typeof value !== "string" || !IDENTITY.test(value)) throw refused("required identity is missing");
	return value;
}
export function fullId(value: unknown): string {
	if (typeof value !== "string" || !FULL_ID.test(value)) throw refused("a full 64-character Docker ID is required");
	return value;
}
function time(value: unknown) {
	if (typeof value !== "string" || value.length > 40 || !(Date.parse(value) > 0))
		throw refused("a valid container lifetime is required");
	return value;
}
function nonRoot(value: unknown) {
	if (typeof value !== "string" || !USER.test(value) || value.split(":").some((id) => Number(id) >= 4294967295))
		throw refused("a numeric, non-root UID and GID are required");
	return value;
}

export function portainerInstance(value: unknown) {
	return identity(field(value).InstanceID);
}

/**
 * Plain-English deployment problems for a Docker environment, for sandbox preflight.
 * The enrolment path keeps refusing generically; this only explains the same checks.
 * Portainer environment types: 1 Docker, 2 Agent, 4 Edge Agent, 7 Kubernetes.
 */
export function endpointProblems(value: unknown, expected: number): string[] {
	const problems: string[] = [];
	let endpoint: Record<string, unknown>;
	try {
		endpoint = field(value);
	} catch {
		return ["Portainer did not return the Docker environment. Check the environment ID and the API key's access."];
	}
	const { Id, Type, Status, URL, TLSConfig, ContainerEngine } = endpoint;
	if (Id !== expected) problems.push("Portainer returned a different environment than the one selected.");
	if (Type === 2)
		problems.push(
			"This environment is reached through the Portainer Agent. Container Machines need a direct Docker environment (type 1, tcp://) with verified mutual TLS: the Agent tunnel has not been proven to carry the fixed exec upgrade, so it stays unsupported. Add the Docker host to Portainer directly with TLS client certificates.",
		);
	else if (Type === 4)
		problems.push(
			"This is an Edge Agent environment. Container Machines need a direct Docker environment (type 1, tcp://) with verified mutual TLS; Edge polling cannot carry the exec upgrade. Add the Docker host to Portainer directly with TLS client certificates.",
		);
	else if (Type !== 1)
		problems.push(
			"This is not a direct Docker environment (Portainer type 1). Kubernetes and other environment types cannot host a container Machine.",
		);
	if (Status !== 1)
		problems.push("The Docker environment is offline in Portainer. Bring it online, then review again.");
	if (ContainerEngine !== "docker") problems.push("The environment's container engine is not Docker.");
	let tls: Record<string, unknown> = {};
	try {
		tls = field(TLSConfig);
	} catch {
		problems.push("The environment has no TLS configuration. Configure verified mutual TLS to Docker.");
	}
	if (tls.TLS !== true)
		problems.push("TLS to Docker is off for this environment. Enable TLS with certificate verification.");
	if (tls.TLSSkipVerify !== false)
		problems.push("Portainer skips Docker certificate verification for this environment. Turn verification on.");
	if (tls.TLSSkipClientVerify !== undefined && tls.TLSSkipClientVerify !== false)
		problems.push(
			"Docker does not verify Portainer's client certificate. Require the client certificate on the Docker daemon.",
		);
	if (!TLS_FILE(tls.TLSCACert) || !TLS_FILE(tls.TLSCert) || !TLS_FILE(tls.TLSKey))
		problems.push(
			"Portainer has no CA, client certificate and key for this environment. Upload all three in Portainer.",
		);
	if (
		typeof URL !== "string" ||
		URL.length > 300 ||
		!/^tcp:\/\/(?:[A-Za-z0-9.-]+|\[[A-Fa-f0-9:]+\]):[0-9]{1,5}$/.test(URL)
	)
		problems.push(
			"The environment URL is not tcp://host:port. Unix-socket and plain-HTTP Docker endpoints are unsupported: expose Docker over verified mutual TLS (usually port 2376) and point Portainer at it.",
		);
	return problems;
}
export function inspectEndpoint(value: unknown, expected: number) {
	const { Id, Type, Status, URL, TLSConfig, ContainerEngine } = field(value);
	const tls = field(TLSConfig);
	if (
		Id !== expected ||
		Type !== 1 ||
		Status !== 1 ||
		ContainerEngine !== "docker" ||
		tls.TLS !== true ||
		tls.TLSSkipVerify !== false ||
		(tls.TLSSkipClientVerify !== undefined && tls.TLSSkipClientVerify !== false) ||
		!TLS_FILE(tls.TLSCACert) ||
		!TLS_FILE(tls.TLSCert) ||
		!TLS_FILE(tls.TLSKey) ||
		typeof URL !== "string" ||
		URL.length > 300 ||
		!/^tcp:\/\/(?:[A-Za-z0-9.-]+|\[[A-Fa-f0-9:]+\]):[0-9]{1,5}$/.test(URL)
	)
		throw refused("an online direct Docker endpoint with verified mutual TLS is required");
	return URL;
}
export function inspectEngine(value: unknown) {
	const info = field(value);
	if (info.OSType !== "linux") throw refused("a Linux Docker Engine is required");
	return identity(info.ID);
}

/**
 * The exact container shape a Machine may bind to. The default is the enrolled-container
 * profile from #297. A provisioned sandbox records its own profile (network, storage,
 * limits, labels, optional privileged Docker support) and every connect re-verifies the
 * inspected container against it, so drift or a swapped container fails closed.
 */
export interface ContainerProfile {
	network: "none" | "bridge";
	privileged: boolean;
	/** Exact HostConfig.ReadonlyRootfs; omitted means unchecked (enrolled containers). */
	readonlyRootfs?: boolean;
	/** Exact HostConfig.Tmpfs destinations and options. */
	tmpfs: Readonly<Record<string, string>>;
	/** Expected HostConfig.StorageOpt.size, when the writable layer is quota-capped. */
	storageOptSize?: string;
	/** Expected resource limits; verified exactly when present. */
	limits?: {
		memory: number;
		memorySwap: number;
		nanoCpus: number;
		pids: number;
		logMaxSize: string;
		logMaxFile: string;
	};
	/** Labels that must be present with exactly these values. */
	labels?: Readonly<Record<string, string>>;
	/** Exact stock bootstrap process defaults; the base cannot supply an entrypoint, health check or environment values. */
	bootstrap?: { env: readonly string[]; cwd: string };
	/** Expected Config.Cmd; the sandbox keep-alive. */
	cmd?: readonly string[];
}

export const ENROLLED_PROFILE: ContainerProfile = {
	network: "none",
	privileged: false,
	tmpfs: {},
};

/** Inventory can rule out obvious mismatches; full inspection still verifies the selected container. */
export function dedicatedWorkload(labels: unknown): string | undefined {
	if (labels === null || typeof labels !== "object" || Array.isArray(labels)) return undefined;
	const workload = (labels as Record<string, unknown>)[WORKLOAD_LABEL];
	return typeof workload === "string" &&
		WORKLOAD.test(workload) &&
		!Object.keys(labels).some((label) => label.startsWith("com.docker.swarm.") || label.startsWith("io.kubernetes."))
		? workload
		: undefined;
}

export function inspectContainer(
	value: unknown,
	expected: string,
	profile: ContainerProfile = ENROLLED_PROFILE,
	phase: "created" | "running" = "running",
) {
	const container = field(value);
	const {
		Config,
		HostConfig,
		State,
		Mounts,
		Platform,
		Id,
		Image,
		Created,
		AppArmorProfile,
		ProcessLabel,
		NetworkSettings,
	} = container;
	const c = field(Config);
	const h = field(HostConfig);
	const state = field(State);
	if (
		fullId(Id) !== expected ||
		Platform !== "linux" ||
		state.Running !== (phase === "running") ||
		state.Status !== phase ||
		state.Paused !== false ||
		state.Restarting !== false ||
		state.Dead !== false
	)
		throw refused(`the selected Linux container must be ${phase}`);
	const workload = dedicatedWorkload(c.Labels);
	if (!workload) throw refused("a dedicated workload label is required");
	if (typeof Image !== "string" || !/^sha256:[a-f0-9]{64}$/.test(Image)) throw refused("the image ID is missing");
	const user = nonRoot(c.User);
	const network = field(NetworkSettings);
	const networks = Object.keys(field(phase === "created" ? (network.Networks ?? {}) : network.Networks));
	// Docker reports --tmpfs mounts in HostConfig.Tmpfs, not the top-level Mounts list.
	const tmpfsConfig = h.Tmpfs == null ? {} : field(h.Tmpfs);
	const tmpfsConfigOk =
		Object.keys(tmpfsConfig).length === Object.keys(profile.tmpfs).length &&
		Object.entries(profile.tmpfs).every(([path, options]) => tmpfsConfig[path] === options);
	const pathPolicy = (paths: unknown, required: string) =>
		(profile.privileged && (paths === undefined || EMPTY(paths))) ||
		(Array.isArray(paths) && paths.includes(required));
	const limits = profile.limits;
	const logConfig = limits ? field(h.LogConfig) : {};
	const logOptions = limits ? field(logConfig.Config ?? {}) : {};
	const restart = field(h.RestartPolicy ?? { Name: "", MaximumRetryCount: 0 });
	if (
		h.Privileged !== profile.privileged ||
		h.NetworkMode !== profile.network ||
		h.PublishAllPorts !== false ||
		(phase === "running"
			? networks.length !== 1 || networks[0] !== profile.network
			: networks.some((name) => name !== profile.network)) ||
		!NO_MAP(h.PortBindings) ||
		((phase === "running" ? network.Ports !== null : network.Ports != null) &&
			Object.values(field(network.Ports)).some((port) => port !== null)) ||
		!EMPTY(Mounts) ||
		!EMPTY(h.Binds) ||
		!EMPTY(h.VolumesFrom) ||
		!EMPTY(h.Devices) ||
		!EMPTY(h.DeviceRequests) ||
		!EMPTY(h.DeviceCgroupRules) ||
		(h.Mounts !== undefined && !EMPTY(h.Mounts)) ||
		!tmpfsConfigOk ||
		!EMPTY(h.CapAdd) ||
		(profile.privileged ? !(EMPTY(h.CapDrop) || ONE(h.CapDrop, "ALL")) : !ONE(h.CapDrop, "ALL")) ||
		(h.GroupAdd !== undefined && !EMPTY(h.GroupAdd)) ||
		(h.Links !== undefined && !EMPTY(h.Links)) ||
		(profile.privileged
			? !(EMPTY(h.SecurityOpt) || ONE(h.SecurityOpt, "label=disable"))
			: !ONE(h.SecurityOpt, "no-new-privileges") && !ONE(h.SecurityOpt, "no-new-privileges:true")) ||
		(profile.readonlyRootfs !== undefined && (h.ReadonlyRootfs ?? false) !== profile.readonlyRootfs) ||
		(profile.storageOptSize !== undefined && field(h.StorageOpt ?? {}).size !== profile.storageOptSize) ||
		(profile.storageOptSize === undefined &&
			profile.limits !== undefined &&
			h.StorageOpt != null &&
			!NO_MAP(h.StorageOpt)) ||
		(limits !== undefined &&
			(h.Memory !== limits.memory ||
				h.MemorySwap !== limits.memorySwap ||
				h.NanoCpus !== limits.nanoCpus ||
				h.PidsLimit !== limits.pids ||
				h.OomKillDisable === true ||
				logConfig.Type !== "json-file" ||
				logOptions["max-size"] !== limits.logMaxSize ||
				logOptions["max-file"] !== limits.logMaxFile ||
				(restart.Name !== "no" && restart.Name !== ""))) ||
		(profile.labels !== undefined &&
			Object.entries(profile.labels).some(([label, wanted]) => field(c.Labels)[label] !== wanted)) ||
		(profile.bootstrap !== undefined &&
			(!EMPTY(c.Entrypoint) ||
				!ONE(field(c.Healthcheck).Test, "NONE") ||
				c.WorkingDir !== profile.bootstrap.cwd ||
				!Array.isArray(c.Env) ||
				!c.Env.every(
					(entry) =>
						typeof entry === "string" &&
						(profile.bootstrap!.env.includes(entry) ||
							(entry.trim() === entry && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(entry))),
				) ||
				!profile.bootstrap.env.every((entry) =>
					ONE(
						(c.Env as unknown[]).filter((value) => value === entry),
						entry,
					),
				))) ||
		(profile.cmd !== undefined &&
			(!Array.isArray(c.Cmd) ||
				c.Cmd.length !== profile.cmd.length ||
				profile.cmd.some((part, index) => (c.Cmd as unknown[])[index] !== part))) ||
		(h.PidMode !== "" && h.PidMode !== "private") ||
		(h.IpcMode !== "private" && h.IpcMode !== "none") ||
		h.UsernsMode !== "" ||
		h.UTSMode !== "" ||
		h.CgroupnsMode !== "private" ||
		h.CgroupParent !== "" ||
		h.Runtime !== "runc" ||
		(AppArmorProfile !== "" &&
			AppArmorProfile !== "docker-default" &&
			!(profile.privileged && AppArmorProfile === "unconfined")) ||
		typeof ProcessLabel !== "string" ||
		(!profile.privileged && /unconfined|spc_t/i.test(ProcessLabel)) ||
		(h.Sysctls !== undefined && !NO_MAP(h.Sysctls)) ||
		!pathPolicy(h.MaskedPaths, "/proc/kcore") ||
		!pathPolicy(h.ReadonlyPaths, "/proc/sys")
	)
		throw refused("the container is outside the isolated execution profile");
	return {
		workload,
		image: Image,
		user,
		started: phase === "running" ? time(state.StartedAt) : "",
		created: time(Created),
	};
}

export function sameTarget(a: TargetPin, b: TargetPin) {
	return (
		a.revision === b.revision &&
		a.instance === b.instance &&
		a.engine === b.engine &&
		a.backend === b.backend &&
		a.selection.source === b.selection.source &&
		a.selection.environment === b.selection.environment &&
		a.selection.container === b.selection.container &&
		a.workload === b.workload &&
		a.image === b.image &&
		a.user === b.user &&
		a.started === b.started &&
		a.created === b.created
	);
}

export function daemonArgs(token: string, user: string) {
	if (!/^[a-f0-9]{32}$/.test(token)) throw refused("invalid daemon handshake");
	return {
		AttachStdin: true,
		AttachStdout: true,
		AttachStderr: true,
		Privileged: false,
		Tty: false,
		User: nonRoot(user),
		Cmd: [PI_ENV, "serve", "--token", token],
	};
}
