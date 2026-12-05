/**
 * I6: vendored IDL freshness check.
 *
 * The app imports its IDL from src/idl/audit_market.json, a manual
 * copy of programs/audit-market/target/idl/audit_market.json. A stale
 * copy silently builds the UI against the wrong program (missing
 * instructions, wrong error codes). This script deep-compares the
 * two files and fails loudly when they differ.
 *
 *   npm run check:idl   — fail if the vendored copy is stale
 *   npm run sync:idl    — copy the built IDL into the app
 *
 * `prebuild` runs this check before every build, so a stale IDL can
 * never ship — the build fails first with the sync command.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const built = resolve(here, "../../target/idl/audit_market.json");
const vendored = resolve(here, "../src/idl/audit_market.json");

const mode = process.argv[2] ?? "check";

function load(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    console.error(`Could not read ${path}: ${e.message}`);
    process.exit(2);
  }
}

if (mode === "sync") {
  const idl = load(built);
  writeFileSync(vendored, JSON.stringify(idl, null, 2) + "\n");
  console.log(`Synced vendored IDL from ${built}`);
  process.exit(0);
}

if (mode !== "check") {
  console.error(`Usage: node scripts/check-idl.mjs [check|sync]`);
  process.exit(2);
}

const builtIdl = load(built);
const vendoredIdl = load(vendored);
if (JSON.stringify(builtIdl) !== JSON.stringify(vendoredIdl)) {
  console.error(
    "STALE IDL: src/idl/audit_market.json differs from target/idl/audit_market.json.\n" +
      "Run `npm run sync:idl` (from app/) after `anchor build`, then rebuild."
  );
  process.exit(1);
}
console.log("IDL is fresh: src/idl/audit_market.json matches target/idl/audit_market.json.");
