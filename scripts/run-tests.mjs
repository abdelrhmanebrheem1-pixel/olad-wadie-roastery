// `npm test`: bundles the Worker, then runs the API integration suite against an in-memory D1 emulation.
import { spawnSync } from "node:child_process";
import { buildWorker } from "./build-worker-for-tests.mjs";
await buildWorker();
const r = spawnSync(process.execPath, ["--no-warnings", "--test", "--test-reporter=spec", "tests/api.test.mjs"], { stdio: "inherit" });
process.exit(r.status ?? 1);
