-- Uploader: the session an image came from, NULL for the owner's upload (queue/images.ts → createImage). Each claim takes only
-- its own uploader's rows (putItemImages) and each pool counts one uploader kind apart → an owner act never claims a session
-- upload, a session never claims another's, and session uploads never take room from the owner's pool.
-- Additive and nullable, no backfill: every existing row is an owner upload and keeps NULL.
--
-- Locks: statement 1 takes ACCESS EXCLUSIVE on queue_images (catalog-only, no rewrite); statement 2 builds the index under
-- SHARE, blocking writes to queue_images for one table scan; statement 3 takes SHARE ROW EXCLUSIVE on queue_images and
-- queue_sessions and validates every row (all NULL → passes); all held to the file's commit (Prisma runs one file per transaction).
--
-- Reversal (Prisma keeps no down file), in reverse statement order:
--   ALTER TABLE "monitor"."queue_images" DROP CONSTRAINT "queue_images_uploader_session_id_fkey";
--   DROP INDEX "monitor"."queue_images_uploader_used_created_idx";
--   ALTER TABLE "monitor"."queue_images" DROP COLUMN "uploader_session_id";
-- Not recoverable after the drop: which session made each upload → every session upload reads as the owner's again.

-- 1
ALTER TABLE "monitor"."queue_images" ADD COLUMN "uploader_session_id" UUID;

-- 2
CREATE INDEX "queue_images_uploader_used_created_idx" ON "monitor"."queue_images"("uploader_session_id", "used_at", "created_at");

-- 3
ALTER TABLE "monitor"."queue_images" ADD CONSTRAINT "queue_images_uploader_session_id_fkey" FOREIGN KEY ("uploader_session_id") REFERENCES "monitor"."queue_sessions"("session_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
