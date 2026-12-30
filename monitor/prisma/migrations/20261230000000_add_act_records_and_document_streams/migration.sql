-- Two records of what an approval or a plan still owes.
--   monitor.document_streams → the named streams of a plan, each with at most one reference (a pull request or a commit) and what a session's last look at it found
--   queue_items."act_*" → what became of the act the owner's answer authorized: carried out, or given up with a reason; apart from that, the condition it waits for
-- Additive only, no backfill: a new table, and five nullable columns that stay NULL on every existing row. No enum value is added to an existing type.
--
-- The mark an act record hangs on: "hasAct": true on the chosen entry of queue_items."options" → an option the session marked as authorizing one act.
--   Independent of "approval_class"; an item with no marked option takes no record.
-- Not checked here: whether the session received the answer, and that a final outcome is never replaced → the route layer's, like every status transition.
--
-- Raw SQL the Prisma DSL cannot declare: the five CHECKs.
--   schema.prisma documents them on ClaudedDocStream and QueueItem → a migration squash MUST carry this SQL.
--   monitor/test/clauded-docs.streams.schema.test.ts and monitor/test/queue.schema.test.ts run them against the migrated chain → a squash that drops one goes red.
-- A CHECK that evaluates to NULL passes → each act term tests for NULL itself.
--
-- Locks, held to the file's commit: the foreign key stops writes to documents, not reads; statement 4 takes ACCESS EXCLUSIVE on queue_items
--   → one ALTER TABLE for its columns and CHECKs, so the table is scanned once, and it stands last.
-- Monitor code without the table and the columns runs unchanged on this schema: it writes neither.
--
-- Reversal (Prisma keeps no down file); each half goes alone:
--   - the act record, losing every recorded outcome and condition → drop the CHECKs "queue_items_act_outcome_check", "queue_items_act_condition_check" and
--     "queue_items_act_option_check", then the five "act_*" columns, then the type "QueueActOutcome"
--   - the streams, losing every name, reference and look → DROP TABLE "monitor"."document_streams", then the type "DocStreamState"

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
    CONSTRAINT "document_streams_text_check" CHECK (btrim("name") <> '' AND ("reference" IS NULL OR btrim("reference") <> '')),
    -- a look needs something to look at, a state needs its look; a look with no state learned nothing
    CONSTRAINT "document_streams_look_check" CHECK (
        ("reference_state" IS NULL OR "looked_at" IS NOT NULL) AND ("looked_at" IS NULL OR "reference" IS NOT NULL)
    )
);

CREATE UNIQUE INDEX "document_streams_document_id_name_key" ON "monitor"."document_streams"("document_id", "name");

-- 3
CREATE TYPE "monitor"."QueueActOutcome" AS ENUM ('carried_out', 'given_up');

-- 4
ALTER TABLE "monitor"."queue_items"
    ADD COLUMN "act_outcome" "monitor"."QueueActOutcome",
    ADD COLUMN "act_reason" VARCHAR(1000),
    ADD COLUMN "act_ended_at" TIMESTAMPTZ(6),
    ADD COLUMN "act_condition" VARCHAR(200),
    ADD COLUMN "act_condition_at" TIMESTAMPTZ(6),
    -- outcome ⇔ its time · a reason ⇔ given up
    ADD CONSTRAINT "queue_items_act_outcome_check" CHECK (
        ("act_outcome" IS NOT NULL) = ("act_ended_at" IS NOT NULL)
        AND ("act_reason" IS NOT NULL) = COALESCE("act_outcome" = 'given_up', false)
        AND ("act_reason" IS NULL OR btrim("act_reason") <> '')
    ),
    -- condition ⇔ its time; it may stay beside an outcome
    ADD CONSTRAINT "queue_items_act_condition_check" CHECK (
        ("act_condition" IS NOT NULL) = ("act_condition_at" IS NOT NULL)
        AND ("act_condition" IS NULL OR btrim("act_condition") <> '')
    ),
    -- outcome or condition → a decision whose chosen option carries the mark
    ADD CONSTRAINT "queue_items_act_option_check" CHECK (
        CASE
            WHEN "act_outcome" IS NULL AND "act_condition" IS NULL THEN true
            WHEN "kind" = 'decision' AND "answer_code" IS NOT NULL AND jsonb_typeof("options") = 'array' THEN
                jsonb_path_exists("options", '$[*] ? (@.code == $code && @.hasAct == true)', jsonb_build_object('code', "answer_code"))
            ELSE false
        END
    );
