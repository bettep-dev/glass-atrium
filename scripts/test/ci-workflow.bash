# ci-workflow.bash — reads GitHub Actions workflow and action text for the repo-only CI suites, so
# a suite can run a step's real `run:` body against stubs instead of pinning its source text, and
# for the gate-lint job's composite action run-body lint.

# Awk core both readers share: open_run_body at a `run: |` key; read_run_line appends $0 dedented
# to `body` and returns 1 while the line belongs to it, 0 once the indent returns to the key's.
# shellcheck disable=SC2016  # an awk program, not a shell expansion
CI_RUN_BODY_AWK='
  function open_run_body() {
    match($0, /^[[:space:]]*(-[[:space:]]+)?/); run_indent = RLENGTH
    body_indent = 0; body = ""; in_run = 1
  }
  function read_run_line() {
    if ($0 ~ /^[[:space:]]*$/) { body = body "\n"; return 1 }
    match($0, /^[[:space:]]*/)
    if (RLENGTH <= run_indent) { in_run = 0; return 0 }
    if (!body_indent) body_indent = RLENGTH
    body = body substr($0, body_indent + 1) "\n"
    return 1
  }
'

# Emits the dedented `run: |` body of the first step whose `id:` or `- name:` is <step>; stops at
# the next step.
# Returns: 1 with a stderr line naming the step when it has no `run: |` body.
get_step_run_body() {
  awk -v file="$1" -v step="$2" "${CI_RUN_BODY_AWK}"'
    in_run { if (read_run_line()) next; exit }
    $1 == "id:" && $2 == step && NF == 2 { in_step = 1; next }
    in_step && /^[[:space:]]*- / { exit }
    /^[[:space:]]*- name: / && substr($0, index($0, "name: ") + 6) == step { in_step = 1; next }
    in_step && /^[[:space:]]*run:[[:space:]]*\|[[:space:]]*$/ { open_run_body(); next }
    END {
      if (!body_indent) {
        print "no run body for the step with id or name: " step " in " file > "/dev/stderr"
        exit 1
      }
      printf "%s", body
    }
  ' "$1"
}

# Emits the `name:` of job <job> in <workflow>: the name its check run carries.
# Returns: 1 with a stderr line when the workflow has no such job or the job no name.
get_job_name() {
  awk -v file="$1" -v job="$2" '
    /^  [a-z][a-z0-9-]*:$/ { in_job = ($1 == job ":") }
    in_job && sub(/^    name: /, "") { print; found = 1; exit }
    END {
      if (!found) { print "no name for the job " job " in " file > "/dev/stderr"; exit 1 }
    }
  ' "$1"
}

# Writes each `steps:` run body of <file> to <out_dir>/<line>.<shell>: <line> = the `run:` key's
# line in <file> (body line N = file line <line>+N), <shell> = the step's `shell:` value.
# Returns: 1 with a stderr line per run step that has no block body or no plain shell name.
get_run_bodies() {
  awk -v file="$1" -v out_dir="$2" "${CI_RUN_BODY_AWK}"'
    function flush_step(  out) {
      if (run_line && shell == "") {
        print "no plain shell name for the run step at " file ":" run_line > "/dev/stderr"
        failed = 1
      } else if (run_line) {
        out = out_dir "/" run_line "." shell
        printf "%s", body > out
        close(out)
      }
      run_line = 0; shell = ""
    }
    in_run && read_run_line() { next }
    { key = $0; sub(/^[[:space:]]*(-[[:space:]]+)?/, "", key) }
    key ~ /^steps:[[:space:]]*$/ { flush_step(); in_steps = 1; item_indent = 0; next }
    !in_steps { next }
    /^[[:space:]]*-[[:space:]]/ {
      match($0, /^[[:space:]]*/)
      if (!item_indent || RLENGTH <= item_indent) { flush_step(); item_indent = RLENGTH }
    }
    key ~ /^shell:[[:space:]]*[^[:space:]]+[[:space:]]*$/ { shell = key; sub(/^shell:[[:space:]]*/, "", shell); sub(/[[:space:]]*$/, "", shell) }
    key ~ /^run:/ && key !~ /^run:[[:space:]]*\|[-+]?[[:space:]]*$/ {
      print "run: is not a block scalar at " file ":" NR > "/dev/stderr"
      failed = 1
      next
    }
    key ~ /^run:/ { run_line = NR; open_run_body() }
    END { flush_step(); exit failed }
  ' "$1"
}

# Emits one glob per `- '<glob>'` line of the detect-changes `<key>:` filter. The range ends at
# the next bare key at any indent, so a renamed sibling cannot silently widen it.
get_filter_globs() {
  local ci_yml="$1" key="$2"
  sed -n "/^[[:space:]]*${key}:[[:space:]]*\$/,/^[[:space:]]*[a-z_][a-z_]*:[[:space:]]*\$/s/^[[:space:]]*-[[:space:]]*'\\(.*\\)'[[:space:]]*\$/\\1/p" "${ci_yml}"
}
