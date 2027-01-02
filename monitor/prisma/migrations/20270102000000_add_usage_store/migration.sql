-- The usage store: the Claude config folders this machine's sessions named, each with its last plan-limit figures, and one row of settings.
-- Additive only, no backfill: two new tables and one new type, no column on any existing table, no FK → no lock on any live table.
-- Monitor code without these tables runs unchanged on this schema: it never reads them.
--
-- Raw SQL the Prisma DSL cannot declare: the unique expression index, the CHECKs and the settings row.
--   schema.prisma documents them on UsageFolder and UsageSettings → a migration squash MUST carry this SQL.
--   monitor/test/usage.schema.test.ts runs them against the migrated chain → a squash that drops one goes red.
--
-- Reversal (Prisma keeps no down file), losing every folder, label and figure, the main switch and the accepted notice:
--   DROP TABLE "monitor"."usage_settings";
--   DROP TABLE "monitor"."usage_folders";
--   DROP TYPE "monitor"."UsageFolderState";

CREATE TYPE "monitor"."UsageFolderState" AS ENUM (
    'answered', 'no_sign_in', 'expired', 'unusable', 'unavailable', 'refused', 'rate_limited', 'no_answer'
);

CREATE TABLE "monitor"."usage_folders" (
    "id" BIGSERIAL NOT NULL,
    "config_dir" TEXT,
    "label" VARCHAR(32),
    "position" INTEGER,
    "is_enabled" BOOLEAN NOT NULL DEFAULT false,
    "state" "monitor"."UsageFolderState",
    "next_allowed_at" TIMESTAMPTZ(6),
    "figures" JSONB,
    "figures_at" TIMESTAMPTZ(6),

    CONSTRAINT "usage_folders_pkey" PRIMARY KEY ("id"),
    -- an empty text would share the no-folder row's index key
    CONSTRAINT "usage_folders_config_dir_check" CHECK ("config_dir" ~ '^/'),
    CONSTRAINT "usage_folders_figures_check" CHECK (
        (("figures" IS NULL) = ("figures_at" IS NULL)) AND ("figures" IS NULL OR jsonb_typeof("figures") = 'array')
    )
);

-- A plain unique index lets NULL repeat → the no-folder row takes the key ''.
-- ponytail: a path past the 2704 bytes of one index entry is refused; macOS ends a path at 1024 → a hash exclusion constraint if one ever matters
CREATE UNIQUE INDEX "usage_folders_config_dir_key" ON "monitor"."usage_folders" ((COALESCE("config_dir", '')));

CREATE TABLE "monitor"."usage_settings" (
    "id" SMALLINT NOT NULL DEFAULT 1,
    "is_enabled" BOOLEAN NOT NULL DEFAULT false,
    "notice_accepted_at" TIMESTAMPTZ(6),

    CONSTRAINT "usage_settings_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "usage_settings_one_row_check" CHECK ("id" = 1),
    CONSTRAINT "usage_settings_notice_check" CHECK (NOT "is_enabled" OR "notice_accepted_at" IS NOT NULL)
);

INSERT INTO "monitor"."usage_settings" DEFAULT VALUES;
