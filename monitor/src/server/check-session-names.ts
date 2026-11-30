// Read-only dry run of the session name go-live pass for the deploy: counts per session state of the rows it would clear, never a name.
// Usage (in monitor/, after npm run build): node dist/server/check-session-names.js → one JSON line on stdout; exit 1 on failure.

import "dotenv/config";

import { disconnectPrisma } from "./db.js";
import { getErrorFacts } from "./errno.js";
import { getRefusedNameCounts } from "./queue/registry.js";

try {
  process.stdout.write(`${JSON.stringify(await getRefusedNameCounts())}\n`);
} catch (error) {
  // a query error's message may render the names it read → class and code only
  process.stderr.write(`session name check failed: ${JSON.stringify(getErrorFacts(error))}\n`);
  process.exitCode = 1;
} finally {
  await disconnectPrisma();
}
