// Docker operations for provisioned sandboxes, through the same verified Portainer route as
// container Machine enrolment. Every route and body is spelled here; the API key stays on the
// server and upstream response bodies never surface in errors, state or logs.

import type { PortainerAuthConfig } from "./client.ts";
import { dockerRequest } from "./machine-client.server.ts";
import type { SandboxHost } from "./machine-contract.ts";
import {
	endpointProblems,
	field,
	fullId,
	inspectContainer,
	inspectEndpoint,
	inspectEngine,
	portainerInstance,
	refused,
	WORKLOAD_LABEL,
} from "./machine-policy.ts";
import { dockerRoute } from "./machine-wire.server.ts";
import {
	imageProblems,
	mayDeleteSandbox,
	piEnvProbeArgs,
	SANDBOX_LABEL,
	SANDBOX_OWNER_LABEL,
	type SandboxPlan,
	sandboxCreateBody,
	storageWarnings,
} from "./sandbox-policy.ts";

export interface SandboxPreflight extends SandboxHost {
	imageId: string;
	problems: string[];
	warnings: string[];
}

const OP_MS = 20000;

/** Read-only checks before anything is created: deployment, engine and image, with fixes. */
export async function preflightSandbox(
	auth: PortainerAuthConfig,
	plan: SandboxPlan,
	signal: AbortSignal,
	image = plan.request.image,
): Promise<SandboxPreflight> {
	const { environment, storage } = plan.request;
	const route = dockerRoute(environment);
	const problems: string[] = [];
	const warnings: string[] = [];
	let instance = "";
	let engine = "";
	let backend = "";
	let imageId = "";

	const status = await dockerRequest(auth, signal, "/status");
	if (status.status !== 200)
		problems.push("Portainer did not answer its status check. Check the saved connection and API key.");
	else {
		try {
			instance = portainerInstance(status.value);
		} catch {
			problems.push("Portainer did not identify itself. Check the saved connection points at Portainer's API.");
		}
	}

	const endpoint = await dockerRequest(auth, signal, `/endpoints/${environment}`);
	if (endpoint.status !== 200)
		problems.push(
			`Portainer has no environment ${environment} visible to this API key. Check the environment ID in Portainer and the key's access.`,
		);
	else {
		const details = endpointProblems(endpoint.value, environment);
		problems.push(...details);
		if (!details.length) backend = inspectEndpoint(endpoint.value, environment);
	}

	const info = await dockerRequest(auth, signal, `${route}/info`);
	let architecture: unknown;
	if (info.status !== 200)
		problems.push("The Docker host did not answer through Portainer. Check the environment is online.");
	else {
		try {
			engine = inspectEngine(info.value);
		} catch {
			problems.push("The Docker host is not a Linux Docker Engine.");
		}
		const record = field(info.value);
		architecture = record.Architecture;
		warnings.push(...storageWarnings(record.Driver, storage));
		if (typeof record.NCPU === "number" && record.NCPU < 1) problems.push("The Docker host reports no CPUs.");
	}

	const inspected = await dockerRequest(auth, signal, `${route}/images/${image}/json`);
	if (inspected.status === 404)
		problems.push(
			`Image ${image} is not on this Docker host. Sandbox Review never pulls images. Use a prepared local image or choose stock bootstrap in the Make form. The image must contain pi-env at /usr/local/libexec/pi-env and a sleep command.`,
		);
	else if (inspected.status !== 200)
		problems.push("Portainer could not inspect the image. Check the reference and the API key's access.");
	else {
		problems.push(...imageProblems(inspected.value, architecture, plan.profile.tmpfs));
		const id = (inspected.value as { Id?: unknown } | null)?.Id;
		if (typeof id === "string") imageId = id;
	}

	return { instance, engine, backend, imageId, problems, warnings };
}

export function sameSandboxHost(a: SandboxHost, b: SandboxHost): boolean {
	return a.instance === b.instance && a.backend === b.backend && a.engine === b.engine;
}

/** Portainer routes by a mutable environment ID. Verify where it routes before acting. */
export async function verifySandboxHost(
	auth: PortainerAuthConfig,
	environment: number,
	host: SandboxHost,
	signal: AbortSignal,
): Promise<void> {
	const status = await dockerRequest(auth, signal, "/status");
	if (status.status !== 200 || portainerInstance(status.value) !== host.instance)
		throw refused("the sandbox's Portainer instance changed or could not be verified");
	const endpoint = await dockerRequest(auth, signal, `/endpoints/${environment}`);
	if (endpoint.status !== 200 || inspectEndpoint(endpoint.value, environment) !== host.backend)
		throw refused("the sandbox's Docker environment changed or could not be verified");
	const info = await dockerRequest(auth, signal, `${dockerRoute(environment)}/info`);
	if (info.status !== 200 || inspectEngine(info.value) !== host.engine)
		throw refused("the sandbox's Docker Engine changed or could not be verified");
}

