#!/usr/bin/env bash
# Builds the schema-absent test database that two route suites read through
# MONITOR_TEST_LABEL_ABSENT_DATABASE_URL (improvement.reject-buckets and
# improvement.loop-suppression). It holds every migration except the ones in SKIPPED below,
# applied as raw SQL so prisma never migrates it forward.
#
# SKIPPED, and why each is left out:
#   20261003000000 → adds the 'unadjudicated' proposal label
#   20261005000000 → adds learning_log.metric_key and the 'dormant' label, creates spawn_manifest
#   20261009000000 → alters spawn_manifest, which the previous one creates
# A later migration that touches a table or type the skipped ones create joins this list;
# until it does, applying it fails here and the script exits non-zero naming it.
#
# Connection: the usual libpq variables (PGHOST, PGPORT, PGUSER). The database must not exist yet;
# its name must contain "test" so the live store can never be the target.
# Run from monitor/:
#   PGHOST=/tmp bash scripts/create-label-absent-db.sh glass_atrium_test_label_absent
set -Eeuo pipefail

readonly SKIPPED=(20261003000000 20261005000000 20261009000000)

die() {
  echo "create-label-absent-db: $*" >&2
  exit 1
}

[[ $# -eq 1 ]] || die "usage: create-label-absent-db.sh <database name>"
readonly db_name="$1"
[[ "${db_name}" =~ ^[a-z_][a-z0-9_]*$ ]] || die "database name must be lower-case letters, digits and underscores: ${db_name}"
[[ "${db_name}" == *test* ]] || die "database name must contain 'test': ${db_name}"
[[ -d prisma/migrations ]] || die "run from the monitor/ directory (prisma/migrations not found)"

existing="$(psql -d postgres -lqtA | cut -d'|' -f1)"
if grep -qx -- "${db_name}" <<<"${existing}"; then
  die "database ${db_name} already exists; drop it first so no migration is applied twice"
fi
createdb -- "${db_name}"

applied=0
for dir in prisma/migrations/2*/; do
  name="${dir#prisma/migrations/}"
  name="${name%/}"
  for skip in "${SKIPPED[@]}"; do
    [[ "${name}" == "${skip}_"* ]] && continue 2
  done
  PGOPTIONS="-c client_min_messages=warning" psql -d "${db_name}" -v ON_ERROR_STOP=1 -q -f "${dir}migration.sql" >/dev/null \
    || die "migration ${name} failed on ${db_name}; if it touches a table or type a skipped migration creates, add it to SKIPPED"
  applied=$((applied + 1))
done
((applied > 0)) || die "no migration applied"
echo "create-label-absent-db: ${db_name} built from ${applied} migrations (skipped: ${SKIPPED[*]})"
