import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

/** Builds the operator's page. The server serves exactly what lands in dist, and nothing else. */
export default defineConfig({
    root: fileURLToPath(new URL("./page/", import.meta.url)),
    base: "/",
    publicDir: false,
    logLevel: "warn",
    plugins: [tailwindcss()],
    oxc: { jsx: { runtime: "automatic", importSource: "preact" } },
    build: {
        outDir: fileURLToPath(new URL("./dist/", import.meta.url)),
        emptyOutDir: true,
        // The polyfill would be the only thing in the page not loaded from a file, and every browser that runs the page has modulepreload.
        modulePreload: { polyfill: false },
        // Inlined assets would arrive as data: URLs, which the CSP refuses.
        assetsInlineLimit: 0,
    },
});