export async function probePiEnv(
	auth: PortainerAuthConfig,
	environment: number,
	container: string,
	user: string,
	signal: AbortSignal,
	beforeStart?: () => Promise<void>,
): Promise<void> {
	const route = dockerRoute(environment);
	const created = await dockerRequest(
		auth,
		signal,
		`${route}/containers/${container}/exec`,
		"POST",
		piEnvProbeArgs(user),
		OP_MS,
		beforeStart,
	);
	if (created.status !== 201) throw refused("the sandbox image could not run pi-env");
	const exec = fullId(field(created.value).Id);
	const started = await dockerRequest(
		auth,
		signal,
		`${route}/exec/${exec}/start`,
		"POST",
		{ Detach: true, Tty: false },
		OP_MS,
		beforeStart,
	);
	if (started.status !== 200 && started.status !== 204) throw refused("the sandbox image could not run pi-env");
	for (let attempt = 0; attempt < 20; attempt++) {
		const inspected = await dockerRequest(auth, signal, `${route}/exec/${exec}/json`);
		if (inspected.status !== 200) throw refused("the sandbox image could not run pi-env");
		const result = field(inspected.value);
		if (result.Running === false) {
			if (result.ExitCode === 0 && result.ContainerID === container) return;
			throw refused(
				"the sandbox image does not provide a working pi-env at /usr/local/libexec/pi-env for the sandbox account. Build the image with the upstream Linux pi-env binary there, root-owned and executable by the sandbox user.",
			);
		}
		await new Promise((resolve) => setTimeout(resolve, 250));
		signal.throwIfAborted();
	}
	throw refused("pi-env in the sandbox image did not answer");
}

// These API responses reject the create request without creating a new container. A lost
// response, bad ID or server error is ambiguous and must leave the provisioning record pending.
export class SandboxCreateRejected extends Error {}

/** Returns only the full ID received from Docker's successful create response. */
export async function createSandbox(
	auth: PortainerAuthConfig,
	plan: SandboxPlan,
	imageId: string,
	signal: AbortSignal,
	stockEnv?: readonly string[],
	beforeStart?: () => Promise<void>,
): Promise<string> {
	const route = dockerRoute(plan.request.environment);
	const created = await dockerRequest(
		auth,
		signal,
		`${route}/containers/create?name=${encodeURIComponent(plan.name)}`,
		"POST",
		sandboxCreateBody(plan, imageId, stockEnv),
		OP_MS,
		beforeStart,
	);
	if (created.status === 409)
		throw new SandboxCreateRejected(
			refused(
				`a container named ${plan.name} already exists on this Docker host. Pi Roam never adopts or deletes a container it did not create; remove it in Portainer if it is yours, then review again.`,
			).message,
		);
	if (created.status === 400 && plan.request.storage === "layer")
		throw new SandboxCreateRejected(
			refused(
				"Docker refused the sandbox. This host may not support writable-layer storage quotas (overlay2 needs xfs with pquota). Choose tmpfs storage, or set up quota support on the Docker host.",
			).message,
		);
	if (created.status === 400)
		throw new SandboxCreateRejected(refused("Docker rejected the sandbox create request (HTTP 400)").message);
	if (created.status !== 201) throw refused(`Docker did not confirm sandbox creation (HTTP ${created.status})`);
	return fullId(field(created.value).Id);
}

/** Verify the originally created stock container before it can run any inherited startup code. */
export async function inspectUnstartedStock(
	auth: PortainerAuthConfig,
	plan: SandboxPlan,
	imageId: string,
	container: string,
	signal: AbortSignal,
) {
	const route = dockerRoute(plan.request.environment);
	const response = await dockerRequest(auth, signal, `${route}/containers/${fullId(container)}/json`);
	if (response.status !== 200 || !plan.profile.bootstrap)
		throw refused("the stopped stock sandbox could not be verified before start");
	const checked = inspectContainer(response.value, container, plan.profile, "created");
	if (checked.workload !== plan.workload || checked.image !== imageId || checked.user !== plan.request.user)
		throw refused("the stopped stock sandbox does not match the reviewed create request");
}

/** Starts and verifies the recorded container. The registry owns rollback on failure. */
export async function startSandbox(
	auth: PortainerAuthConfig,
	plan: SandboxPlan,
	host: SandboxHost,
	imageId: string,
	container: string,
	signal: AbortSignal,
	beforeStart?: () => Promise<void>,
): Promise<ReturnType<typeof inspectContainer>> {
	const { environment } = plan.request;
	const route = dockerRoute(environment);
	await verifySandboxHost(auth, environment, host, signal);
	const started = await dockerRequest(
		auth,
		signal,
		`${route}/containers/${container}/start`,
		"POST",
		undefined,
		OP_MS,
		beforeStart,
	);
	if (started.status !== 204 && started.status !== 304)
		throw refused(
			"the sandbox container did not start. Check the image provides a sleep command and, for Docker support, an entrypoint that starts the inner Docker daemon.",
		);
	const inspected = await dockerRequest(auth, signal, `${route}/containers/${container}/json`);
	if (inspected.status !== 200) throw refused("the sandbox container could not be inspected after starting");
	const verified = inspectContainer(inspected.value, container, plan.profile);
	if (verified.workload !== plan.workload || verified.image !== imageId || verified.user !== plan.request.user)
		throw refused("the created sandbox does not match the reviewed plan");
	return verified;
}

