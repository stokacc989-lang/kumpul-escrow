// Bundle the frontend with esbuild. The Blockfrost project id (if the runner
// provides one) is injected at build time; without it the app falls back to
// the public Koios preprod API. Mesh's browser bundle needs a few Node
// polyfills (crypto/stream/buffer), aliased below.
import { build } from "esbuild";
import { copyFileSync, mkdirSync } from "node:fs";

mkdirSync("dist", { recursive: true });
await build({
  entryPoints: ["src/main.ts"],
  bundle: true,
  format: "esm",
  platform: "browser",
  outfile: "dist/main.js",
  alias: {
    crypto: "crypto-browserify",
    stream: "stream-browserify",
    buffer: "buffer",
    process: "process/browser",
    util: "util",
    events: "events",
  },
  define: {
    "process.env.BLOCKFROST_API_KEY": JSON.stringify(
      process.env.BLOCKFROST_API_KEY ?? "",
    ),
    global: "globalThis",
  },
  inject: ["scripts/inject-globals.js"],
  minify: true,
  logLevel: "info",
});
copyFileSync("index.html", "dist/index.html");
console.log("Frontend built to dist/.");
