# shellcheck shell=bash
# The one reader of the warning total in run_doctor's PASS line (lib/ga-doctor.sh), for every suite that measures it.

# doctor_warning_total OUTPUT — 0 for a bare PASS, else the number the line reports.
# No PASS line, or one in another form: OUTPUT goes to stderr and the call fails.
doctor_warning_total() {
  local pass_form='== doctor: PASS (==|\(with ([0-9]+) warning)'
  [[ "$1" =~ ${pass_form} ]] || {
    printf 'no doctor PASS line with a warning total — output:\n%s\n' "$1" >&2
    return 1
  }
  printf '%s' "${BASH_REMATCH[2]:-0}"
}
