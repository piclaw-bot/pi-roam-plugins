#!/bin/sh
# pi-roam-hydra universal dispatch (linux x64 / arm64 / riscv64).
# x64 and arm64 run the APE trampoline; riscv64 has no APE fat binary, so
# it runs the native payload after checksum verification. Arguments,
# environment and stdin pass through untouched (pairing records and tokens
# are never placed in argv by this script).
set -eu
version='__VERSION__'
riscv_sha256='__RISCV_SHA256__'
dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
case $(uname -m) in
x86_64|amd64|aarch64|arm64)
    # Direct exec needs binfmt_misc; the shell prologue always works.
    exec /bin/sh "$dir/pi-roam-hydra.ape" "$@"
    ;;
riscv64)
    bin="$dir/pi-roam-hydra-linux-riscv64"
    if [ ! -f "$bin" ]; then
        echo "pi-roam-hydra: riscv64 payload missing from this bundle" >&2
        exit 126
    fi
    if command -v sha256sum >/dev/null 2>&1; then
        actual=$(sha256sum -- "$bin" | awk '{print $1}')
    elif command -v shasum >/dev/null 2>&1; then
        actual=$(shasum -a 256 -- "$bin" | awk '{print $1}')
    else
        echo "pi-roam-hydra: sha256sum required to verify the riscv64 payload" >&2
        exit 126
    fi
    if [ "$actual" != "$riscv_sha256" ]; then
        echo "pi-roam-hydra: riscv64 payload checksum mismatch; refusing to run" >&2
        exit 126
    fi
    chmod +x "$bin" 2>/dev/null || true
    PI_HYDRA_APE="dispatch-$version" exec "$bin" "$@"
    ;;
*)
    echo "pi-roam-hydra: unsupported architecture: $(uname -m)" >&2
    exit 126
    ;;
esac
