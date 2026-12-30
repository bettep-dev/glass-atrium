-- What became of the act the owner's answer authorized: carried out, or given up with a reason; apart from that, the condition it waits for.
-- Additive and nullable, no backfill: every existing row keeps NULL in all five "act_*" columns. No enum value is added to an existing type.
--
-- The mark an act record hangs on: "hasAct": true on the chosen entry of queue_items."options" → an option the session marked as authorizing one act.
--   Independent of "approval_class"; an item with no marked option takes no record.
-- Not checked here: whether the session received the answer, and that a final outcome is never replaced → the route layer's, like every status transition.
--
-- Raw SQL the Prisma DSL cannot declare: the three CHECKs.
--   schema.prisma documents them on QueueItem → a migration squash MUST carry this SQL.
--   monitor/test/queue.schema.test.ts runs them against the migrated chain → a squash that drops one goes red.
-- A CHECK that evaluates to NULL passes → each act term tests for NULL itself.
--
-- Locks: statement 2 takes ACCESS EXCLUSIVE on queue_items, held to the file's commit
--   → one ALTER TABLE for the columns and CHECKs, so the table is scanned once, and it stands last.
-- Monitor code without these columns runs unchanged on this schema: it writes none of them.
--
-- Reversal (Prisma keeps no down file), losing every recorded outcome and condition:
--   drop the CHECKs "queue_items_act_outcome_check", "queue_items_act_condition_check" and "queue_items_act_option_check",
--   then the five "act_*" columns, then the type "QueueActOutcome"

-- 1
CREATE TYPE "monitor"."QueueActOutcome" AS ENUM ('carried_out', 'given_up');

-- 2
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
        AND ("act_reason" IS NULL OR "act_reason" ~ '[^[:space:]]')
    ),
    -- condition ⇔ its time; it may stay beside an outcome
    ADD CONSTRAINT "queue_items_act_condition_check" CHECK (
        ("act_condition" IS NOT NULL) = ("act_condition_at" IS NOT NULL)
        AND ("act_condition" IS NULL OR "act_condition" ~ '[^[:space:]]')
    ),
    -- outcome or condition → a decision whose chosen option carries the mark; strict → a mark inside a list is none
    ADD CONSTRAINT "queue_items_act_option_check" CHECK (
        CASE
            WHEN "act_outcome" IS NULL AND "act_condition" IS NULL THEN true
            WHEN "kind" = 'decision' AND "answer_code" IS NOT NULL AND jsonb_typeof("options") = 'array' THEN
                jsonb_path_exists("options", 'strict $[*] ? (@.code == $code && @.hasAct == true)', jsonb_build_object('code', "answer_code"))
            ELSE false
        END
    );
