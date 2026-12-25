-- Relay hop: the table stores any hop from 0 up. The limit on relays that follow one another is relay.ts → RELAY alone, checked
-- before the insert → another limit there needs no migration.
-- Only the hop term of the CHECK is wider, every other term is as strict → each existing row passes; no row or column changes.
--
-- Raw SQL the Prisma DSL cannot declare: the CHECK.
--   schema.prisma documents it on QueueItem → a migration squash MUST carry this SQL.
--   monitor/test/queue.schema.test.ts runs it against the migrated chain → a squash that drops it goes red.
--
-- Locks: statement 1 takes ACCESS EXCLUSIVE on queue_items, held to the file's commit (Prisma runs one file per transaction);
-- statement 2 scans the table once.
-- Monitor code with any limit runs unchanged on this schema → a rollback of the code needs no database step.
--
-- Reversal (Prisma keeps no down file): drop the CHECK and put back the one of 20261117000000_add_queue_relay. PostgreSQL
-- refuses it while a stored relay has a hop above 2, and such a hop has no lower true value → keep this CHECK then.

-- 1
ALTER TABLE "monitor"."queue_items" DROP CONSTRAINT "queue_items_relay_check";

-- 2 · relay ⇔ sender ⇔ hop; to another session; relay stamps on a relay only; no owner act, never awaiting the owner
ALTER TABLE "monitor"."queue_items"
    ADD CONSTRAINT "queue_items_relay_check" CHECK (
        ("kind"::text = 'relay') = ("from_session_id" IS NOT NULL)
        AND ("kind"::text = 'relay') = ("relay_hop" IS NOT NULL)
        AND ("relay_redacted_at" IS NULL) = ("relay_redacted_length" IS NULL)
        AND CASE
            WHEN "kind"::text = 'relay' THEN
                "from_session_id" <> "session_id"
                AND "relay_hop" >= 0
                AND COALESCE("relay_redacted_length" BETWEEN 1 AND 4000, true)
                AND char_length("body") <= 4000
                AND "answer_text" IS NULL AND "answer_route" IS NULL AND "answer_signal" IS NULL
                AND NOT "approval_class"
                AND "status" NOT IN ('open', 'seen')
            ELSE
                "relay_parent_id" IS NULL AND "relay_fetched_at" IS NULL AND "relay_redacted_at" IS NULL
        END
    );
