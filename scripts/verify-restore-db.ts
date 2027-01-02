// CLI: verify a D1 export/restore dump against the Phase 5B invariants.
// Usage: npx tsx scripts/verify-restore-db.ts <dump.sql> [cutoff]
// Exit 0 only when every check passes. Proxy evidence (SQLite), not D1.
//
// This command only verifies. Retention pruning is applied by the caller to
// the disposable target (scripts/d1-restore.sh runs the policy against D1 via
// `wrangler d1 execute` before exporting/verifying), so verification never
// silently mutates a copy and passes a dump that the target does not contain.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { verifyRestore } from "./lib/restore-verify";

const file = process.argv[2];
if (!file) {
  console.error("Usage: verify-restore-db.ts <dump.sql> [cutoff]");
  process.exit(2);
}
const cutoff = process.argv[3] ?? "1970-01-01T00:00:00.000Z";

const db = new DatabaseSync(":memory:");
db.exec("PRAGMA foreign_keys = OFF;");
try {
  db.exec(readFileSync(file, "utf8"));
} catch (error) {
  console.error(
    `FAIL: backup could not be loaded: ${(error as Error).message}`,
  );
  process.exit(1);
}
db.exec("PRAGMA foreign_keys = ON;");

const checks = verifyRestore(db, cutoff);
let failed = 0;
for (const c of checks) {
  console.log(`${c.status}: ${c.name}${c.detail ? ` (${c.detail})` : ""}`);
  if (c.status === "FAIL") failed++;
}
console.log(
  failed === 0
    ? "RESTORE VERIFICATION: PASS"
    : `RESTORE VERIFICATION: FAIL (${failed})`,
);
process.exit(failed === 0 ? 0 : 1);
