-- Owner withdrawals: the owner ends an item that has nowhere to go, or sends its answer on to another session. Both end the
-- item as withdrawn; the reason says which of the two it was, owner_withdrawn_at says when, and the new item names the one
-- its answer came from.
-- Additive and nullable, no backfill: every existing row keeps NULL in both columns, and its reason passes the replaced CHECK.
--
-- ADD VALUE beside CHECKs in one file: PostgreSQL refuses a value used in the transaction that added it and Prisma runs one
-- file per transaction → every predicate on a reason compares "withdraw_reason"::text, which never turns the literal into the
-- enum type.
--
-- Raw SQL the Prisma DSL cannot declare: the three CHECKs.
--   schema.prisma documents them on QueueItem → a migration squash MUST carry this SQL.
--   monitor/test/queue.schema.test.ts runs them against the migrated chain → a squash that drops one goes red.
--
-- Locks: statement 2 takes ACCESS EXCLUSIVE on queue_items, held to the file's commit; statements 3 to 7 scan the table.
-- Monitor code without these columns runs unchanged on this schema: it writes the monitor's reason only, under the same rule.
--
-- Reversal (Prisma keeps no down file), in reverse statement order:
--   - statements 7, 6 → drop the CHECKs "queue_items_sent_on_check" and "queue_items_owner_withdrawn_check"
--   - statement 5 → put back the CHECK of 20261128000000_add_queue_item_withdraw_reason, after setting "withdraw_reason" to
--     NULL on every row carrying an owner reason
--   - statements 4, 3, 2 → drop the index, the foreign key and both columns
--   - statement 1 → irreversible: PostgreSQL has no DROP VALUE; the values are harmless once no row carries them
-- Rollback of the monitor code: clear the owner reasons first → a client generated without the two values fails on a row that
-- carries one.
-- Not recoverable after the drop: which withdrawals were the owner's, when, and which item each answer was sent on as.

-- 1
ALTER TYPE "monitor"."QueueItemWithdrawReason" ADD VALUE IF NOT EXISTS 'owner_removed';
ALTER TYPE "monitor"."QueueItemWithdrawReason" ADD VALUE IF NOT EXISTS 'owner_sent_on';

-- 2
ALTER TABLE "monitor"."queue_items"
    ADD COLUMN "owner_withdrawn_at" TIMESTAMPTZ(6),
    ADD COLUMN "sent_on_from_id" BIGINT;

-- 3 · restrict → an original outlives the item its answer was sent on as
ALTER TABLE "monitor"."queue_items" ADD CONSTRAINT "queue_items_sent_on_from_id_fkey" FOREIGN KEY ("sent_on_from_id")
    REFERENCES "monitor"."queue_items"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- 4 · one item per original → a second send fails even when two race; the index also serves the foreign key
CREATE UNIQUE INDEX "queue_items_sent_on_from_id_key" ON "monitor"."queue_items"("sent_on_from_id");

-- 5 · one branch per reason, the monitor's as strict as before; no branch admits a relay, and a reason with no branch is refused
ALTER TABLE "monitor"."queue_items" DROP CONSTRAINT "queue_items_withdraw_reason_check";

ALTER TABLE "monitor"."queue_items"
    ADD CONSTRAINT "queue_items_withdraw_reason_check" CHECK (
        CASE "withdraw_reason"::text
            WHEN 'monitor_request_gone' THEN
                "kind" = 'decision' AND "status" = 'withdrawn' AND "secret_request_id" IS NOT NULL
                AND "answer_code" IS NULL AND "answered_at" IS NULL AND "answer_route" IS NULL
            WHEN 'owner_removed' THEN
                "kind" IN ('decision', 'report', 'message') AND "status" = 'withdrawn'
            WHEN 'owner_sent_on' THEN
                "kind" IN ('decision', 'report') AND "status" = 'withdrawn' AND "secret_request_id" IS NULL
                AND "answered_at" IS NOT NULL AND "answer_route" IS NOT NULL
            ELSE "withdraw_reason" IS NULL
        END
    );

-- 6 · the time of the owner's act ⇔ an owner reason
ALTER TABLE "monitor"."queue_items"
    ADD CONSTRAINT "queue_items_owner_withdrawn_check" CHECK (
        ("owner_withdrawn_at" IS NOT NULL) = COALESCE("withdraw_reason"::text IN ('owner_removed', 'owner_sent_on'), false)
    );

-- 7 · only an answer is sent on, with the record of how the owner gave it
ALTER TABLE "monitor"."queue_items"
    ADD CONSTRAINT "queue_items_sent_on_check" CHECK (
        "sent_on_from_id" IS NULL
        OR ("sent_on_from_id" <> "id" AND "kind" IN ('decision', 'report') AND "status" <> 'open' AND "answer_route" IS NOT NULL)
    );
