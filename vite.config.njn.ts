// [NJN] Seam #4 — Web/WASM build config extracted from vite.config.ts.
// TASK-208: Web target mode (INK_WEB_TARGET=1). The Tauri build (default) is
// untouched; web builds alias every @tauri-apps/* import to a no-op shim so
// the React app boots in a plain browser. Engine commands route through
// engineTransport.
import type { UserConfig, Plugin } from "vite";
// @ts-expect-error type error without @types/node package
import fs from "node:fs";
// @ts-expect-error type error without @types/node package
import { execSync } from "node:child_process";
// @ts-expect-error type error without @types/node package
import { fileURLToPath } from "node:url";
import process from "node:process";

// Deploy base path. Cloudflare Pages (and any root-hosted deploy) serves from
// "/", which is the default. Set INK_WEB_BASE for sub-path hosting, e.g.
// INK_WEB_BASE=/inkstudio/ for a project-page-style prefix.
export const webBase = process.env.INK_WEB_BASE ?? "/";
export const webTarget = process.env.INK_WEB_TARGET === "1";

// ── Build-time version badge info (injected as __APP_BUILD_INFO__ via define) ──
// Consumed by src/utils/buildInfo.ts + the WelcomeScreen version badge.
function gitOutput(cmd: string, fallback: string): string {
  try {
    const out = execSync(cmd, { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    return out || fallback;
  } catch {
    return fallback;
  }
}

const pkgJson = JSON.parse(
  fs.readFileSync(fileURLToPath(new URL("./package.json", import.meta.url)), "utf8"),
) as { version?: string };

/** True when a `--base` CLI flag carries a /beta/ path (manual beta builds). */
function cliArgHasBetaBase(argv: readonly string[]): boolean {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--base") {
      if (argv[i + 1]?.includes("/beta/")) return true;
    } else if (arg.startsWith("--base=") && arg.includes("/beta/")) {
      return true;
    }
  }
  return false;
}

const betaBase = webBase.includes("/beta/") || cliArgHasBetaBase(process.argv);
// Detached HEAD (CI checkout by sha) => symbolic-ref fails => treat as stable
// unless the base path says beta. Real branches: anything but main is beta.
const gitBranch = gitOutput("git symbolic-ref --short -q HEAD", "");
export const appBuildInfo = {
  version: pkgJson.version ?? "0.0.0",
  commitCount: gitOutput("git rev-list --count HEAD", "0"),
  sha: gitOutput("git rev-parse --short HEAD", process.env.GITHUB_SHA?.slice(0, 7) || "dev"),
  channel: (betaBase || (gitBranch !== "" && gitBranch !== "main") ? "beta" : "stable") as
    | "beta"
    | "stable",
  builtAt: new Date().toISOString(),
};

const shimDir = "./src/web/shims";
export const tauriShimAliases: Array<{ find: string; replacement: string }> = [
  { find: "@tauri-apps/api/core", replacement: fileURLToPath(new URL(`${shimDir}/tauriApiCore.ts`, import.meta.url)) },
  { find: "@tauri-apps/api/event", replacement: fileURLToPath(new URL(`${shimDir}/tauriApiEvent.ts`, import.meta.url)) },
  { find: "@tauri-apps/api/window", replacement: fileURLToPath(new URL(`${shimDir}/tauriApiWindow.ts`, import.meta.url)) },
  { find: "@tauri-apps/api/webview", replacement: fileURLToPath(new URL(`${shimDir}/tauriApiWebview.ts`, import.meta.url)) },
  { find: "@tauri-apps/api/app", replacement: fileURLToPath(new URL(`${shimDir}/tauriApiApp.ts`, import.meta.url)) },
  { find: "@tauri-apps/plugin-process", replacement: fileURLToPath(new URL(`${shimDir}/tauriPluginProcess.ts`, import.meta.url)) },
  { find: "@tauri-apps/plugin-updater", replacement: fileURLToPath(new URL(`${shimDir}/tauriPluginUpdater.ts`, import.meta.url)) },
  { find: "@tauri-apps/plugin-opener", replacement: fileURLToPath(new URL(`${shimDir}/tauriPluginOpener.ts`, import.meta.url)) },
];

// Cloudflare Pages rejects any individual file over 25 MiB. The built-in Asaro
// 3D Studio reference models (public/models/studio3d/*.glb) include two heads at
// ~27-29 MiB that would fail the Pages upload. They are on-demand meshes for a
// secondary feature — the core drawing app never loads them — so the WEB build
// drops the whole built-in model set. Desktop/Android keep public/ untouched, and
// web 3D Studio still accepts user-uploaded .glb/.gltf/.obj. To serve the built-ins
// on web, host them on an external origin (R2/CDN) and point the model base URL
// there, or compress them under 25 MiB.
function excludeBuiltin3DModelsFromWeb(): Plugin {
  return {
    name: "ink-studio-exclude-builtin-3d-models-web",
    apply: "build",
    closeBundle() {
      if (!webTarget) return;
      const dir = fileURLToPath(new URL("./dist/models/studio3d", import.meta.url));
      try {
        for (const f of fs.readdirSync(dir)) {
          if (f.endsWith(".glb")) fs.unlinkSync(`${dir}/${f}`);
        }
      } catch {
        // directory absent (models not bundled) — nothing to exclude
      }
    },
  };
}

/**
 * [NJN] Merge all Web/WASM build overrides into the base Vite config.
 * Called from vite.config.ts — keeps upstream config clean for merges.
 */
export function applyNjn(config: UserConfig, host: string | undefined): UserConfig {
  return {
    ...config,
    base: webBase,
    define: {
      ...(config.define as Record<string, unknown>),
      __APP_BUILD_INFO__: JSON.stringify(appBuildInfo),
    },
    resolve: {
      ...config.resolve,
      alias: webTarget ? tauriShimAliases : [],
    },
    server: {
      ...config.server,
      // Web target mode: bind all interfaces so LAN/Tailscale devices (Pad 8
      // testing) can reach the dev server; allow *.ts.net Host headers.
      host: webTarget ? "0.0.0.0" : host || false,
      allowedHosts: webTarget ? [".ts.net"] : config.server?.allowedHosts,
      // Web target + INK_WEB_HTTPS=1: serve over HTTPS with a self-signed cert —
      // remote devices (Pad 8 over Tailscale) need a secure context for WebGPU
      // (plain http gives requestAdapter() = null).
      https:
        webTarget && process.env.INK_WEB_HTTPS === "1"
          ? (() => {
              const dir =
                process.env.INK_WEB_TLS_DIR ||
                `${process.env.HOME}/.local/share/inkstudio-web-tls`;
              return {
                cert: fs.readFileSync(`${dir}/cert.pem`),
                key: fs.readFileSync(`${dir}/key.pem`),
              };
            })()
          : config.server?.https,
    },
  };
}

/** [NJN] Extra plugins for the web build (3D model exclusion). */
export function njnPlugins(): Plugin[] {
  return [excludeBuiltin3DModelsFromWeb()];
}
