// Run the compiled tests of a directory of build-test with node:test
// (explicit file list, as `node --test` accepts no glob patterns before Node 21).
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const [dir, ...extra] = process.argv.slice(2);
const files = [];
const walk = (d) => {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith(".test.js")) files.push(p);
  }
};
walk(dir);
files.sort();
const r = spawnSync(process.execPath, ["--test", ...extra, ...files], { stdio: "inherit" });
process.exit(r.status ?? 1);
