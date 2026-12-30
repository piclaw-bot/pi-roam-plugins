#!/usr/bin/env python3
"""Build the Hydra APE trampoline + universal (x64/arm64/riscv64) tarball.

The .ape is a Cosmopolitan fat stub (x86_64+aarch64) with the native
pi-roam-hydra binaries embedded as deflated zip entries, plus manifest.json
and sbom.spdx.json. Payload SHA-256 values are pinned into the stub at
compile time via a generated header; the stub refuses to exec a payload
whose hash differs.

The universal tarball adds the riscv64 native binary (APE has no RISC-V
slice) and a dispatch script, so one artefact covers all three arches.

SBOM: SPDX 2.3 JSON, the same format as the existing per-arch release
assets. It covers every payload file (with checksums), the full Cargo.lock
dependency graph, the Cosmopolitan stub toolchain, the cargo-oil build
tool, and pi-env when bundled. The SBOM is embedded in the APE zip, shipped
in the tarball, and published as a release asset; --check-sbom validates it
against an artefact and fails on any mismatch.
"""
import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import tarfile
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
EPOCH = (1980, 1, 1, 0, 0, 0)  # deterministic zip timestamps


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def cargo_lock_packages(lock_path: Path):
    """Parse [[package]] entries from Cargo.lock (name/version/checksum)."""
    packages = []
    current = {}
    for line in lock_path.read_text().splitlines():
        line = line.strip()
        if line == "[[package]]":
            if current:
                packages.append(current)
            current = {}
        elif "=" in line and current is not None:
            key, _, value = line.partition("=")
            key, value = key.strip(), value.strip().strip('"')
            if key in ("name", "version", "checksum", "source"):
                current[key] = value
    if current:
        packages.append(current)
    return [p for p in packages if p.get("name")]


def spdx_id(text: str) -> str:
    return "SPDXRef-" + re.sub(r"[^A-Za-z0-9.-]+", "-", text)


