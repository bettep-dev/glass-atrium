// The repository's own secret scanner → a suite whose routes scan session text runs the real pattern table, never a stub.
import { fileURLToPath } from "node:url";

export const REPO_SECRET_SCANNER_PATH = fileURLToPath(new URL("../../../scripts/lib/secret-scan.sh", import.meta.url));
