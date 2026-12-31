-- Browser push subscriptions: one row per push address, and per registered device at most one; no device → a browser of this
-- computer. last_announced_item_id is the newest queue item that browser was told about. The address and both browser keys are
-- secrets: a reader outside the sender gets a digest of the address.
-- Additive: a new table, no column on an existing one, nothing read or written on queue_items.
-- Monitor code without this table runs unchanged beside it.
--
-- last_announced_item_id carries no foreign key: the reference would put a trigger on queue_items, and the number outlives its item.
--
-- Raw SQL the Prisma DSL cannot declare: the CHECK.
--   schema.prisma documents it on QueuePushSubscription → a migration squash MUST carry this SQL.
--   monitor/test/queue.push-subscriptions.store.test.ts runs it against the migrated chain → a squash that drops it goes red.
--
-- Locks: the foreign key takes SHARE ROW EXCLUSIVE on remote_devices, held to the file's commit; no row is scanned.
--
-- Reversal (Prisma keeps no down file): DROP TABLE "monitor"."queue_push_subscriptions" → its indexes and id sequence go with
-- it; every browser stops getting notifications and turns them on again. It comes before a reversal that drops remote_devices.

CREATE TABLE "monitor"."queue_push_subscriptions" (
    "id" BIGSERIAL NOT NULL,
    "remote_device_id" BIGINT,
    "address" VARCHAR(1024) NOT NULL,
    "p256dh" BYTEA NOT NULL,
    "auth" BYTEA NOT NULL,
    "last_announced_item_id" BIGINT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "queue_push_subscriptions_pkey" PRIMARY KEY ("id"),
    -- an uncompressed P-256 point and a 16-byte secret → a key kept as text is refused
    CONSTRAINT "queue_push_subscriptions_keys_check" CHECK (octet_length("p256dh") = 65 AND octet_length("auth") = 16)
);

-- One row per address
CREATE UNIQUE INDEX "queue_push_subscriptions_address_key" ON "monitor"."queue_push_subscriptions"("address");

-- One row per registered device; NULLs never collide → any number of this computer's browsers. The index also serves the foreign key
CREATE UNIQUE INDEX "queue_push_subscriptions_remote_device_id_key" ON "monitor"."queue_push_subscriptions"("remote_device_id");

-- Cascade → a subscription never outlives its device's row, and never turns into one of this computer's
ALTER TABLE "monitor"."queue_push_subscriptions" ADD CONSTRAINT "queue_push_subscriptions_remote_device_id_fkey" FOREIGN KEY ("remote_device_id")
    REFERENCES "monitor"."remote_devices"("id") ON DELETE CASCADE ON UPDATE RESTRICT;
