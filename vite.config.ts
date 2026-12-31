import { defineConfig, type EnvironmentModuleNode, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import process from "node:process";
// @ts-expect-error type error without @types/node package
import { fileURLToPath } from "node:url";
import { applyNjn, njnPlugins } from "./vite.config.njn"; // [NJN] Seam #4

const host = process.env.TAURI_DEV_HOST;

// Prevent WebView2's disk cache from serving stale/corrupted 304 Not Modified entries
// for dev HTML or source modules (e.g. after a hard process kill during `tauri dev`).
function noCacheDevAssets(): Plugin {
  return {
    name: "ink-studio-no-cache-dev-assets",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const urlPath = (req.url ?? "").split("?")[0];
        if (
          urlPath === "/" ||
          urlPath.endsWith(".html") ||
          urlPath.startsWith("/src/") ||
          urlPath.startsWith("/@")
        ) {
          delete req.headers["if-none-match"];
          delete req.headers["if-modified-since"];
          const origSetHeader = res.setHeader.bind(res);
          res.setHeader = ((name: string, value: number | string | readonly string[]) => {
            const lower = name.toLowerCase();
            if (lower === "etag") return res;
            if (lower === "cache-control") {
              return origSetHeader(name, "no-store");
            }
            return origSetHeader(name, value);
          }) as typeof res.setHeader;
          origSetHeader("Cache-Control", "no-store");
        }
        next();
      });
    },
  };
}

// Replacing a store in a running window leaves parts of the app on the old one, and buttons stop
// working. Reload the window when a change would do that. Components are still replaced in place.
function reloadWhenStoresChange(): Plugin {
  return {
    name: "ink-studio-reload-when-stores-change",
    hotUpdate({ modules, server }) {
      if (this.environment.name !== "client") return;
      const seen = new Set<EnvironmentModuleNode>();
      const queue = [...modules];
      for (const mod of queue) {
        if (seen.has(mod)) continue;
        seen.add(mod);
        if (mod.file?.includes("/src/stores/")) {
          server.config.logger.info("stores changed, reloading the window", { timestamp: true });
          this.environment.hot.send({ type: "full-reload" });
          return [];
        }
        // The update stops at a component, whatever uses it keeps running
        if (!mod.isSelfAccepting) queue.push(...mod.importers);
      }
    },
  };
}

// https://vite.dev/config/
export default defineConfig(() => applyNjn({
  plugins: [noCacheDevAssets(), ...njnPlugins(), reloadWhenStoresChange(), react(), tailwindcss()],

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching Rust workspace crates & Cargo build artifacts
      ignored: ["**/src-tauri/**", "**/crates/**", "**/target/**"],
    },
  },
  build: {
    chunkSizeWarningLimit: 1000,
    rolldownOptions: {
      input: {
        main: fileURLToPath(new URL("./index.html", import.meta.url)),
        splash: fileURLToPath(new URL("./splash.html", import.meta.url)),
      },
      output: {
        manualChunks(id: string) {
          if (id.includes("node_modules/three")) {
            return "vendor-three";
          }
          if (id.includes("node_modules/lucide-react")) {
            return "vendor-icons";
          }
          if (id.includes("node_modules/react") || id.includes("node_modules/react-dom")) {
            return "vendor-react";
          }
        },
      },
    },
  },
}, host)); // [NJN] Seam #4