def build_sbom(*, version, payloads, lock_path, cosmopolitan_version,
               cargo_oil_version, pi_env):
    """payloads: {arch: {path, sha256, size}}; pi_env: {arch:{...}} or {}."""
    packages = []
    files = []
    relationships = [{
        "spdxElementId": "SPDXRef-DOCUMENT",
        "relationshipType": "DESCRIBES",
        "relatedSpdxElement": "SPDXRef-Package-pi-roam-hydra",
    }]
    packages.append({
        "SPDXID": "SPDXRef-Package-pi-roam-hydra",
        "name": "pi-roam-hydra",
        "versionInfo": version,
        "downloadLocation": "NOASSERTION",
        "filesAnalyzed": True,
        "licenseConcluded": "MIT",
        "supplier": "Organization: rcarmo",
    })
    for arch, info in sorted(payloads.items()):
        fid = spdx_id(f"File-pi-roam-hydra-{arch}")
        files.append({
            "SPDXID": fid,
            "fileName": f"./payload/linux-{arch}/pi-roam-hydra"
                        if arch != "riscv64" else "./pi-roam-hydra-linux-riscv64",
            "checksums": [{"algorithm": "SHA256", "checksumValue": info["sha256"]}],
            "fileTypes": ["BINARY"],
        })
        relationships.append({
            "spdxElementId": "SPDXRef-Package-pi-roam-hydra",
            "relationshipType": "CONTAINS",
            "relatedSpdxElement": fid,
        })
    for arch, info in sorted(pi_env.items()):
        fid = spdx_id(f"File-pi-env-{arch}")
        files.append({
            "SPDXID": fid,
            "fileName": f"./pi-env-linux-{arch}",
            "checksums": [{"algorithm": "SHA256", "checksumValue": info["sha256"]}],
            "fileTypes": ["BINARY"],
        })
        relationships.append({
            "spdxElementId": "SPDXRef-Package-pi-roam-hydra",
            "relationshipType": "CONTAINS",
            "relatedSpdxElement": fid,
        })
    if lock_path and Path(lock_path).exists():
        for pkg in cargo_lock_packages(Path(lock_path)):
            pid = spdx_id(f"Package-cargo-{pkg['name']}-{pkg.get('version', '')}")
            entry = {
                "SPDXID": pid,
                "name": pkg["name"],
                "versionInfo": pkg.get("version", ""),
                "downloadLocation": "NOASSERTION",
                "filesAnalyzed": False,
                "externalRefs": [{
                    "referenceCategory": "PACKAGE-MANAGER",
                    "referenceType": "purl",
                    "referenceLocator":
                        f"pkg:cargo/{pkg['name']}@{pkg.get('version', '')}",
                }],
            }
            if pkg.get("checksum"):
                entry["checksums"] = [{
                    "algorithm": "SHA256", "checksumValue": pkg["checksum"]}]
            packages.append(entry)
            relationships.append({
                "spdxElementId": "SPDXRef-Package-pi-roam-hydra",
                "relationshipType": "DEPENDS_ON",
                "relatedSpdxElement": pid,
            })
    packages.append({
        "SPDXID": "SPDXRef-Package-cosmopolitan",
        "name": "cosmopolitan",
        "versionInfo": cosmopolitan_version,
        "downloadLocation":
            f"https://cosmo.zip/pub/cosmocc/cosmocc-{cosmopolitan_version}.zip",
        "filesAnalyzed": False,
        "licenseConcluded": "ISC",
        "comment": "APE stub toolchain; stub source is tools/hydra/ape/stub.c",
    })
    relationships.append({
        "spdxElementId": "SPDXRef-Package-pi-roam-hydra",
        "relationshipType": "BUILD_TOOL_OF",
        "relatedSpdxElement": "SPDXRef-Package-cosmopolitan",
    })
    if cargo_oil_version:
        packages.append({
            "SPDXID": "SPDXRef-Package-cargo-oil",
            "name": "cargo-oil",
            "versionInfo": cargo_oil_version,
            "downloadLocation": "https://github.com/oakoliver/oak-oil/releases",
            "filesAnalyzed": False,
            "comment": "Oak Oil build executor; stock Cargo fallback documented",
        })
        relationships.append({
            "spdxElementId": "SPDXRef-Package-pi-roam-hydra",
            "relationshipType": "BUILD_TOOL_OF",
            "relatedSpdxElement": "SPDXRef-Package-cargo-oil",
        })
    return {
        "spdxVersion": "SPDX-2.3",
        "dataLicense": "CC0-1.0",
        "SPDXID": "SPDXRef-DOCUMENT",
        "name": f"pi-roam-hydra-{version}-universal",
        "documentNamespace":
            f"https://github.com/rcarmo/pi-roam-plugins/hydra/{version}/universal",
        "creationInfo": {
            "created": "1980-01-01T00:00:00Z",
            "creators": ["Tool: pi-roam-hydra build-ape.py"],
        },
        "packages": packages,
        "files": files,
        "relationships": relationships,
    }


