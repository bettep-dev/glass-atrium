-- The named streams of a plan, each with at most one reference (a pull request or a commit) and what a session's last look at it found.
-- Additive only, no backfill: a new table and a new type, no column on any existing table.
--
-- Raw SQL the Prisma DSL cannot declare: the two CHECKs.
--   schema.prisma documents them on ClaudedDocStream → a migration squash MUST carry this SQL.
--   monitor/test/clauded-docs.streams.schema.test.ts runs them against the migrated chain → a squash that drops one goes red.
--
-- Locks: the foreign key stops writes to documents, not reads, until the file's commit; the new table is empty, so nothing is scanned.
-- Monitor code without this table runs unchanged on this schema: it never writes it.
--
-- Reversal (Prisma keeps no down file), losing every name, reference and look:
--   DROP TABLE "monitor"."document_streams";
--   DROP TYPE "monitor"."DocStreamState";

-- 1
CREATE TYPE "monitor"."DocStreamState" AS ENUM ('not_merged', 'closed', 'merged_elsewhere', 'merged');

-- 2 · the unique key also serves the foreign key; the streams go with their document
CREATE TABLE "monitor"."document_streams" (
    "id" BIGSERIAL NOT NULL,
    "document_id" BIGINT NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "reference" VARCHAR(500),
    "reference_state" "monitor"."DocStreamState",
    "looked_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "document_streams_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "document_streams_document_id_fkey" FOREIGN KEY ("document_id")
        REFERENCES "monitor"."documents"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "document_streams_text_check" CHECK ("name" ~ '[^[:space:]]' AND ("reference" IS NULL OR "reference" ~ '[^[:space:]]')),
    -- a look needs something to look at, a state needs its look; a look with no state learned nothing
    CONSTRAINT "document_streams_look_check" CHECK (
        ("reference_state" IS NULL OR "looked_at" IS NOT NULL) AND ("looked_at" IS NULL OR "reference" IS NOT NULL)
    )
);

CREATE UNIQUE INDEX "document_streams_document_id_name_key" ON "monitor"."document_streams"("document_id", "name");
