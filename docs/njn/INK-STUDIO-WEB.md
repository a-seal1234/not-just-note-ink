# Ink Studio — web side (GitHub Pages build)

A guide to the **web** build of Ink Studio that is published for testing and sharing.
The master task board is the umbrella-root `TASKS.md` (outside the repos); task records
live under `docs/njn/tasks/` in this repo. The hub board (`not-just-note-main/TASKS.md`)
is the historical record through 2026-12-19.

## What and where

| | |
|---|---|
| App | Ink Studio — a painting app, compiled to web/WASM |
| Our repo | [`a-seal1234/not-just-note-ink`](https://github.com/a-seal1234/not-just-note-ink) — **public** |
| Upstream | [`praisesora/inkstudio`](https://github.com/praisesora/inkstudio) — reference only; never push to it |
| Checkout | this repo — stable from `main`, active work on `stage1/collab-android-rawbody` |
| Live URLs | stable <https://a-seal1234.github.io/not-just-note-ink/> · beta <https://a-seal1234.github.io/not-just-note-ink/beta/> |
| Why it exists | shared with testers to validate the web canvas on real devices (Xiaomi Pad 8, desktop) |

## Requirement: WebGPU

The web engine needs **WebGPU**. Where a browser has no WebGPU adapter the app shows an
unsupported-gate card instead of a blank canvas. On a desktop whose discrete GPU is fully
occupied by another workload, the `~/.local/bin/brave-amd` / `chromium-amd` wrappers
(AMD iGPU + Vulkan flags) are the workaround — details in `TASKS.md`.

## Build

Run from this repo's checkout:

```bash
npm run build:wasm:web        # wasm-pack builds crates/ink-wasm → src/wasm-pkg
INK_WEB_TARGET=1 INK_WEB_BASE=/not-just-note-ink/ npx vite build        # stable base → dist/
INK_WEB_TARGET=1 INK_WEB_BASE=/not-just-note-ink/beta/ npx vite build   # beta base → dist/
```

`INK_WEB_BASE` is required because GitHub Pages serves this repo under the
`/not-just-note-ink/` sub-path (the beta path adds `/beta/`). For root hosting use plain
`npm run build:web` (no base).

## Deploy to GitHub Pages

The deploy is a manual publish action: run `.github/workflows/deploy-gh-pages.yml` via
**workflow_dispatch** (on `main`). It takes two inputs — `stable_ref` (default `main`) and
`beta_ref` (default `stage1/collab-android-rawbody`) — and builds both refs in the same
run into one combined `pages-dist/` artifact: stable at the site root with base
`/not-just-note-ink/`, beta under `beta-src/` with base `/not-just-note-ink/beta/`, then a
single `upload-pages-artifact` + `actions/deploy-pages`. Both paths are live within a few
minutes: <https://a-seal1234.github.io/not-just-note-ink/> and
<https://a-seal1234.github.io/not-just-note-ink/beta/>.

The two paths share one origin, so they share OPFS storage **by design**. There is no
service worker anywhere in `src/`; GitHub Pages ignores `public/_headers`, and the engine
is single-threaded — no SharedArrayBuffer/crossOriginIsolated needed; WebGPU works on
Pages' real HTTPS without COOP/COEP. The legacy `gh-pages`-branch deploy and the
landing-page `pages.yml` workflow were removed in the 2026-12-18 reorg.

## Alternative: Cloudflare Pages

`scripts/build-cloudflare.sh` produces `dist/` for a Cloudflare Pages project (build command
`bash scripts/build-cloudflare.sh`, output directory `dist`). It installs Rust + wasm-pack
itself because the Cloudflare build container ships neither. Expect a multi-minute first
build. `INK_WEB_BASE` defaults to `/`, so this path is unchanged by the dual-path workflow.

## Notes

- The landing-page workflow (`pages.yml`) was deleted in the 2026-12-18 reorg; `site/`
  remains in the tree untouched. `deploy-gh-pages.yml` solely owns the Pages site.
- Recent web-side work (PDF Core MVP, continuous scroll, vector PDF export, SVG import) is
  recorded on the umbrella-root master board and in `docs/njn/tasks/`.