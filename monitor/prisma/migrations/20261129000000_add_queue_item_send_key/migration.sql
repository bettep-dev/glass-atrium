-- Send key: the page's own uuid for one composed order, stored on the first copy of its send only (owner-sessions.ts →
-- createMessages) → the unique index admits one send per key, so an order sent again after a cut connection inserts
-- nothing and is answered with the order already stored.
-- Additive and nullable, no backfill: every existing row keeps NULL, which a unique index never compares.
--
-- Locks: statement 1 takes ACCESS EXCLUSIVE on queue_items (catalog-only, no rewrite); statement 2 builds the index under
-- SHARE, blocking writes to queue_items for one table scan; both held to the file's commit (Prisma runs one file per transaction).
--
-- Reversal (Prisma keeps no down file), in reverse statement order:
--   DROP INDEX "monitor"."queue_items_send_key_key";
--   ALTER TABLE "monitor"."queue_items" DROP COLUMN "send_key";
-- Not recoverable after the drop: which send each key named → a repeat sent after it becomes a second order again.

-- 1
ALTER TABLE "monitor"."queue_items" ADD COLUMN "send_key" UUID;

-- 2
CREATE UNIQUE INDEX "queue_items_send_key_key" ON "monitor"."queue_items"("send_key");
