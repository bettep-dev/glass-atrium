// Read-only dry run of the session name go-live pass for the deploy: counts per session state of the rows it would clear, never a name.
// Usage (in monitor/, after npm run build): node dist/server/check-session-names.js → one JSON line on stdout; exit 1 on failure.

import "dotenv/config";

import { disconnectPrisma } from "./db.js";
import { getRefusedNameCounts } from "./queue/registry.js";

try {
  process.stdout.write(`${JSON.stringify(await getRefusedNameCounts())}\n`);
} catch (error) {
  process.stderr.write(`session name check failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  await disconnectPrisma();
}
