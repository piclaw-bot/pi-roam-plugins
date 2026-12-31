# Portainer sandbox Machines

Create a disposable sandbox container through Portainer and use it as a Pi Roam Machine for Files and agent Work, without preparing a container by hand. Pick a source, a Docker environment and either a stock template or a prepared local image. Pi Roam creates the sandbox, enrols it, and deletes it when the Machine is removed or its lifetime expires.

This automates the preparation that [container Machines](container-machines.md) require for an enrolled container: the workload label, numeric non-root account, network, capabilities, security options and resource limits are set at creation and verified against the created container before enrolment. The deployment requirements are unchanged: a dedicated direct Docker environment (Portainer type 1, `tcp://`) with verified mutual TLS, Portainer reaching Docker over HTTP/1.1 only (`GODEBUG=http2client=0` on the dedicated Portainer deployment), and a source with **Edit**, **Read-only mode** off and **Allow destructive workflows** on. Review reports deployment problems in plain English with the fix. The Portainer Agent, Edge Agent, Kubernetes environments and Unix-socket Docker endpoints remain unsupported: none has been proven to carry the fixed exec upgrade with the same identity checks, so preflight refuses them and explains how to add the host directly instead.

## The sandbox image

The local-image path does not pull, build or install anything. Use an owner-reviewed image already on the selected Docker host. It must contain:

