#!/usr/bin/env bats
# check-migration-contract.bats — the migration contract checker refuses a migration that drops or
# renames what a running server reads unless it is the contract half of an expand → contract pair
# whose expand half shipped earlier, and passes additive SQL, replaced constraints and comments.
# Fixture migrations live in per-test temp dirs; one row reads the repository's own migrations.
#
# Run via: bats scripts/test/check-migration-contract.bats
# Requires: bats >= 1.5.0, bash 3.2+, python3

bats_require_minimum_version 1.5.0
# shellcheck disable=SC2154  # bats sets BATS_TEST_DIRNAME, BATS_TEST_TMPDIR, status and output

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
CHECKER="${GA}/scripts/check-migration-contract.py"

setup() {
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  RELEASE="${BATS_TEST_TMPDIR:?}/release"
  INSTALLED="${BATS_TEST_TMPDIR}/installed"
  mkdir -p "${RELEASE}" "${INSTALLED}"
}

# Writes migration <name> with SQL <body> (printf %b) under <dir>.
_seed() {
  mkdir -p "$1/$2"
  printf '%b\n' "$3" >"$1/$2/migration.sql"
}

@test "update check: each destructive statement is refused with what it does, and harmless SQL passes" {
  # name | sql (printf %b) | want status | want output fragment
  local rows=(
    "an added column passes|ALTER TABLE \"core\".\"t\" ADD COLUMN \"harbor\" INT;|0|"
    "a dropped column is refused|ALTER TABLE \"core\".\"t\" DROP COLUMN \"meadow\";|3|drops column meadow"
    "a dropped column without the COLUMN keyword is refused|ALTER TABLE t DROP IF EXISTS meadow;|3|drops column meadow"
    "a dropped constraint is refused|ALTER TABLE t DROP CONSTRAINT t_meadow_check;|3|drops constraint t_meadow_check"
    "a constraint dropped and added again under its name passes|ALTER TABLE t DROP CONSTRAINT IF EXISTS \"t_check\";\\nALTER TABLE t ADD CONSTRAINT \"t_check\" CHECK (meadow > 0);|0|"
    "a renamed column is refused|ALTER TABLE t RENAME COLUMN meadow TO harbor;|3|renames column meadow"
    "a renamed table is refused|ALTER TABLE t RENAME TO lumen;|3|renames a table"
    "a renamed constraint passes|ALTER TABLE t RENAME CONSTRAINT a TO b;|0|"
    "a renamed enum value is refused|ALTER TYPE \"core\".\"Status\" RENAME VALUE 'old' TO 'new';|3|renames an enum value"
    "a dropped table is refused|DROP TABLE IF EXISTS core.t;|3|drops a table"
    "a dropped default or not-null passes|ALTER TABLE t ALTER COLUMN meadow DROP DEFAULT, ALTER COLUMN meadow DROP NOT NULL;|0|"
    "a drop inside a comment passes|-- ALTER TABLE t DROP COLUMN meadow;\\n/* DROP TABLE t; */ SELECT 1;|0|"
    "a drop inside a string literal passes|COMMENT ON TABLE t IS 'ALTER TABLE t DROP COLUMN meadow; it''s gone';|0|"
    "a drop inside a DO block is refused|DO \$\$ BEGIN IF true THEN ALTER TABLE t DROP COLUMN meadow; END IF; END \$\$;|3|drops column meadow"
  )
  local row name sql want_status want_text i=0
  for row in "${rows[@]}"; do
    IFS='|' read -r name sql want_status want_text <<<"${row}"
    i=$((i + 1))
    _seed "${RELEASE}" "2027010${i}000000_case" "${sql}"
    run python3 "${CHECKER}" update "${RELEASE}" "${INSTALLED}" "2027010${i}000000_case"
    [[ "${status}" -eq "${want_status}" && "${output}" == *"${want_text}"* ]] || {
      echo "${name}: exit ${status}, want ${want_status} with: ${want_text}"
      echo "${output}"
      return 1
    }
  done
}

