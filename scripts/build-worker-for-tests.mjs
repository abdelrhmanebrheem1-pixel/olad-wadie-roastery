// Bundles the Worker into a single ESM file so it can run under plain Node for tests.
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export async function buildWorker(outfile = path.join(root, ".test-build/worker.mjs")) {
  const esbuild = require("esbuild");
  await esbuild.build({ entryPoints: [path.join(root, "worker/index.ts")], bundle: true, format: "esm", platform: "node", outfile, logLevel: "error" });
  return outfile;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(await buildWorker());