/**
 * Stops and deletes one sandbox container, only when the inspected container is exactly the
 * recorded one (immutable ID plus workload and owner labels). A foreign container, even with
 * copied labels or the same name, is refused and left alone.
 */
export async function teardownSandbox(
	auth: PortainerAuthConfig,
	environment: number,
	record: { host: SandboxHost; container: string; workload: string; ownerHash: string },
	signal: AbortSignal,
): Promise<"removed" | "gone"> {
	const route = dockerRoute(environment);
	const id = fullId(record.container);
	const verify = () => verifySandboxHost(auth, environment, record.host, signal);
	await verify();
	const inspected = await dockerRequest(auth, signal, `${route}/containers/${id}/json`);
	if (inspected.status === 404) {
		if (dockerNotFound(inspected, id) && !(await inspectSandboxAbsence(auth, environment, record, signal)).length)
			return "gone";
		throw refused("Docker did not confirm that the recorded sandbox is gone");
	}
	if (inspected.status !== 200)
		throw refused(`the sandbox container could not be inspected (HTTP ${inspected.status})`);
	if (!mayDeleteSandbox(inspected.value, record))
		throw refused(
			"the container with the recorded ID is not the sandbox Pi Roam created (workload or owner label mismatch), so it was left alone. Remove it in Portainer if it is yours.",
		);
	await verify();
	const stopped = await dockerRequest(auth, signal, `${route}/containers/${id}/stop?t=5`, "POST", undefined, OP_MS);
	if (stopped.status !== 204 && stopped.status !== 304 && stopped.status !== 404)
		throw refused(`the sandbox container could not be stopped (HTTP ${stopped.status})`);
	await verify();
	const removed = await dockerRequest(
		auth,
		signal,
		`${route}/containers/${id}?force=1&v=1`,
		"DELETE",
		undefined,
		OP_MS,
	);
	if (removed.status !== 204 && removed.status !== 404)
		throw refused(`the sandbox container could not be deleted (HTTP ${removed.status})`);
	await verify();
	if (removed.status === 204) return "removed";
	if (!(await inspectSandboxAbsence(auth, environment, record, signal)).length) return "gone";
	throw refused("Docker did not confirm that the sandbox container is gone");
}

/** Look for possible orphans on the reviewed host. Labels never confer deletion authority. */
async function findSandboxCandidates(
	auth: PortainerAuthConfig,
	environment: number,
	record: { host: SandboxHost; ownerHash: string; workload: string },
	signal: AbortSignal,
): Promise<string[]> {
	const verify = () => verifySandboxHost(auth, environment, record.host, signal);
	await verify();
	const route = dockerRoute(environment);
	const labels = {
		[SANDBOX_LABEL]: "1",
		[SANDBOX_OWNER_LABEL]: record.ownerHash,
		[WORKLOAD_LABEL]: record.workload,
	};
	const filters = encodeURIComponent(JSON.stringify({ label: Object.entries(labels).map(([k, v]) => `${k}=${v}`) }));
	const listed = await dockerRequest(auth, signal, `${route}/containers/json?all=1&filters=${filters}`);
	if (listed.status !== 200 || !Array.isArray(listed.value))
		throw refused("Docker did not return a valid list of possible sandbox containers");
	const candidates = listed.value.map((entry) => {
		const container = field(entry);
		const actual = field(container.Labels);
		if (Object.entries(labels).some(([label, expected]) => actual[label] !== expected))
			throw refused("Docker returned an unexpected container in the sandbox search");
		return fullId(container.Id);
	});
	await verify();
	return candidates;
}

function dockerNotFound(response: { status: number; value: unknown }, id: string): boolean {
	return response.status === 404 && field(response.value).message === `No such container: ${id}`;
}

/**
 * Read-only proof of absence for both cleanup paths. Portainer filters inventory
 * for non-admin keys, so an empty result from one cannot release quota.
 */
export async function inspectSandboxAbsence(
	auth: PortainerAuthConfig,
	environment: number,
	record: { host: SandboxHost; container: string; ownerHash: string; workload: string },
	signal: AbortSignal,
): Promise<string[]> {
	const verify = () => verifySandboxHost(auth, environment, record.host, signal);
	await verify();
	const admin = async () => {
		const me = await dockerRequest(auth, signal, "/users/me");
		if (me.status !== 200 || field(me.value).Role !== 1)
			throw refused("confirming sandbox absence requires a Portainer administrator API key");
	};
	await admin();
	if (!record.container) {
		const candidates = await findSandboxCandidates(auth, environment, record, signal);
		await admin();
		return candidates;
	}
	const id = fullId(record.container);
	const inspected = await dockerRequest(auth, signal, `${dockerRoute(environment)}/containers/${id}/json`);
	await verify();
	await admin();
	if (inspected.status === 200 && field(inspected.value).Id === id) return [id];
	// Do not accept a generic proxy/Portainer 404 or a refusal as proof of absence.
	if (dockerNotFound(inspected, id)) return [];
	throw refused("Docker did not confirm that the recorded sandbox is gone");
}
