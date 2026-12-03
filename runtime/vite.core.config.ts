import { defineConfig } from "vite";
import dts from "vite-plugin-dts";
import { noSourceMap } from "./vite.no-source-map";

// The DOM-free/native entry point. Kept separate from squiffy.runtime.js so React Native and
// other non-browser hosts don't import the browser renderer, its DOM widgets, CSS or audio APIs.
export default defineConfig({
    build: {
        target: "es2020",
        sourcemap: true,
        minify: "esbuild",
        emptyOutDir: false,
        lib: {
            entry: "src/core.main.ts",
            formats: ["es"],
            fileName: () => "squiffy.core.js",
        },
    },
    plugins: [
        noSourceMap,
        dts({
            entryRoot: "src",
            outDir: "dist",
        }),
    ],
});
