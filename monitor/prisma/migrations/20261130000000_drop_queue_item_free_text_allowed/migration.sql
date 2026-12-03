-- The free-text flag leaves the queue: every open report and decision takes the owner's words, a secret-approval item takes
-- an option code only (decided by its secret_request_id), and only a decision awaits its session's answer → no reader remains.
-- The link CHECK named the column → it is dropped and re-added without it first, so the column drop never relies on Postgres
-- dropping a constraint implicitly. The new CHECK is weaker → every existing row passes.
--
-- Locks: statement 1 takes ACCESS EXCLUSIVE on queue_items, held to the file's commit (Prisma runs one file per transaction);
-- statement 2 scans the table once; statement 3 is catalog-only, no rewrite.
--
-- Reversal (Prisma keeps no down file), in reverse statement order:
--   ALTER TABLE "monitor"."queue_items" ADD COLUMN "free_text_allowed" BOOLEAN NOT NULL DEFAULT false;
--   ALTER TABLE "monitor"."queue_items" ALTER COLUMN "free_text_allowed" DROP DEFAULT;
--   ALTER TABLE "monitor"."queue_items" DROP CONSTRAINT "queue_items_secret_request_check";
--   ALTER TABLE "monitor"."queue_items" ADD CONSTRAINT "queue_items_secret_request_check" CHECK (
--       "secret_request_id" IS NULL OR ("kind" = 'decision' AND "approval_class" AND NOT "free_text_allowed")
--   );
-- Not recoverable after the drop: each item's stored flag → the reversal stores false on every row.

-- 1
ALTER TABLE "monitor"."queue_items" DROP CONSTRAINT "queue_items_secret_request_check";

-- 2 · the owner answers a linked item by a fixed option only → an approval-class decision
ALTER TABLE "monitor"."queue_items"
    ADD CONSTRAINT "queue_items_secret_request_check" CHECK (
        "secret_request_id" IS NULL OR ("kind" = 'decision' AND "approval_class")
    );

-- 3
ALTER TABLE "monitor"."queue_items" DROP COLUMN "free_text_allowed";
