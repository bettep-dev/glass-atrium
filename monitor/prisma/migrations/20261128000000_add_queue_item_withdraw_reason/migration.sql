-- Why a secret-approval item left open without an answer: the monitor withdrew it because its scan-approval request is
-- gone → told apart from the session's own withdraw, which keeps NULL. Status stays withdrawn; trigger
-- queue_items_set_closed_at stamps the close.
-- Additive and nullable, no backfill: every existing row keeps NULL, which the CHECK accepts.
--
-- Raw SQL the Prisma DSL cannot declare: the CHECK.
--   schema.prisma documents it on QueueItem → a migration squash MUST carry this SQL.
--   monitor/test/queue.schema.test.ts runs it against the migrated chain → a squash that drops it goes red.
--
-- Locks: statement 2 takes ACCESS EXCLUSIVE on queue_items, held to the file's commit (Prisma runs one file per transaction);
-- statement 3 scans the table once.
--
-- Reversal (Prisma keeps no down file), in reverse statement order:
--   ALTER TABLE "monitor"."queue_items" DROP CONSTRAINT "queue_items_withdraw_reason_check";
--   ALTER TABLE "monitor"."queue_items" DROP COLUMN "withdraw_reason";
--   DROP TYPE "monitor"."QueueItemWithdrawReason";
-- Not recoverable after the drop: which withdrawals were the monitor's → the row is otherwise the same as a session's withdraw.

-- 1
CREATE TYPE "monitor"."QueueItemWithdrawReason" AS ENUM ('monitor_request_gone');

-- 2
ALTER TABLE "monitor"."queue_items" ADD COLUMN "withdraw_reason" "monitor"."QueueItemWithdrawReason";

-- 3 · the monitor withdraws only an unanswered secret-approval decision → never a report, a relay or an answered item
ALTER TABLE "monitor"."queue_items"
    ADD CONSTRAINT "queue_items_withdraw_reason_check" CHECK (
        "withdraw_reason" IS NULL
        OR ("kind" = 'decision' AND "status" = 'withdrawn' AND "secret_request_id" IS NOT NULL
            AND "answer_code" IS NULL AND "answered_at" IS NULL AND "answer_route" IS NULL)
    );
