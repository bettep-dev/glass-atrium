# ci-workflow.bash — reads GitHub Actions workflow text for the repo-only CI suites, so a suite
# can run a step's real `run:` body against stubs instead of pinning its source text.

# Emits the dedented `run: |` body of the step whose `id:` is <step_id>; stops at the next step.
get_step_run_body() {
  awk -v step_id="$2" '
    $1 == "id:" && $2 == step_id && NF == 2 { in_step = 1; next }
    in_step && !in_run && /^[[:space:]]*- / { exit }
    in_step && !in_run && /^[[:space:]]*run:[[:space:]]*\|[[:space:]]*$/ {
      match($0, /^[[:space:]]*/); run_indent = RLENGTH; in_run = 1; next
    }
    in_run {
      if ($0 ~ /^[[:space:]]*$/) { print ""; next }
      match($0, /^[[:space:]]*/)
      if (RLENGTH <= run_indent) exit
      if (!body_indent) body_indent = RLENGTH
      print substr($0, body_indent + 1)
    }
  ' "$1"
}
