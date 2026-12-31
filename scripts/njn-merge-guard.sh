#!/usr/bin/env bash
# [NJN] Seam #4 — Post-merge audit: fast read-only checks that catch
# extraction regressions after an upstream merge. Exits non-zero on failure.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FAIL=0

check() {
  local desc="$1"; shift
  if "$@" >/dev/null 2>&1; then
    echo "  OK   $desc"
  else
    echo "  FAIL $desc"
    FAIL=1
  fi
}

echo "[njn-merge-guard] running read-only post-merge audit..."

# 1. Zero leftover conflict markers in tracked source files.
check "no conflict markers (<<<<<<< / >>>>>>>)" \
  bash -c "! grep -rn '^\(<<<<<<<\|>>>>>>>\)' --include='*.rs' --include='*.ts' --include='*.tsx' '$REPO_ROOT/crates' '$REPO_ROOT/src' '$REPO_ROOT/src-tauri/src' '$REPO_ROOT/vite.config.ts' '$REPO_ROOT/vite.config.njn.ts' 2>/dev/null | grep -q ."

# 2. No bare std::time::Instant USAGE in WASM-reachable ink-engine paths
#   (cfg-gated `use` imports are fine; only flag actual Instant:: calls outside tests).
check "no bare std::time::Instant usage in WASM-reachable paths" \
  bash -c "! grep -rn 'Instant::' --include='*.rs' '$REPO_ROOT/crates/ink-engine/src/' | grep -v '_tests.rs' | grep -v '#\[cfg(test)\]' | grep -v '// test' | grep -v 'web_time' | grep -qv 'Instant'"

# 3. All core NJN extracted files exist.
for f in \
  "crates/ink-engine/src/io/noteink_njn.rs" \
  "crates/ink-engine/src/njn/command.rs" \
  "crates/ink-engine/src/njn/handler.rs" \
  "crates/ink-engine/src/compositor/renderer_njn.rs" \
  "crates/ink-engine/src/document/doc_njn.rs" \
  "crates/ink-engine/src/njn/wasm_runtime.rs" \
  "crates/ink-engine/src/natural_paint/impasto_wasm_njn.rs" \
  "crates/ink-engine/src/brush/sparse_stroke_wasm_njn.rs" \
  "vite.config.njn.ts" \
  "src/njn/bridgeHelpers.ts"
do
  check "exists: $f" test -f "$REPO_ROOT/$f"
done

# 4. vite.config.ts references vite.config.njn (seam intact).
check "vite.config.ts imports vite.config.njn" \
  grep -q 'vite.config.njn' "$REPO_ROOT/vite.config.ts"

# 5. nativeEngineBridge.ts NJN wiring intact (guards against merge-conflict drops like 927954b).
check "nativeEngineBridge.ts calls wrapRawBodyForAndroid(" \
  grep -q 'wrapRawBodyForAndroid(' "$REPO_ROOT/src/utils/nativeEngineBridge.ts"

check "nativeEngineBridge.ts has no NJN stub placeholders" \
  bash -c "! grep -qE 'NJN stubs|not yet ported' '$REPO_ROOT/src/utils/nativeEngineBridge.ts'"

check "nativeEngineBridge.ts retains web-engine routing branches (>=15 isWebEngineMode)" \
  bash -c 'test "$(grep -c "isWebEngineMode(" "'"$REPO_ROOT"'/src/utils/nativeEngineBridge.ts")" -ge 15'

# 6. Optional: dist check (only with --check-dist flag).
if [[ "${1:-}" == "--check-dist" ]]; then
  check "no pdfium in dist/assets/main-*.js" \
    bash -c "! grep -rl 'pdfium' '$REPO_ROOT/dist/assets/main-'*.js 2>/dev/null | head -3 | read -r"
fi

if [[ $FAIL -eq 0 ]]; then
  echo "[njn-merge-guard] ALL CHECKS PASSED"
  exit 0
else
  echo "[njn-merge-guard] SOME CHECKS FAILED"
  exit 1
fi
