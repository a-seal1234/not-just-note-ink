# Not Just Note — Ink

Fork of [Ink Studio](https://github.com/praisesora/inkstudio) carrying the web/WASM +
Android/Tauri work for the Not Just Note family (upstream product docs and attribution
are kept below).

- **Live WebGPU builds:** GitHub Pages, dual-path via `.github/workflows/deploy-gh-pages.yml`
  (workflow_dispatch): stable <https://a-seal1234.github.io/not-just-note-ink/> (branch `main`)
  and beta <https://a-seal1234.github.io/not-just-note-ink/beta/> (branch
  `stage1/collab-android-rawbody`, the active work branch)
- **Sibling repos:** [not-just-note-main](https://github.com/a-seal1234/not-just-note-main)
  (hub: roadmap, task board, Krita patch series) ·
  [not-just-note-krita](https://github.com/a-seal1234/not-just-note-krita) (Krita fork, branch `pen-pdf`)
- **Docs:** `docs/njn/` — web build guide `docs/njn/INK-STUDIO-WEB.md`, task records
  `docs/njn/tasks/TASK-*`
- **Status (2026-12-23):** branch `stage1/collab-android-rawbody` @ `7064200` (pushed) —
  TASK-214 PDF Core MVP (PDFium WASM worker render with selectable text, Start-from-PDF
  notebooks, per-page dimensions, engine-backed PdfLinked layers, page navigation),
  continuous scroll Phase 1A→3 + quick layout switcher, blank-notebook canvas fix +
  vector-layer default, full-vector hybrid PDF export with OCG layer, and SVG drop import
  as an editable vector layer. Earlier (2026-12-18, device-verified on Pad 8): web OPFS
  persistence + crash restore, canvas/paper texture restore, collab web parity, Android
  3D-bake raw-body IPC envelope + BG restore.
- **Caveats (beta, updated 2026-12-23):** Vector Layer core is exposed (creation button,
  type badge, cap/join brush controls, incremental web bake with PDF-parity outlines,
  labeled "Export PDF" button in the notebook chrome). Still open: live in-stroke vector
  preview on web, web bake for collab-hydrated strokes, bezier-handle fidelity in the
  shared outline pipeline; web PNG export is still blocked on the window engine (deferred
  to the Parity Audit round — the error message now explains what works instead); the
  2-peer GPU smoke test is pending.

# Ink Studio

A free and open source painting app for Windows, macOS and Linux. Illustration, comics, animation, 3D figures to draw from, and drawing with friends on the same canvas.

No subscription, no account, no AI features. It runs offline on your own machine.

[Website](https://praisesora.github.io/inkstudio/) · [Download](https://github.com/praisesora/inkstudio/releases/latest) · [Changelog](./CHANGELOG.md) · [Discord](https://discord.gg/37dYhgBePe) · [X](https://x.com/inkstudio_app) · [Report a bug](https://github.com/praisesora/inkstudio/issues)

![Ink Studio workspace](./docs/images/01-workspace.webp)

## Download

The current version is **2.4.0**. Get it from the [website](https://praisesora.github.io/inkstudio/) or [GitHub Releases](https://github.com/praisesora/inkstudio/releases/latest).

| Your system | File to take | Updates |
| --- | --- | --- |
| Windows 10 or 11 | `…_x64-setup.exe` (installer) | Itself |
| Windows, no install | `…_x64-portable.zip` | By hand |
| Mac with Apple Silicon (M1 or newer), beta | `…_aarch64.dmg` | Shows a link |
| Linux, any distro | `….AppImage` | Itself |
| Ubuntu, Debian, Mint | `….deb` | Shows a link |
| Fedora | `….rpm` | Shows a link |

**On macOS** (beta), Ink Studio needs a Mac with Apple Silicon (M1 or newer) and macOS 12 or later. Intel Macs are not supported. It draws with Metal, and drawing tablets work with pressure, tilt, rotation and the eraser end. You get the native menu bar, and shortcuts use `Cmd` instead of `Ctrl`.

The beta isn't notarized by Apple yet, so macOS blocks it the first time you open it. Drag Ink Studio into Applications, then run this once in Terminal:

```bash
xattr -cr "/Applications/Ink Studio.app"
```

Not on Mac yet: CPU mode, updates that install themselves (download the new `.dmg` instead), and recording the whole app window in a time-lapse.

**On Linux** (64-bit), Ink Studio runs on both Wayland and X11 and draws with Vulkan. Drawing tablets work with pressure, tilt, rotation, barrel buttons and the eraser end. Timelapse recording needs `ffmpeg`. If the window is blank or flickers on an NVIDIA card under Wayland, try the `Interface Renderer (WebKit)` setting in `Preferences` → `Performance`.

On Windows and Linux, if your graphics card can't run the canvas, the app draws on the processor instead (CPU mode). If a broken graphics driver crashes it on startup, the next launch opens in CPU mode and tells you what doesn't work there. Still stuck? Hit `Copy Diagnostics` and post it in an issue or on Discord.

## What's in it

**Brushes.** 58 built-in brushes and 3 erasers, from everyday round brushes and airbrushes to oils and pencils. Brush Studio lets you tweak everything with a live scratchpad: pressure curves per brush, dual tips, ribbon brushes, tilt and twist. In the `Tip` tab you can pick a tip from the gallery, import a picture as a tip, or just box-select part of your canvas and turn it into one. Brushes save as `.inkb`, and Clip Studio `.sut` brushes and `.sutg` brush packs import directly. If Clip Studio Paint is on your computer, `File` → `Import from Clip Studio...` brings in all its brushes and added fonts at once. Line art brushes that follow pen pressure start and end in a sharp point, and you can save your own erasers too.

**Color that mixes like paint.** Blue and yellow give you green, not gray. This works in brushes, smudge, blur and gradients. Impasto adds actual relief to thick strokes. For picking colors there's a wheel, sliders, a 3D color sphere, color sets (`.cls` from Clip Studio works too), and a history of everything you've used. `Shift+Y` flips the canvas to grayscale to check values.

**Editing.** Selections, Lasso Fill and Lasso Erase, Liquify (current layer, selected layers or everything visible), Puppet Warp, Mesh and Cage transforms, retouch tools, vector layers, adjustment layers (curves, levels, gradient map, posterization and more) and filters with live preview (HSV/HSL by color range, color balance, sharpen, color to alpha, halftone, oil paint and more). Fill handles gaps in lineart and can paint whatever area you missed, and the Easy Fill Brush fills every area you drag it across. Rotate and flip layers, merge the selected layers or everything visible, crop to selection, and there's a canvas grid that never ends up in your exports. Images you drop or paste in open in Free Transform, with `Fit` and `Fill` buttons. You can save your own layer tint color pairs.

**Comics.** Keep a whole comic in one project: a `Pages` panel with facing pages and spreads, print guides for bleed and trim, page numbers, and export to PNG, JPEG, CBZ or PDF. Clip Studio multi-page works (`.cmc`) open as projects too. For the pages themselves there are frame border folders with panels you can reshape by dragging (the gutters stay even), horizontal and vertical text (with tate-chu-yoko, 縦中横), your own font files without installing them, screentones that follow Clip Studio's rules, perspective rulers (1, 2 or 3 points) with brush snapping, symmetry ruler.

**3D figures.** Drag a mannequin, a hand or a head from the `3D Materials` panel onto the canvas and draw over it. You pose them by hand: pull the limbs, turn single joints, bend the fingers, and elbows and knees only bend the way they should. Sliders change the body (gender, age, muscle, weight), and the heads have over 100 more for the face and expression. One click shows the same figure, hand or head as bones, in the same pose. Save your own poses, faces and bodies as presets. Several models can stand in one scene, and there are simple shapes for blocking out perspective, or bring your own `.glb`, `.gltf` or `.obj`.

**3D Studio.** A separate panel for studying light. Two Asaro heads made of planes (male and female) or your own model, up to 8 lights, PBR / ink / B&W shading, and the result goes straight onto a layer or into References.

**Animation.** Frame-by-frame timeline with onion skin. Drag cels around, stretch them to hold longer, split and duplicate them at the playhead, select several at once. Move, scale and turn a layer or a whole folder between keys with easing. Give a symbol several drawings and pick one per frame, so you can build rigs out of nested folders. Cels can stay together in one folder instead of filling up the layer list. Add sound, and a camera that moves, zooms and rotates. Exports to GIF, APNG, WebM, MP4, MOV (ProRes 4444 with transparency, for video editors) or a PNG sequence, with motion blur if you want it.

**Time-lapse.** Records while you draw. You can preview it in the app before exporting, pick the capture area (just the artwork, your view, or the whole window) and add a watermark.

**Drawing together.** Start a room and send the code (`INK-XXXX-XXXXXX`) or an invite link. Everyone sees each other's strokes (while they're still being drawn) and cursors live, there's a chat, roles (host / editor / viewer), layer locking, and you can grab someone else's brush to try it out. Several people can paint on the same layer or mask at once, and what you draw while the connection is down is sent when it comes back. For that, everyone in the room needs 2.4 or newer.

**Making it your own.** Several themes (Ink Noir, Studio Grey, Graphite Atelier, Obsidian OLED, Studio Neutral 18%, Warm Paper Light, Daylight Crisp) with fine-tuning for brightness, contrast, warmth and accent color, plus saving your own. Workspace presets in the style of Photoshop, Clip Studio, Adobe Animate, OpenToonz and others, panels you can undock or split, a left-handed mirror layout, and Focus Mode on `Tab`. Every shortcut can be remapped, including toggling individual panels, with ready presets for Photoshop, Clip Studio Paint and Krita keys, and there's a visual keyboard map. Quick Access holds your favorite tools, brushes, panels and menu commands. `Ctrl+F` searches all commands. Touchscreens and gestures are supported.

Languages: English, Japanese, Spanish.

## Screenshots

| Warm Paper Light | Clip Studio layout |
| :---: | :---: |
| ![Warm Paper Light theme](./docs/images/02-light-theme.webp) | ![Clip Studio layout](./docs/images/05-clip-studio.webp) |

| Focus Mode | Black and white manga page |
| :---: | :---: |
| ![Focus Mode](./docs/images/04-focus-mode.webp) | ![Manga page](./docs/images/08-manga-studio.webp) |

| Brush Studio | Drawing together |
| :---: | :---: |
| ![Brush Studio with an impasto oil brush](./docs/images/06-brush-studio.webp) | ![Collaborative room with two people](./docs/images/09-collab.webp) |

| Appearance Studio | 3D color sphere | 3D head |
| :---: | :---: | :---: |
| ![Appearance Studio](./docs/images/03-appearance-studio.webp) | ![3D color sphere](./docs/images/07-color-sphere.webp) | ![3D head with face sliders](./docs/images/10-3d-reference.webp) |

**Animation timeline**

![Animation timeline](./docs/images/11-animation.webp)

## Files

| | |
| --- | --- |
| Opens | `.ink`, `.psd`, `.psb`, `.clip`, `.csp`, `.lip`, `.cmc`, `.png`, `.jpg`, `.webp`, `.gif`, `.bmp`, `.svg` |
| Saves | `.ink`, `.psd`, `.psb`, `.clip` (drawing on the layers of an opened file), `.png`, `.jpg`, `.webp` |
| Brushes | `.inkb` (import and export), `.sut` and `.sutg` (import) |
| Palettes | `.cls`, `.png` |
| 3D models | `.glb`, `.gltf`, `.obj` |
| Comic pages | `.png`, `.jpg`, `.cbz`, `.pdf` (export) |
| Fonts | `.ttf`, `.otf`, `.ttc`, `.otc` |
| Animation | `.gif`, `.apng`, `.webm`, `.mp4`, `.mov`, PNG sequence |

`.ink` is the native format and keeps everything. PSD is the best choice if you need to move to another program.

## Building from source

Starting with 2.0, the canvas and brushes are a native engine written in Rust on top of `wgpu`, and it lives in [`crates/ink-engine`](./crates/ink-engine). The interface is React + TypeScript. It runs three ways: as a desktop/Android app through Tauri v2, and as a pure web app (WebGPU + WebAssembly) through Vite.

You'll need [Node.js 22+](https://nodejs.org/) and [Rust stable](https://www.rust-lang.org/tools/install) for everything below.

### Desktop (Windows)

Requires Windows 10/11 or Linux, and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

```powershell
npm install
npm run tauri dev      # run in dev mode
npm run tauri build    # build the installer or packages
```

On Ubuntu, this installs the system libraries:

```bash
sudo apt-get install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev patchelf pkg-config libssl-dev \
  libwayland-dev libxkbcommon-dev libvulkan-dev libxi-dev libxdo-dev libfuse2
```

### Android

Requires the [Tauri Android prerequisites](https://v2.tauri.app/start/prerequisites/#android) (Android SDK, JDK, and the Rust `aarch64-linux-android` target).

```bash
npm install
npm run tauri android dev     # run on a connected device/emulator
npm run tauri android build   # build the APK/AAB
```

### Web (Vite + WebGPU/WASM)

The web target aliases the Tauri APIs to no-op shims and runs the real engine in the browser via WebAssembly. It needs `wasm-pack` (`cargo install wasm-pack`, or the [prebuilt installer](https://rustwasm.github.io/wasm-pack/installer/)).

```bash
npm install
npm run dev:web          # dev server on http://localhost:1420
npm run dev:web:https    # HTTPS — needed for WebGPU on devices over LAN/Tailscale
npm run build:web        # production build → dist/
```

`dev:web:https` uses a self-signed cert in `~/.local/share/inkstudio-web-tls` (never committed). WebGPU requires a secure context, so use the HTTPS variant when testing on a tablet/phone over the network.

> **Note:** the web build drops the built-in 3D Studio reference models (`public/models/studio3d/*.glb`) — two of them exceed Cloudflare Pages' 25 MiB per-file limit. The core app never loads them; web 3D Studio still accepts user-uploaded `.glb`/`.gltf`/`.obj`. Desktop/Android keep the full set.

### Deploy to Cloudflare Pages

Cloudflare Pages gives you free HTTPS (a secure context, so WebGPU works out of the box) and honors a `public/_headers` file for cache/security rules.

1. Push this repo to GitHub.
2. Create a Cloudflare Pages project from the repo with:
   - **Build command:** `bash scripts/build-cloudflare.sh`
   - **Build output directory:** `dist`
   - **Environment variables:** none required — `INK_WEB_BASE` defaults to `/`; set it only for sub-path hosting.
3. Deploy. The build script installs the Rust/wasm-pack toolchain (the Pages container ships Node but not Rust), compiles the WASM engine, and runs `vite build`.

The first build compiles `ink-engine` to WebAssembly in release mode and takes several minutes. `public/_headers` ships with sane cache/hardening defaults; the Cross-Origin-Opener/Embedder-Policy headers that `SharedArrayBuffer` needs are included but commented out until the engine moves to a worker (TASK-209).

### Tests

```bash
npm test                 # vitest
cargo test --workspace   # rust
```

## License

[GPL-3.0](./LICENSE). Copyright (c) 2026 Sora.

### 3D model credits

- The mannequin, hands and heads with sliders are made from the [MakeHuman](https://github.com/makehumancommunity/makehuman) base mesh and targets, [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/).
- The skeleton is made from [BodyParts3D](https://dbarchive.biosciencedbc.jp/en/bodyparts3d/desc.html), © The Database Center for Life Science licensed under [CC Attribution 4.0 International](https://creativecommons.org/licenses/by/4.0/). Changes: the meshes are simplified, reshaped to fit the mannequin's joints and body, and attached to it so it follows the pose and sliders.

These are drawing references, not medical models. The credits are about the model files. They put no conditions on the drawings you make with them.

For what the app does and doesn't send over the network, see [PRIVACY.md](./PRIVACY.md).
