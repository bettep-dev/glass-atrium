// The one-use record that backs an approve click. daemon-apply.sh run as monitor-user takes it (reads and removes it)
// before it applies anything, and exits 30 without one → the flag alone no longer applies a non-auto row.

import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

/** The variable daemon-apply.sh reads the value from; an argument would show in the process list. */
export const APPROVE_TOKEN_ENV = "AUTOAGENT_APPROVE_TOKEN";

const VALUE_BYTES = 32;
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

export interface ApproveToken {
  readonly value: string;
  /** Removes the record if the script left it (it exited before the check, or was never started). */
  release(): Promise<void>;
}

/** `<data root>/data/approve-tokens`, the same root daemon-apply.sh resolves (`GA_DATA_ROOT`, else `~/.glass-atrium`). */
export function getApproveTokenDir(): string {
  // `||`, not `??` → an empty GA_DATA_ROOT falls back as the shell's `${GA_DATA_ROOT:-…}` does
  const root = process.env.GA_DATA_ROOT || path.join(homedir(), ".glass-atrium");
  return path.join(root, "data", "approve-tokens");
}

/**
 * Writes the record for one approve of `proposalId`: a file named by the value's sha256, holding the id.
 * The value itself is kept only in the returned object and the child's environment.
 * @throws when the folder or the record cannot be written
 */
export async function issueApproveToken(proposalId: number): Promise<ApproveToken> {
  const dir = getApproveTokenDir();
  await mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  // an existing folder keeps its mode through mkdir → set it, the script refuses a folder others can write
  await chmod(dir, PRIVATE_DIR_MODE);
  const value = randomBytes(VALUE_BYTES).toString("hex");
  const record = path.join(dir, createHash("sha256").update(value, "ascii").digest("hex"));
  // wx → never follows or overwrites an existing entry
  await writeFile(record, `${proposalId}\n`, { mode: PRIVATE_FILE_MODE, flag: "wx" });
  return { value, release: () => rm(record, { force: true }) };
}
