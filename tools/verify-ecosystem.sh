#!/usr/bin/env bash
# Linux: exercise both installed XPIs, not development symlinks or the user's profile.
set -euo pipefail
neo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
bases="$(cd -- "$neo/../Zotero-Bases" && pwd)"
workspace="$(dirname -- "$neo")"
WORKBENCH_ENGINE_ROOT="$(realpath -- "${WORKBENCH_ENGINE_ROOT:-$workspace/pdf-figures}")"
lab="$workspace/figure-lab"
if [[ ! -d $lab ]]; then
  lab="$WORKBENCH_ENGINE_ROOT/.local-archive/figure-lab"
fi
WORKBENCH_VAULT="$(realpath -- "${WORKBENCH_VAULT:-$lab/Vault/dev}")"
WORKBENCH_MODEL="$(realpath -- "${WORKBENCH_MODEL:-$WORKBENCH_ENGINE_ROOT/build/v4/vision/model.onnx}")"
ZOTERO_DIR="$(realpath -- "${ZOTERO_DIR:-$bases/build/host/app}")"
export WORKBENCH_ENGINE_ROOT WORKBENCH_VAULT WORKBENCH_MODEL ZOTERO_DIR
export ZOTERO_NEO_ZOTERO_EXE="$ZOTERO_DIR/zotero"
export NEO_XPI="$neo/build/zotero-neo.xpi" BASES_XPI="$bases/build/zotero-bases.xpi"
if [[ -z ${XVFB_ROOT:-} && ! -x /usr/bin/Xvfb ]]; then
  XVFB_ROOT="$WORKBENCH_ENGINE_ROOT/build/zotero-figure/run/assets/xvfb-root"
fi
mounts=()
if [[ -n ${XVFB_ROOT:-} ]]; then
  export XVFB_ROOT="$(realpath -- "$XVFB_ROOT")"
  mounts=(--overlay-src /usr/bin --overlay-src "$XVFB_ROOT/usr/bin" --ro-overlay /usr/bin)
fi
cd "$neo"
mkdir -p build

workbench() (
  npm run build:workbench
  # The pinned scorer resolves Judge via a fixed sibling path, independent of
  # WORKBENCH_VAULT. Only remove a temporary link created by this invocation.
  local link="$workspace/figure-lab"
  if [[ ! -e $link && ! -L $link && -d $lab ]]; then
    ln -sT -- "$lab" "$link"
    trap 'if [[ -L $link && $(readlink -- "$link") == "$lab" ]]; then unlink -- "$link"; fi' EXIT
  fi
  TMPDIR=/tmp npm run test:workbench
)

model_manager() {
  # Only loopback (Gecko RDP and the local model server); private X socket and temporary HOME.
  bwrap --unshare-net --unshare-pid --die-with-parent --ro-bind / / --dev /dev --proc /proc \
    --bind "$neo/build" "$neo/build" --tmpfs /tmp "${mounts[@]}" \
    --setenv TMPDIR /tmp --setenv GDK_BACKEND x11 --setenv LIBGL_ALWAYS_SOFTWARE 1 \
    --unsetenv WAYLAND_DISPLAY --unsetenv DISPLAY /usr/bin/bash -ec '
      mkdir -m 1777 /tmp/.X11-unix
      export XDG_RUNTIME_DIR="$(mktemp -d)"
      coproc SCREEN { LD_LIBRARY_PATH="${XVFB_ROOT:-}/usr/lib" /usr/bin/Xvfb -displayfd 1 -screen 0 1920x1200x24 -nolisten tcp -extension GLX; }
      read -r -t 10 -u "${SCREEN[0]}" display
      export DISPLAY=:$display
      exec "$1" tools/verify-workbench.mjs --model-manager
    ' verify-model "$(node -p 'process.execPath')"
}

case "${1:-}" in
  --model-manager) model_manager; exit ;;
  --workbench) workbench; exit ;;
  '') ;;
  *) echo 'Usage: bash tools/verify-ecosystem.sh [--model-manager|--workbench]' >&2; exit 2 ;;
esac
npm run verify
workbench
npm --prefix "$bases" run verify
node tools/dry-run-release.mjs "$(mktemp -d "$neo/build/channel-check.XXXXXX")/artifacts"
model_manager
npm --prefix "$bases" run audit:phase2
npm --prefix "$bases" run audit:dual
stat -c '%n %s bytes' "$NEO_XPI" "$BASES_XPI"
sha256sum "$NEO_XPI" "$BASES_XPI"