- the upstream Linux `pi-env` executable at `/usr/local/libexec/pi-env`, root-owned and executable by the sandbox account;
- a `sleep` command (the container's keep-alive is `sleep infinity`);
- a writable home at `/home/sandbox` for layer storage, or nothing special for tmpfs storage, which mounts a capped tmpfs there owned by the sandbox account.

A minimal image:

```dockerfile
FROM debian:bookworm-slim
COPY pi-env /usr/local/libexec/pi-env
RUN chmod 755 /usr/local/libexec/pi-env \
 && useradd --uid 1000 --create-home --home-dir /home/sandbox sandbox
USER 1000:1000
CMD ["sleep", "infinity"]
```

Creation runs a fixed `pi-env paths` probe as the sandbox account. If the binary is missing or not executable, setup fails and Pi Roam attempts cleanup. Inspecting metadata does not attest the binary; keep the image under operator control, ideally pinned by digest.

For Docker support, use a compatible image with an inner Docker daemon, an entrypoint that starts it before `sleep infinity`, and a sandbox account that can use the inner socket. Review rejects any declared image `VOLUME` that is outside the planned tmpfs mounts. For example, `docker:dind` declares `VOLUME /var/lib/docker`: the Docker-support tmpfs plan covers that path, but a writable-layer plan does not. For writable-layer storage, build an image with no declared volumes. Install `pi-env` in the image and verify that the entrypoint works for the sandbox account.

## Save image templates

Open **Your preferences → Portainer → Sandbox image templates** to add, edit or remove personal image references. The initial list names Alpine, Debian, Fedora, Ubuntu and Nix stock images. An empty saved list stays empty.

Choosing a **Saved image template** only stages the reference. It does not contact a registry to resolve it, pull an image, download pi-env or create a container. The guided form can check the selected Portainer connection and Docker host before submission. For arbitrary references, use an image already prepared on the host and select it from **Local Docker image** or enter its full reference manually.

## Create from a stock template

1. Select the source, Docker host and **Saved image template**. Choose the sandbox limits and confirm the HTTP/1.1 deployment. You need source **Edit**, workspace **Make** and the same verified connection as for other sandboxes.
2. Read the host and download notice, then select **Make** once. The form shows progress. There is no separate prepare or review submission for stock templates.

After Make, Pi Roam resolves the selected Docker Hub reference to an immutable manifest for the selected Linux Docker Engine, then pulls by digest. It refuses to create a sandbox from bases declaring `ONBUILD` or volumes. It recognises tagged or digest-pinned references in `docker.io/library/alpine`, `docker.io/library/debian`, `docker.io/library/fedora`, `docker.io/library/ubuntu` and `docker.io/nixos/nix`. Nix is not NixOS.

Pi Roam reserves quota and records the full container ID before start. It resets the inherited entrypoint and health check and verifies the stopped container before starting it. After checking the running sandbox restrictions, Pi Roam downloads the pinned `@earendil-works/pi-env` 1.12.0 archive from `registry.npmjs.org` on the Pi Roam server. It verifies the archive SHA-512 and the selected Linux executable SHA-256. No installed Pi Roam daemon, package dependency, upstream installer or registry credentials are required.

A fixed, bounded console command installs pi-env and its [MIT licence](https://github.com/earendil-works/pi/blob/v1.12.0/LICENSE) and [notices](https://github.com/earendil-works/pi/blob/v1.12.0/packages/env/THIRD_PARTY_NOTICES.md) in a 20 MiB root-owned tmpfs in the sandbox. The binary is executable but not writable by the sandbox account. The console verifies the bytes and modes, then checks the account can write its home and run pi-env. There is no arbitrary script, image build, image commit or publication. The selected storage and network policy still apply: by default the root filesystem stays read-only and the sandbox has no network. Use a prepared local image for privileged Docker-in-Docker.

The setup deadline is separate from the sandbox lifetime, which starts at container creation. The pi-env tmpfs is lost on restart; Pi Roam refuses to reopen a restarted Machine and does not reinstall. Docker Hub or the Engine's configured mirror still serves the pull. Pulled layers use host disk and may remain after expiry or failure. Pi Roam does not remove them. If setup is interrupted, the same recorded-container cleanup applies. Do not retarget the Portainer environment during setup: its API does not lock a route across requests.

Stock candidates require `sleep infinity`, `/bin/sh` and core utilities (`head`, `stat`, `chmod`, `cat`, `mv`, `rm`). The workflow has synthetic coverage only. None of the five stock candidates is verified on a real Docker host. If a candidate cannot start or pass the console checks, use a prepared local image.

## Create from a prepared local image

Choose **Create sandbox** on a Docker host card, or make **Portainer container Machine** from **Settings → Things** and choose **Create sandbox**. Pick a source, Docker host and local image. The card only opens the form with its host selected. The image list shows local images, not proof that they contain the required tools. Review verifies the chosen image. If a target is missing or the list is unavailable, choose **Enter target details manually**. Then choose:

- **Size**: small (1 CPU, 2 GiB RAM, 512 PIDs), medium (2 CPU, 4 GiB, 1024 PIDs) or large (4 CPU, 8 GiB, 2048 PIDs). Swap is capped at RAM, so there is no extra swap. Logs rotate at 5–10 MB. The limit approach mirrors rcarmo/kintsugi (MIT): swap equal to RAM, CPU and PID ceilings, a sized managed disk, and Docker support as an explicit opt-in. Kintsugi's disk is an ext4 image file, which Portainer's API cannot create, so storage here is one of the two caps below.
- **Lifetime**: 15 minutes to 7 days, default 24 hours. At expiry, streams are retired and the container is deleted.
- **Network**: **None** by default. **Egress** is an explicit opt-in to Docker's default bridge: the sandbox can connect out, but no ports are published.
- **Storage cap**: **Tmpfs home, read-only rootfs** (default) mounts a capped tmpfs home (512 MiB / 1 GiB / 2 GiB by size) and `/tmp` on an immutable root filesystem. It works on any host, but tmpfs counts toward the RAM cap. **Writable layer quota** caps the container layer (2 / 4 / 8 GiB) with `storage_opt`, which needs a quota-capable driver (overlay2 on xfs with pquota, btrfs or zfs). If the host cannot apply the cap, Pi Roam refuses to enrol the sandbox.
- **Execution account**: numeric non-root `UID:GID`, default `1000:1000`.
- **Docker support**: off by default, people-only, per sandbox, with a separate confirm step. See below.

Confirm the HTTP/1.1 deployment check and select **Review sandbox**. Review is read-only: it checks the Portainer instance, environment, engine and image, applies quotas, and shows the desired limits, warnings, any problems with fixes, and the generated Compose file as an audit copy. Provisioning itself uses the Docker create API through Portainer rather than a Portainer stack, because a stack would store the file in Portainer and bind by name, while create returns the immutable container ID the Machine pins to. The Compose rendering is never accepted back as input, and there is no way to supply arbitrary Compose, mounts, devices, capabilities, ports or environment secrets.

Making the Thing creates and starts the container, verifies identity, labels, network, privileges, storage and every limit against the reviewed plan, probes `pi-env`, and enrols the container ID. Pi Roam records the container ID before start. If setup fails, it attempts cleanup and keeps the record pending until cleanup succeeds. Labels identify Pi Roam sandboxes (`dev.pi-roam.sandbox`, workload UUID, owner binding, expiry, preset, Docker flag) and the name is `pi-roam-sandbox-<workload prefix>`. A same-named foreign container is never adopted or deleted.

## Access, quotas and audit

Only a person with **Edit** on the source and **Make** in the destination workspace can create a sandbox. The sandbox Machine workflow is people-only. An agent with separate endpoint **Use** and destructive workflows enabled can manage the underlying container through the raw Portainer API, including removing it. Machine **Read**, **Use** and **Work** ticks work exactly as for an enrolled container, independently of endpoint **Use** and of each other. The Portainer API key stays in Pi's vault and is used only by the server; it never reaches the browser, a worker, container environment, state or logs.

Quotas count all unresolved sandbox records, including failed teardowns: 4 per verified Docker Engine, across sources and environment IDs (Docker support counts double, and at most 1 privileged sandbox per Engine), 2 per person and 4 per workspace. Lifecycle events (created, expired, torn down, teardown failed, refused) are recorded in a server-only registry with the actor, source, environment, container ID and preset, without keys or environment values.

## Docker support (privileged Docker-in-Docker)

Docker support is for occasional use. It runs the sandbox container privileged so an inner Docker daemon can run, following the same opt-in shape as kintsugi's per-workspace Docker support: off by default, explicit confirm, limits kept. Be plain about the cost: **privileged largely negates container isolation**. Treat anything with **Work** access to that Machine as able to affect the Docker host, and only enable it in sandboxes you trust, for as short a lifetime as the job needs.

Inner containers share the outer sandbox's CPU, RAM, PID and disk caps through its cgroup, so the quota accounting above already includes them. The host's own Docker socket is never mounted; the inner daemon is the image's own. With tmpfs storage the inner store is a capped tmpfs at `/var/lib/docker` (plus `/run`), which counts toward RAM; layer storage caps it with the writable layer instead. Disabling Docker support means deleting the sandbox and making a new one without it; nothing is kept.

## Teardown and expiry

Remove the Machine to destroy its sandbox: streams retire, then the container is stopped and deleted, but only when the source still routes to the reviewed Portainer instance, Docker environment URL and engine, and the inspected container matches the recorded immutable ID and both the workload and owner labels. A foreign container with copied labels or the same name is refused and left alone. Expiry does the same automatically; a sweep every five minutes also retries failed teardowns and clears stale provisioning records, and **Clean up expired sandboxes** in the Make form runs it on demand for your workspace. If no immutable ID was recorded, Pi Roam checks for matching labels on the reviewed host after 15 minutes. A match requires manual reconciliation in Portainer; labels alone never authorise deletion. A failed search leaves the record pending. A Portainer administrator key is required to confirm absence when the original container ID was never recorded or Docker reports that it no longer exists. After you verify and remove an orphan on the original host, run cleanup again.

There is no stop-and-resume: restarting a container changes its identity, so a stopped sandbox cannot be re-enrolled. Delete it and make a new one. If teardown is blocked because the source was made read-only, Portainer is unreachable, or the environment points to a different host, the record stays pending and the sweep retries. Restore access to the original host so Pi Roam can verify and finish cleanup. Do not retarget the environment while Pi Roam is making or cleaning up a sandbox. Portainer routes each Docker API call separately, so a host check cannot lock the environment across calls. Everything in the sandbox, including inner Docker images and volumes, is lost on teardown.

If the original source Thing was removed, add a replacement for the same Portainer instance and Docker environment, with verified TLS, a Portainer administrator API key and the same source guardrails. Select it in the Make form, choose the original Docker host or enter its environment ID manually, then choose **Reconcile with selected source**. You need **Edit** on the replacement and **Make** in the workspace. Reconciliation never stops or deletes a container. If the container remains, verify that it is yours and remove it in Portainer before retrying. Pi Roam releases the quota only when the reviewed host confirms absence. If cleanup is already running, wait and retry. The audit records the original source, the replacement and who reconciled it.

## Live validation still needed

The lifecycle is covered against a fake Portainer API. Before relying on it, validate on a disposable real host: the tested Portainer/Docker combination from the container Machine guide, tmpfs and layer storage (including whether the host's `storage_opt` size survives inspect verbatim), egress through the bridge, privileged Docker support with the chosen DinD image (inner daemon start, cgroup behaviour, image pull inside the sandbox), expiry deletion while Work is running, and teardown after a source guardrail change.