def check_sbom(sbom_path: Path, manifest: dict) -> list:
    """Return a list of problems; empty means the SBOM matches the artefact."""
    problems = []
    try:
        sbom = json.loads(Path(sbom_path).read_text())
    except Exception as e:  # noqa: BLE001 - reported, not raised
        return [f"SBOM does not parse: {e}"]
    if sbom.get("spdxVersion") != "SPDX-2.3":
        problems.append(f"unexpected spdxVersion {sbom.get('spdxVersion')!r}")
    file_hashes = {}
    for entry in sbom.get("files", []):
        for chk in entry.get("checksums", []):
            if chk.get("algorithm") == "SHA256":
                file_hashes[entry.get("fileName", "")] = chk.get("checksumValue")
    for arch, info in manifest.get("payloads", {}).items():
        name = (f"./payload/linux-{arch}/pi-roam-hydra" if arch != "riscv64"
                else "./pi-roam-hydra-linux-riscv64")
        if file_hashes.get(name) != info["sha256"]:
            problems.append(
                f"SBOM checksum for {name} is {file_hashes.get(name)!r}, "
                f"artefact has {info['sha256']!r}")
    pkg_versions = {}
    for p in sbom.get("packages", []):
        pkg_versions.setdefault(p.get("name"), p.get("versionInfo"))
    if pkg_versions.get("pi-roam-hydra") != manifest.get("version"):
        problems.append("SBOM pi-roam-hydra version does not match manifest")
    if pkg_versions.get("cosmopolitan") != manifest.get("cosmopolitan"):
        problems.append("SBOM cosmopolitan version does not match manifest")
    if manifest.get("cargoOil") and \
            pkg_versions.get("cargo-oil") != manifest["cargoOil"]:
        problems.append("SBOM cargo-oil version does not match manifest")
    if not any(p.get("name") == "iroh" for p in sbom.get("packages", [])):
        problems.append("SBOM is missing the Cargo dependency graph (no iroh)")
    return problems


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--version", required=True)
    ap.add_argument("--x64", required=True, help="native linux-x64 binary")
    ap.add_argument("--arm64", required=True, help="native linux-arm64 binary")
    ap.add_argument("--riscv64", help="native linux-riscv64 binary (optional)")
    ap.add_argument("--cosmocc", required=True, help="path to cosmocc binary")
    ap.add_argument("--cosmopolitan-version", required=True)
    ap.add_argument("--cargo-lock", default=str(HERE.parent / "Cargo.lock"))
    ap.add_argument("--cargo-oil-version", default=os.environ.get("CARGO_OIL_VERSION", ""))
    ap.add_argument("--pi-env-x64")
    ap.add_argument("--pi-env-arm64")
    ap.add_argument("--pi-env-riscv64")
    args = ap.parse_args()

    out = Path(args.out_dir)
    out.mkdir(parents=True, exist_ok=True)
    payload_paths = {"x64": Path(args.x64), "arm64": Path(args.arm64)}
    if args.riscv64:
        payload_paths["riscv64"] = Path(args.riscv64)
    payloads = {}
    for arch, path in payload_paths.items():
        if not path.is_file():
            print(f"missing {arch} payload: {path}", file=sys.stderr)
            return 1
        payloads[arch] = {"sha256": sha256_file(path), "size": path.stat().st_size}
    pi_env = {}
    for arch, raw in (("x64", args.pi_env_x64), ("arm64", args.pi_env_arm64),
                      ("riscv64", args.pi_env_riscv64)):
        if raw:
            p = Path(raw)
            pi_env[arch] = {"sha256": sha256_file(p), "size": p.stat().st_size}

    manifest = {
        "name": "pi-roam-hydra",
        "version": args.version,
        "cosmopolitan": args.cosmopolitan_version,
        "cargoOil": args.cargo_oil_version or None,
        "payloads": payloads,
        "piEnv": pi_env,
    }
    sbom = build_sbom(
        version=args.version, payloads=payloads, lock_path=args.cargo_lock,
        cosmopolitan_version=args.cosmopolitan_version,
        cargo_oil_version=args.cargo_oil_version, pi_env=pi_env)
    sbom_text = json.dumps(sbom, indent=2, sort_keys=True) + "\n"
    manifest_text = json.dumps(manifest, indent=2, sort_keys=True) + "\n"
    problems = check_sbom_text(sbom_text, manifest)
    if problems:
        print("SBOM self-check failed: " + "; ".join(problems), file=sys.stderr)
        return 1

    # Generated header pins payload hashes into the stub.
    header = out / "ape-payload.h"
    header.write_text(
        "/* generated by build-ape.py; do not edit */\n"
        f'#define APE_VERSION "{args.version}"\n'
        f'#define APE_COSMOPOLITAN_VERSION "{args.cosmopolitan_version}"\n'
        f'#define APE_SHA256_X64 "{payloads["x64"]["sha256"]}"\n'
        f'#define APE_SIZE_X64 {payloads["x64"]["size"]}ULL\n'
        f'#define APE_SHA256_ARM64 "{payloads["arm64"]["sha256"]}"\n'
        f'#define APE_SIZE_ARM64 {payloads["arm64"]["size"]}ULL\n')

    ape = out / "pi-roam-hydra.ape"
    subprocess.run(
        [args.cosmocc, "-Os", "-mcosmo", f"-I{out}", "-o", str(ape),
         str(HERE / "stub.c")],
        check=True)
    # Append payloads + manifest + SBOM to the APE zip store (deflated;
    # zipos inflates transparently for the stub).
    with zipfile.ZipFile(ape, "a", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for arch in ("x64", "arm64"):
            info = zipfile.ZipInfo(f"payload/linux-{arch}/pi-roam-hydra", EPOCH)
            info.external_attr = 0o755 << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(info, payload_paths[arch].read_bytes())
        for name, text in (("manifest.json", manifest_text),
                           ("sbom.spdx.json", sbom_text)):
            info = zipfile.ZipInfo(name, EPOCH)
            info.external_attr = 0o644 << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(info, text)
    ape.chmod(0o755)
    (out / "pi-roam-hydra-universal.spdx.json").write_text(sbom_text)
    (out / "manifest.json").write_text(manifest_text)

    # Universal tarball: APE (x64+arm64) + riscv64 payload + dispatch.
    dispatch = (HERE / "dispatch.sh").read_text() \
        .replace("__VERSION__", args.version) \
        .replace("__RISCV_SHA256__",
                 payloads.get("riscv64", {}).get("sha256", ""))
    tarball = out / "pi-roam-hydra-linux-universal.tar.gz"
    members = [
        ("pi-roam-hydra", dispatch.encode(), 0o755),
        ("pi-roam-hydra.ape", ape.read_bytes(), 0o755),
        ("manifest.json", manifest_text.encode(), 0o644),
        ("sbom.spdx.json", sbom_text.encode(), 0o644),
    ]
    if args.riscv64:
        members.append(("pi-roam-hydra-linux-riscv64",
                        payload_paths["riscv64"].read_bytes(), 0o755))
    sums = "".join(f"{sha256_bytes(data)}  {name}\n"
                   for name, data, _ in members)
    members.append(("SHA256SUMS", sums.encode(), 0o644))
    with tarfile.open(tarball, "w:gz", compresslevel=9) as tar:
        for name, data, mode in members:
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mode = mode
            info.mtime = 0
            info.uid = info.gid = 0
            info.uname = info.gname = ""
            import io
            tar.addfile(info, io.BytesIO(data))
    print(f"ape: {ape} ({ape.stat().st_size} bytes)")
    print(f"tarball: {tarball} ({tarball.stat().st_size} bytes)")
    print(f"sbom: {out / 'pi-roam-hydra-universal.spdx.json'}")
    return 0


def check_sbom_text(sbom_text: str, manifest: dict) -> list:
    import tempfile
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
        f.write(sbom_text)
        path = Path(f.name)
    try:
        return check_sbom(path, manifest)
    finally:
        path.unlink(missing_ok=True)


def check_sbom_cli(argv) -> int:
    """build-ape.py check-sbom SBOM MANIFEST — fail on missing/stale SBOM."""
    if len(argv) != 2:
        print("usage: build-ape.py check-sbom SBOM.spdx.json MANIFEST.json",
              file=sys.stderr)
        return 2
    sbom_path, manifest_path = Path(argv[0]), Path(argv[1])
    if not sbom_path.is_file():
        print(f"SBOM missing: {sbom_path}", file=sys.stderr)
        return 1
    manifest = json.loads(manifest_path.read_text())
    problems = check_sbom(sbom_path, manifest)
    for problem in problems:
        print(f"SBOM: {problem}", file=sys.stderr)
    if problems:
        return 1
    print(f"SBOM ok: {sbom_path}")
    return 0


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "check-sbom":
        raise SystemExit(check_sbom_cli(sys.argv[2:]))
    raise SystemExit(main())
