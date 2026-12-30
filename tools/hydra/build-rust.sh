#!/bin/sh
# Build Hydra's Rust code through Oak Oil (cargo-oil) when available, with
# stock Cargo as the fallback. Oak Oil executes Cargo's own plan against a
# content-addressed store (~/.oakoil or $OAKOIL_HOME), so dependency
# artifacts are shared across worktrees/target dirs instead of recompiled;
# its output is byte-identical to stock Cargo and the target dir stays
# stock-compatible. It is experimental and only wins with a warm store, so:
#   HYDRA_CARGO_OIL=0   force stock Cargo
#   HYDRA_CARGO_OIL=1   require cargo-oil (fail if absent)
#   unset               use cargo-oil if present, else stock Cargo
# Any cargo-oil failure retries once with stock Cargo (a genuine compile
# error then fails again, unchanged). Release publication builds keep the
# same path: the store is a cache, never a source of truth, and CI verifies
# the resulting archive exactly as before.
set -u
manifest_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

run_stock() {
    exec cargo "$@"
}

case ${HYDRA_CARGO_OIL:-auto} in
0) run_stock "$@" ;;
1)
    command -v cargo-oil >/dev/null 2>&1 || {
        echo 'build-rust.sh: HYDRA_CARGO_OIL=1 but cargo-oil is not installed' >&2
        exit 1
    }
    ;;
auto)
    command -v cargo-oil >/dev/null 2>&1 || run_stock "$@"
    ;;
*)
    echo "build-rust.sh: HYDRA_CARGO_OIL must be 0, 1 or unset" >&2
    exit 2
    ;;
esac

# cargo-oil locates the workspace from the cwd and does not honour
# --target-dir; run from the manifest dir and let CARGO_TARGET_DIR rule.
# OAKOIL_SYNC_STORE makes store writes finish before we return, which CI
# cache snapshotting depends on. CARGO_INCREMENTAL=0 is Oak Oil's
# byte-identical oracle mode and the right mode for release builds anyway.
cd "$manifest_dir" || exit 1
# Drop --manifest-path (we are in the manifest dir; cargo-oil plans from cwd).
count=$#
i=0
while [ "$i" -lt "$count" ]; do
    case $1 in
    --manifest-path) shift 2; count=$((count - 2)) ;;
    --manifest-path=*) shift; count=$((count - 1)) ;;
    *) set -- "$@" "$1"; shift; i=$((i + 1)) ;;
    esac
done
OAKOIL_SYNC_STORE=${OAKOIL_SYNC_STORE:-1} \
OAKOIL_GC=${OAKOIL_GC:-off} \
CARGO_INCREMENTAL=${CARGO_INCREMENTAL:-0} \
    cargo oil "$@"
status=$?
if [ "$status" -ne 0 ]; then
    echo "build-rust.sh: cargo-oil failed ($status); retrying with stock Cargo" >&2
    run_stock "$@"
fi
