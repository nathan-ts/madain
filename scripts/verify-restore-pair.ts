// CLI: verify a restored target against its source backup after applying the
// documented retention policy to the source. Exit 0 only when the target's
// table contents equal the source-minus-policy contents, and structural checks
// pass. Proxy evidence (SQLite), not genuine D1.
//
// Usage: verify-restore-pair.ts <source.sql> <target.sql> <cutoff>
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { verifyPair } from "./lib/restore-verify";

function load(file: string): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = OFF;");
  db.exec(readFileSync(file, "utf8"));
  db.exec("PRAGMA foreign_keys = ON;");
  return db;
}

const [sourceFile, targetFile, cutoffArg] = process.argv.slice(2);
if (!sourceFile || !targetFile) {
  console.error(
    "Usage: verify-restore-pair.ts <source.sql> <target.sql> [cutoff]",
  );
  process.exit(2);
}
const cutoff = cutoffArg ?? "1970-01-01T00:00:00.000Z";

let source: DatabaseSync;
let target: DatabaseSync;
try {
  source = load(sourceFile);
  target = load(targetFile);
} catch (error) {
  console.error(`FAIL: could not load dump: ${(error as Error).message}`);
  process.exit(1);
}

const checks = verifyPair(source, target, cutoff);
let failed = 0;
for (const check of checks) {
  console.log(
    `${check.status}: ${check.name}${check.detail ? ` (${check.detail})` : ""}`,
  );
  if (check.status === "FAIL") failed++;
}
console.log(
  failed === 0
    ? "RESTORE PAIR VERIFICATION: PASS"
    : `RESTORE PAIR VERIFICATION: FAIL (${failed})`,
);
process.exit(failed === 0 ? 0 : 1);
