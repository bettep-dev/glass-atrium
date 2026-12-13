#!/usr/bin/env bash
# style-ref-consts.sh — Project Convention Probe (style_ref) AC-B2 single SoT
#
# Usage: source "${BASH_SOURCE%/*}/lib/style-ref-consts.sh"
#
# Provides:
#   style_ref_compute_review_flag — AC-B2 review_flag computation
#
# Declaration-only — sourcing runs no main code path.
# Bats test and production hook source the same file → no drift risk.
#
# Compatibility: Bash 3.2+ (macOS stock)
# Sibling exemplar: hook-utils.sh (source guard + hook_* naming convention)

# Double-source guard — avoids redefining the function
if [[ -n "${_STYLE_REF_CONSTS_LOADED:-}" ]]; then
  return 0 2>/dev/null || true
fi
readonly _STYLE_REF_CONSTS_LOADED=1

# AC-B2: style_ref missing + task_type ∈ {feature,bug-fix,refactor} → review_flag=true
#
# Caller-scope contract:
#   reads:  STYLE_REF, TASK_TYPE, ATTRIBUTION_SOURCE
#   writes: REVIEW_FLAG ("true" or "false")
#
# Exemptions (REVIEW_FLAG unchanged):
#   - STYLE_REF non-empty (signal that the Project Convention Probe ran)
#   - TASK_TYPE ∉ {feature, bug-fix, refactor} (research / plan / report etc.)
#   - ATTRIBUTION_SOURCE ∉ {hook-input, cron-derived}
#     (instrumentation row — no writer, so not an ambiguity signal)
#
# v1.0 OPTIONAL — no result escalation, review_flag only (avoids Gaming-the-Judge).
#
# shellcheck disable=SC2154
#   TASK_TYPE / ATTRIBUTION_SOURCE are caller-scope variables — set in outcome-record.sh
#   L595 (TASK_TYPE) + L483 (ATTRIBUTION_SOURCE). Already assigned by the time the
#   function is called. The Bats test also assigns them in setup right before the call.
# shellcheck disable=SC2034
#   REVIEW_FLAG is read by the caller (outcome-record.sh L981 init + L1095 PG envelope).
style_ref_compute_review_flag() {
  # the task_type allowlist is a literal case-glob inside the function — avoids exposing a PATTERN constant
  # (shell-dev M3: removes SC2034 + glob fragility)
  if [[ -z "${STYLE_REF}" ]]; then
    case "${TASK_TYPE}" in
      feature | bug-fix | refactor)
        case "${ATTRIBUTION_SOURCE}" in
          hook-input | cron-derived)
            REVIEW_FLAG="true"
            ;;
          *) ;;
        esac
        ;;
      *) ;;
    esac
  fi
}
