// Prisma 7 config — replaces the deprecated `url` field of the datasource block for the CLI.
// v7 does not auto-load `.env` → `dotenv/config` loads it and the CLI reads the connection string via the env() helper.
import "dotenv/config";
import { defineConfig, env } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  datasource: {
    // Unix-socket-only auth. DATABASE_URL = postgresql://$USER@localhost/glass_atrium?host=/tmp
    // the `host=/tmp` query param routes libpq to the Unix socket directory → the `localhost` host segment is ignored
    url: env("DATABASE_URL"),
    // Shadow DB — stops the raw-SQL tsvector GENERATED columns (wiki.notes/monitor.documents) from being mistaken for drift on every migrate dev
    // replays migrations/ into a separate DB (`glass_atrium_shadow`) and then compares schema.prisma → both sides include the raw-SQL result → zero false drift
    shadowDatabaseUrl: env("SHADOW_DATABASE_URL"),
  },
});

// ci full-run trigger 1 (plan clauded-docs/39631 §4.2.1 T2)

// ci full-run trigger 2 (plan clauded-docs/39631 §4.2.1 T2)
