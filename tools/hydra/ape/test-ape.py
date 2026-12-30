#!/usr/bin/env python3
"""Tests for the APE trampoline packaging (no cosmocc required).

Builds the stub natively, appends fake payloads as stored zip entries, and
checks extraction, checksum refusal, cache reuse, dispatch and SBOM
validation. Run: python3 tools/hydra/ape/test-ape.py
"""
import hashlib
import json
import os
import subprocess
import sys
import tarfile
import tempfile
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import importlib.util

spec = importlib.util.spec_from_file_location("build_ape", HERE / "build-ape.py")
build_ape = importlib.util.module_from_spec(spec)
spec.loader.exec_module(build_ape)

FAKE = {
    "x64": b"#!/bin/sh\necho payload-x64 \"$@\"\ncat\n",
    "arm64": b"#!/bin/sh\necho payload-arm64\n",
    "riscv64": b"#!/bin/sh\necho payload-riscv64 \"$@\"\n",
}


def run(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, **kw)


def main() -> int:
    failures = []

    def check(name, cond, detail=""):
        print(f"{'ok' if cond else 'FAIL'} - {name}" + (f" ({detail})" if detail and not cond else ""))
        if not cond:
            failures.append(name)

    with tempfile.TemporaryDirectory() as td:
        td = Path(td)
        payloads = {}
        for arch, data in FAKE.items():
            p = td / arch
            p.write_bytes(data)
            p.chmod(0o755)
            payloads[arch] = {"sha256": hashlib.sha256(data).hexdigest(),
                              "size": len(data)}
        # Native stub build with pinned hashes.
        header = td / "ape-payload.h"
        header.write_text(
            '#define APE_VERSION "9.9.9"\n'
            '#define APE_COSMOPOLITAN_VERSION "5.1.0"\n'
            f'#define APE_SHA256_X64 "{payloads["x64"]["sha256"]}"\n'
            f'#define APE_SIZE_X64 {payloads["x64"]["size"]}ULL\n'
            f'#define APE_SHA256_ARM64 "{payloads["arm64"]["sha256"]}"\n'
            f'#define APE_SIZE_ARM64 {payloads["arm64"]["size"]}ULL\n')
        stub = td / "pi-roam-hydra.ape"
        cc = os.environ.get("CC", "cc")
        r = run([cc, "-Os", "-Wall", "-Wextra", f"-I{td}", "-o", str(stub),
                 str(HERE / "stub.c")])
        check("stub compiles natively", r.returncode == 0, r.stderr[-500:])
        if r.returncode != 0:
            return 1
        with zipfile.ZipFile(stub, "a", zipfile.ZIP_STORED) as z:
            for arch in ("x64", "arm64"):
                z.writestr(f"payload/linux-{arch}/pi-roam-hydra", FAKE[arch])
        stub.chmod(0o755)
        env = {**os.environ, "XDG_CACHE_HOME": str(td / "cache")}

        r = run([str(stub), "--ape-info"], env=env)
        check("--ape-info identifies trampoline",
              r.returncode == 0 and "APE trampoline 9.9.9" in r.stdout, r.stdout)
        r = run([str(stub), "--version"], input="stdin-data\n", env=env)
        check("payload exec with argv+stdin passthrough",
              r.returncode == 0 and "payload-x64 --version" in r.stdout
              and "stdin-data" in r.stdout, r.stdout + r.stderr)
        cached = list((td / "cache").rglob("pi-roam-hydra"))
        check("content-addressed cache extraction",
              len(cached) == 1 and payloads["x64"]["sha256"] in str(cached[0]))
        check("cache permissions private",
              cached and oct(cached[0].stat().st_mode & 0o777) == "0o700")
        r = run([str(stub), "--version"], input="", env=env)
        check("second run reuses cache", r.returncode == 0, r.stderr)

        # Corrupt the cached payload: stub must re-extract, not exec it.
        cached[0].write_bytes(b"#!/bin/sh\necho CORRUPT\n")
        r = run([str(stub)], input="", env=env)
        check("corrupt cache re-extracted",
              "payload-x64" in r.stdout and "CORRUPT" not in r.stdout, r.stdout)

        # Corrupt the embedded payload: checksum refusal, no exec.
        bad = td / "bad.ape"
        bad.write_bytes(stub.read_bytes())
        with zipfile.ZipFile(bad, "a", zipfile.ZIP_STORED) as z:
            pass
        data = bytearray(bad.read_bytes())
        idx = data.find(b"payload-x64")
        data[idx] = ord("X")
        bad.write_bytes(bytes(data))
        bad.chmod(0o755)
        env2 = {**os.environ, "XDG_CACHE_HOME": str(td / "cache2")}
        r = run([str(bad)], input="", env=env2)
        check("corrupt embedded payload refused",
              r.returncode != 0 and "checksum mismatch" in r.stderr,
              r.stdout + r.stderr)

        # SBOM generation + validation.
        manifest = {"version": "9.9.9", "cosmopolitan": "5.1.0",
                    "cargoOil": "0.4.0", "payloads": payloads, "piEnv": {}}
        sbom = build_ape.build_sbom(
            version="9.9.9", payloads=payloads,
            lock_path=HERE.parent / "Cargo.lock",
            cosmopolitan_version="5.1.0", cargo_oil_version="0.4.0",
            pi_env={})
        sbom_path = td / "sbom.spdx.json"
        sbom_path.write_text(json.dumps(sbom))
        check("SBOM validates against manifest",
              build_ape.check_sbom(sbom_path, manifest) == [],
              str(build_ape.check_sbom(sbom_path, manifest)))
        tampered = json.loads(json.dumps(manifest))
        tampered["payloads"]["riscv64"]["sha256"] = "0" * 64
        check("SBOM mismatch detected",
              build_ape.check_sbom(sbom_path, tampered) != [])
        names = {p["name"] for p in sbom["packages"]}
        check("SBOM covers cargo graph + tools",
              {"iroh", "tokio", "cosmopolitan", "cargo-oil"} <= names)

        # Dispatch script: riscv checksum gate (simulate via uname shim).
        dispatch = (HERE / "dispatch.sh").read_text() \
            .replace("__VERSION__", "9.9.9") \
            .replace("__RISCV_SHA256__", payloads["riscv64"]["sha256"])
        bundle = td / "bundle"
        bundle.mkdir()
        (bundle / "pi-roam-hydra").write_text(dispatch)
        (bundle / "pi-roam-hydra").chmod(0o755)
        (bundle / "pi-roam-hydra-linux-riscv64").write_bytes(FAKE["riscv64"])
        (bundle / "pi-roam-hydra-linux-riscv64").chmod(0o755)
        shim = td / "shim"
        shim.mkdir()
        (shim / "uname").write_text("#!/bin/sh\necho riscv64\n")
        (shim / "uname").chmod(0o755)
        env3 = {**os.environ, "PATH": f"{shim}:{os.environ['PATH']}"}
        r = run([str(bundle / "pi-roam-hydra"), "--version"], env=env3)
        check("dispatch riscv64 verified exec",
              r.returncode == 0 and "payload-riscv64" in r.stdout,
              r.stdout + r.stderr)
        (bundle / "pi-roam-hydra-linux-riscv64").write_bytes(b"tampered")
        r = run([str(bundle / "pi-roam-hydra")], env=env3)
        check("dispatch riscv64 tamper refused",
              r.returncode != 0 and "checksum mismatch" in r.stderr, r.stderr)

    print(f"\n{len(failures)} failure(s)" if failures else "\nall ok")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
