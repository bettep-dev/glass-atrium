-- The permission prompt a session or an agent inside it waits at, shown as a report the monitor writes: which report it
-- shows, which agent waits, the calls it asked about and when the host last confirmed the wait. Display only: no column
-- holds an answer, and the CHECK keeps one off the row. Text the monitor withheld is never in "prompt_calls".
-- Additive and nullable, no backfill: every existing row keeps NULL in each column, and its reason passes the replaced CHECK.
--
-- ADD VALUE beside a CHECK in one file: PostgreSQL refuses a value used in the transaction that added it and Prisma runs one
-- file per transaction → the reason CHECK compares "withdraw_reason"::text, which never turns the literal into the enum type.
-- A CHECK that evaluates to NULL passes → each term on a prompt column tests for NULL itself.
--
-- Raw SQL the Prisma DSL cannot declare: both CHECKs and the partial unique index.
--   schema.prisma documents them on QueueItem → a migration squash MUST carry this SQL.
--   monitor/test/queue.schema.test.ts runs them against the migrated chain → a squash that drops one goes red.
--
-- Locks: statement 2 takes ACCESS EXCLUSIVE on queue_items, held to the file's commit; statements 3 to 6 scan the table once each.
-- Monitor code without these columns runs unchanged on this schema: it writes the other reasons only, under the same rules.
--
-- Reversal (Prisma keeps no down file), in reverse statement order, after deleting every row with a "prompt_report_id":
--   - statement 6 → put back the CHECK of 20261224000000_add_queue_owner_withdrawals
--   - statement 5 → drop the CHECK "queue_items_prompt_check"
--   - statements 4, 3, 2 → drop both indexes and the five columns
--   - statement 1 → irreversible: PostgreSQL has no DROP VALUE; 'prompt_closed' is harmless once no row carries it
-- Rollback of the monitor code: delete the rows carrying 'prompt_closed' first → a client generated without the value fails on one.

-- 1
ALTER TYPE "monitor"."QueueItemWithdrawReason" ADD VALUE IF NOT EXISTS 'prompt_closed';

-- 2
ALTER TABLE "monitor"."queue_items"
    ADD COLUMN "prompt_report_id" UUID,
    ADD COLUMN "prompt_agent_id" VARCHAR(200),
    ADD COLUMN "prompt_agent_type" VARCHAR(200),
    ADD COLUMN "prompt_calls" JSONB,
    ADD COLUMN "prompt_confirmed_at" TIMESTAMPTZ(6);

-- 3 · one item per report → a second raise fails even when two writers race
CREATE UNIQUE INDEX "queue_items_prompt_report_id_key" ON "monitor"."queue_items"("prompt_report_id");

-- 4 · one open item per waiting agent; '' stands for an item with no agent id, as a plain unique index never matches two NULLs,
--     and an empty call list tells the agent nobody named from the main session
CREATE UNIQUE INDEX "queue_items_open_prompt_agent_key" ON "monitor"."queue_items"("session_id", COALESCE("prompt_agent_id", ''), ("prompt_calls" = '[]'::jsonb))
    WHERE "prompt_report_id" IS NOT NULL AND "status" = 'open';

-- 5 · a report nobody answers: open, read or withdrawn only → a session can never claim it, and no reply is stored on it
ALTER TABLE "monitor"."queue_items"
    ADD CONSTRAINT "queue_items_prompt_check" CHECK (
        CASE
            WHEN "prompt_report_id" IS NULL THEN
                "prompt_agent_id" IS NULL AND "prompt_agent_type" IS NULL
                AND "prompt_calls" IS NULL AND "prompt_confirmed_at" IS NULL
            WHEN "prompt_calls" IS NOT NULL AND jsonb_typeof("prompt_calls") = 'array' THEN
                jsonb_array_length("prompt_calls") <= 8
                AND char_length("prompt_calls"::text) <= 20000
                AND "kind" = 'report'
                AND "status" IN ('open', 'seen', 'withdrawn')
                AND "prompt_agent_id" IS DISTINCT FROM ''
                AND ("prompt_agent_type" IS NULL OR "prompt_agent_id" IS NOT NULL)
                AND "answer_text" IS NULL AND "answered_at" IS NULL AND "answer_route" IS NULL
            ELSE false
        END
    );

-- 6 · one branch per reason: the owner's two refuse an item showing a prompt, the prompt's own refuses every other item;
--     no branch admits a relay, and a reason with no branch is refused
ALTER TABLE "monitor"."queue_items" DROP CONSTRAINT "queue_items_withdraw_reason_check";

ALTER TABLE "monitor"."queue_items"
    ADD CONSTRAINT "queue_items_withdraw_reason_check" CHECK (
        CASE "withdraw_reason"::text
            WHEN 'monitor_request_gone' THEN
                "kind" = 'decision' AND "status" = 'withdrawn' AND "secret_request_id" IS NOT NULL
                AND "answer_code" IS NULL AND "answered_at" IS NULL AND "answer_route" IS NULL
            WHEN 'owner_removed' THEN
                "kind" IN ('decision', 'report', 'message') AND "status" = 'withdrawn' AND "prompt_report_id" IS NULL
            WHEN 'owner_sent_on' THEN
                "kind" IN ('decision', 'report') AND "status" = 'withdrawn' AND "secret_request_id" IS NULL
                AND "answered_at" IS NOT NULL AND "answer_route" IS NOT NULL AND "prompt_report_id" IS NULL
            WHEN 'prompt_closed' THEN
                "kind" = 'report' AND "status" = 'withdrawn' AND "prompt_report_id" IS NOT NULL
            ELSE "withdraw_reason" IS NULL
        END
    );
