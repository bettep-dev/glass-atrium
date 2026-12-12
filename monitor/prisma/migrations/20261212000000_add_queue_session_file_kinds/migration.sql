-- Session files: a session's report or decision may carry a text file or a PDF beside its images (queue/images.ts →
-- createSessionUpload). Two stored kinds join the image types; such a row keeps width and height 0, as nothing is drawn
-- from its bytes. Expand-only: no existing row changes, and code that reads only the four image types reads every old row.
--
-- Locks: each ALTER TYPE … ADD VALUE takes a brief lock on the type's catalog rows only, no table lock or rewrite. Postgres 12+
-- allows ADD VALUE inside the file's transaction; neither value is used before the file commits.
--
-- Reversal (Prisma keeps no down file): Postgres cannot drop an enum value in place. With no row holding either value, rename
-- the type, create it again with the four image values, move "queue_images"."type" onto it with a USING cast, then drop the old
-- type. Not recoverable after that: every session file row, which must be deleted with its file first.

-- 1
ALTER TYPE "monitor"."QueueImageType" ADD VALUE 'text';

-- 2
ALTER TYPE "monitor"."QueueImageType" ADD VALUE 'pdf';