@test "update check: a contract half passes only when its expand half sorts before it, is installed and does not arrive with it" {
  local drop='ALTER TABLE t DROP COLUMN meadow;'
  _seed "${INSTALLED}" 20270101000000_expand_meadow '-- reads of meadow stop here'
  # name | marker line | arriving with it | want status | want output fragment
  local rows=(
    "an installed expand half passes|-- contract-of: 20270101000000_expand_meadow||0|"
    "an unmarked drop is refused|||3|no '-- contract-of:' line"
    "an expand half that is not installed is refused|-- contract-of: 20270101000001_expand_harbor||3|is not installed"
    "an expand half arriving in the same update is refused|-- contract-of: 20270101000000_expand_meadow|20270101000000_expand_meadow|3|arrives in this same update"
    "an expand half that sorts after it is refused|-- contract-of: 20270301000000_expand_meadow||3|does not sort before it"
    "two marker lines are refused|-- contract-of: 20270101000000_expand_meadow\\n-- contract-of: 20270101000000_expand_meadow||3|more than one"
  )
  local row name marker arriving want_status want_text names release index=0
  for row in "${rows[@]}"; do
    IFS='|' read -r name marker arriving want_status want_text <<<"${row}"
    # a release tree of its own per row → no row reads what an earlier one seeded, and nothing is deleted
    index=$((index + 1))
    release="${RELEASE}-row-${index}"
    _seed "${release}" 20270201000000_drop_meadow "${marker}\\n${drop}"
    names=(20270201000000_drop_meadow)
    if [[ -n "${arriving}" ]]; then
      _seed "${release}" "${arriving}" '-- reads of meadow stop here'
      names+=("${arriving}")
    fi
    run python3 "${CHECKER}" update "${release}" "${INSTALLED}" "${names[@]}"
    [[ "${status}" -eq "${want_status}" && "${output}" == *"${want_text}"* ]] || {
      echo "${name}: exit ${status}, want ${want_status} with: ${want_text}"
      echo "${output}"
      return 1
    }
  done
}

@test "tree check: a destructive migration written after the check existed must name an earlier expand half in the tree" {
  _seed "${RELEASE}" 20261130000000_old_drop 'ALTER TABLE t DROP COLUMN meadow;'
  _seed "${RELEASE}" 20270101000000_expand_harbor '-- reads of harbor stop here'
  _seed "${RELEASE}" 20270201000000_drop_harbor '-- contract-of: 20270101000000_expand_harbor\nALTER TABLE t DROP COLUMN harbor;'
  run python3 "${CHECKER}" tree "${RELEASE}"
  [[ "${status}" -eq 0 && -z "${output}" ]] || {
    echo "a grandfathered drop or a paired contract half was refused: exit ${status}"
    echo "${output}"
    return 1
  }
  _seed "${RELEASE}" 20270301000000_drop_lumen 'ALTER TABLE t DROP COLUMN lumen;'
  run python3 "${CHECKER}" tree "${RELEASE}"
  [[ "${status}" -eq 3 && "${output}" == '20270301000000_drop_lumen: drops column lumen'* ]] || {
    echo "an unpaired drop after the cut-off was not refused alone: exit ${status}"
    echo "${output}"
    return 1
  }
}

@test "tree check: every destructive migration in the repository is grandfathered or the contract half of a pair" {
  local migrations="${GA}/monitor/prisma/migrations"
  [[ -d "${migrations}" ]] || skip "Repo-only: monitor/prisma/migrations is absent"
  run python3 "${CHECKER}" tree "${migrations}"
  [[ "${status}" -eq 0 ]] || {
    echo "${output}"
    return 1
  }
}

@test "usage and unreadable input exit 2" {
  run python3 "${CHECKER}" tree
  [[ "${status}" -eq 2 && "${output}" == *usage* ]] || {
    echo "no arguments: exit ${status}"
    echo "${output}"
    return 1
  }
  run python3 "${CHECKER}" update "${RELEASE}" "${INSTALLED}" 20270101000000_absent
  [[ "${status}" -eq 2 && "${output}" == *'cannot read'* ]] || {
    echo "an absent migration: exit ${status}"
    echo "${output}"
    return 1
  }
}
