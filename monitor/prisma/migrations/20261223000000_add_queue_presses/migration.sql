-- The owner's presses on held permission calls: one append-only row per press, written before anything is released.
-- Row: the held call as the SHA-256 of its one-time value · what was pressed · through which door · the registered device, if any · when.
-- No column takes free text → a call's command, path or content has no place here; a row alone releases nothing.
-- Additive only: a new table, no column on any existing table → no lock on any live table.
--
-- No FK to monitor.remote_devices → the id is copied into the record; device rows are revoked, never deleted, and ids are never reused.
-- Unique nonce_hash → one press per held call, even when two writers race.
--
-- Raw SQL the Prisma DSL cannot declare: both CHECKs, the function and the trigger.
--   schema.prisma documents them on QueuePress → a migration squash MUST carry this SQL.
--   monitor/test/queue.presses.test.ts runs them against the migrated chain → a squash that drops one goes red.
-- Trigger is FOR EACH STATEMENT → a TRUNCATE trigger must be, and an UPDATE/DELETE matching zero rows is rejected too.
-- Guards app code paths, not a security boundary: the owning role can DISABLE TRIGGER, session_replication_role=replica skips it.
--
-- Reversal (Prisma keeps no down file), losing every recorded press:
--   DROP TABLE "monitor"."queue_presses";
--   DROP FUNCTION "monitor"."queue_presses_reject_mutation"();
--   DROP TYPE "monitor"."QueuePressAction";
--   DROP TYPE "monitor"."QueuePressDoor";

CREATE TYPE "monitor"."QueuePressAction" AS ENUM ('deny');

CREATE TYPE "monitor"."QueuePressDoor" AS ENUM ('local', 'device');

CREATE TABLE "monitor"."queue_presses" (
    "id" BIGSERIAL NOT NULL,
    "nonce_hash" BYTEA NOT NULL,
    "pressed" "monitor"."QueuePressAction" NOT NULL,
    "door" "monitor"."QueuePressDoor" NOT NULL,
    "device_id" BIGINT,
    "pressed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "queue_presses_pkey" PRIMARY KEY ("id"),
    -- SHA-256 digest length → the one-time value itself is refused
    CONSTRAINT "queue_presses_nonce_hash_check" CHECK (octet_length("nonce_hash") = 32),
    CONSTRAINT "queue_presses_device_check" CHECK (("door" = 'device') = ("device_id" IS NOT NULL))
);

CREATE UNIQUE INDEX "queue_presses_nonce_hash_key" ON "monitor"."queue_presses"("nonce_hash");

CREATE FUNCTION "monitor"."queue_presses_reject_mutation"()
    RETURNS trigger
    LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'monitor.queue_presses is append-only: % rejected', TG_OP;
END;
$$;

CREATE TRIGGER "queue_presses_append_only"
    BEFORE UPDATE OR DELETE OR TRUNCATE ON "monitor"."queue_presses"
    FOR EACH STATEMENT
    EXECUTE FUNCTION "monitor"."queue_presses_reject_mutation"();
