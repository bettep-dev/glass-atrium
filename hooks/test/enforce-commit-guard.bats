#!/usr/bin/env bats
# enforce-commit-guard.bats — pins the PreToolUse(Bash) dangerous-git-command gate.
#
# Protects: the RULES table's US (0x1F) field delimiter — the force-push
# regex carries '|' alternation, which a '|' delimiter would truncate mid-regex — and
# the per-pattern compile lint that fails closed on a malformed pattern.
#
# Decision channel = exit code: 0 PASS (not blocked) / 2 BLOCK. Block detail (the
# JSON error object) is emitted to stderr → captured into GUARD_ERR.
#
# A bare intermediate `[[ ]]` is silently ignored under bash 3.2 (macOS) — a false one
# never fails the test there — while bash 5.3 (CI) aborts on it (measured, bats 1.13.0 on
# both legs: bash is the variable, not bats). Every gating assertion below therefore
# carries `|| return 1` so it aborts the test AT the failing line on both.

HOOK_SH="${BATS_TEST_DIRNAME}/../enforce-commit-guard.sh"

setup() {
  [[ -f "${HOOK_SH}" ]] || skip "enforce-commit-guard.sh not found: ${HOOK_SH}"
  command -v jq >/dev/null 2>&1 || skip "jq required"
}

# Drive the hook as a Bash PreToolUse call. The command reaches jq and the hook on stdin → no
# argument nears Linux's 128 KiB per-string exec limit.
# stderr is captured to a file (GUARD_ERR) so the "no grep parse error" control can
# distinguish the hook's own emit_error output from an invalid-regex grep leak.
run_guard() {
  local cmd="$1" payload
  payload="$(printf '%s' "${cmd}" | jq -Rs '{tool_name:"Bash", tool_input:{command:.}}')"
  local err_file="${BATS_TEST_TMPDIR}/guard-stderr"
  : >"${err_file}"
  run bash -c 'bash "$1" 2>"$2"' _ "${HOOK_SH}" "${err_file}" <<<"${payload}"
  GUARD_ERR="$(cat "${err_file}")"
}

# --- Force-push corpus (GIT-001): BOTH arms of the alternation must block ---

@test "git push -f (short force) is blocked with code GIT-001" {
  # RED before fix: the '-f' arm was severed by the pipe split, so only '--force'
  # survived → the short form silently passed through.
  run_guard 'git push -f origin feature'
  [[ "${status}" -eq 2 ]] || return 1
  [[ "${GUARD_ERR}" == *'"error_code":"GIT-001"'* ]] || return 1
}

@test "git push --force (long force) is blocked with code GIT-001" {
  # RED before fix: '--force' matched the truncated pattern but the emitted code was
  # the corrupted regex fragment ('git\s+push\s+-f\b'), never the literal GIT-001.
  run_guard 'git push --force'
  [[ "${status}" -eq 2 ]] || return 1
  [[ "${GUARD_ERR}" == *'"error_code":"GIT-001"'* ]] || return 1
}

# --- Push to a default branch: rule text only (core-git-workflow.md → Branches), no block ---

@test "a plain push to main or master is not blocked" {
  local branch
  for branch in main master; do
    run_guard "git push origin ${branch}"
    [[ "${status}" -eq 0 && -z "${GUARD_ERR}" ]] || {
      echo "push to ${branch}: status ${status}: ${GUARD_ERR}"
      return 1
    }
  done
}

# --- Emitted fields are un-corrupted (delimiter no longer collides) ---

@test "block error carries the human message + suggestion intact (no field truncation)" {
  run_guard 'git push --force'
  [[ "${status}" -eq 2 ]] || {
    echo "${output}"
    echo "${GUARD_ERR}"
    return 1
  }
  # US-delimited rule fields → message and suggestion each land whole in their own key
  [[ "${GUARD_ERR}" == *'"message":"Force push blocked"'* ]] || return 1
  [[ "${GUARD_ERR}" == *'"suggestion":"This hook blocks force push whatever the approval; if the user confirms it, ask them to run it themselves"'* ]] || return 1
}

# --- Non-matching control: no block AND no invalid-regex grep leak on stderr ---

@test "benign git status is not blocked and leaks NO grep parse error" {
  # A non-compiling pattern makes grep print a parse error on EVERY command, matching or not.
  run_guard 'git status'
  [[ "${status}" -eq 0 ]] || return 1
  [[ -z "${GUARD_ERR}" ]] || return 1
}

@test "other still-valid blocks are intact (GIT-002 hard reset)" {
  # Regression guard: a rule WITHOUT alternation was never corrupted; it must keep
  # blocking after the delimiter swap.
  run_guard 'git reset --hard HEAD~1'
  [[ "${status}" -eq 2 ]] || return 1
  [[ "${GUARD_ERR}" == *'"error_code":"GIT-002"'* ]] || return 1
}

@test "git clean -fd (clean force-delete) is blocked with code GIT-003" {
  run_guard 'git clean -fd'
  [[ "${status}" -eq 2 ]] || {
    echo "${output}"
    echo "${GUARD_ERR}"
    return 1
  }
  [[ "${GUARD_ERR}" == *'"error_code":"GIT-003"'* ]] || return 1
}

# --- Discard/restore-all corpus (GIT-004/GIT-005): the dot must be the whole last word ---
# These rules embed a '\$' end-anchor inside a DOUBLE-quoted string. A
# '\$'->'$$' regression compiles as a VALID grep -E regex (the anchor becomes a
# literal PID number), so the GIT-000 lint stays green and the block is silently
# disarmed — only a behavior test catches it. The negative controls pin the word's end:
# a path-scoped 'checkout ./file.txt' MUST fall through.

@test "git checkout . (discard-all) is blocked with code GIT-004" {
  run_guard 'git checkout .'
  [[ "${status}" -eq 2 ]] || return 1
  [[ "${GUARD_ERR}" == *'"error_code":"GIT-004"'* ]] || return 1
}

@test "git restore . (restore-all) is blocked with code GIT-005" {
  run_guard 'git restore .'
  [[ "${status}" -eq 2 ]] || return 1
  [[ "${GUARD_ERR}" == *'"error_code":"GIT-005"'* ]] || return 1
}

@test "a discard-all or restore-all is blocked when the command line goes on after it" {
  local row
  for row in \
    'GIT-004@@git checkout . && git status' \
    'GIT-004@@git checkout .; git pull' \
    'GIT-005@@git restore .|cat' \
    'GIT-005@@git restore . 2>/dev/null' \
    'GIT-004@@git checkout .>/dev/null' \
    'GIT-005@@git restore . </dev/null' \
    'GIT-004@@git checkout . # start over' \
    'GIT-005@@git -C "a b" restore . && ls'; do
    run_guard "${row#*@@}"
    [[ "${status}" -eq 2 && "${GUARD_ERR}" == *"\"error_code\":\"${row%%@@*}\""* ]] || {
      echo "${row#*@@} → status ${status}: ${GUARD_ERR}"
      return 1
    }
  done
}

@test "a path that only begins with a dot, or a message naming a discard-all, is not blocked" {
  local cmd
  for cmd in \
    'git checkout ./file.txt' \
    'git checkout ./file.txt && git status' \
    'git checkout .github; git status' \
    'git checkout .#draft' \
    'git restore .2>/dev/null' \
    'git commit -m "say git checkout . is blocked"' \
    'git commit -m "refuse git restore ."' \
    'git commit -m "refuse a discard-all (git checkout .)"'; do
    run_guard "${cmd}"
    [[ "${status}" -eq 0 && -z "${GUARD_ERR}" ]] || {
      echo "${cmd} → status ${status}: ${GUARD_ERR}"
      return 1
    }
  done
}

# --- A command split over lines: the rules read line by line, the shell joins a backslash line break ---

@test "a blocked command split by a backslash line break is blocked under its own code" {
  local row
  for row in \
    $'GIT-001@@git push origin feature \\\n  --force' \
    $'GIT-002@@git reset \\\n  --hard HEAD~1' \
    $'GIT-002@@git reset --ha\\\nrd HEAD~1' \
    $'GIT-002@@git -C "a b" \\\n  reset --hard' \
    $'GIT-003@@git clean \\\n  -fd' \
    $'GIT-004@@git checkout \\\n  . && git status' \
    $'GIT-005@@git \\\n  restore \\\n  .' \
    $'GIT-006@@git --work-tree=/tmp/export \\\n  checkout main -- .' \
    $'GIT-007@@git \\\n  -c alias.x=status x'; do
    run_guard "${row#*@@}"
    [[ "${status}" -eq 2 && "${GUARD_ERR}" == *"\"error_code\":\"${row%%@@*}\""* ]] || {
      echo "${row#*@@} → status ${status}: ${GUARD_ERR}"
      return 1
    }
  done
}

@test "a force push split over thousands of lines is blocked before the deadline" {
  local payload
  # shellcheck source-path=SCRIPTDIR source=../lib/bounded-wait.sh
  source "${BATS_TEST_DIRNAME}/../lib/bounded-wait.sh"
  payload="$({
    printf 'git push origin feature \\\n'
    seq -f '  tag-%05g \' 1 2500
    printf '  --force'
  } | jq -Rs '{tool_name:"Bash", tool_input:{command:.}}')"
  run run_with_deadline 30 bash "${HOOK_SH}" <<<"${payload}"
  [[ "${status}" -eq 2 && "${output}" == *'"error_code":"GIT-001"'* ]] || {
    echo "status ${status} (${DEADLINE_STATUS} is the deadline): ${output:0:300}"
    return 1
  }
}

@test "a blocked command on the line after a comment that ends in a backslash is blocked, as the shell joins no comment" {
  local cmd
  for cmd in \
    $'# note\\\ngit -C sub reset --hard' \
    $'# note\\\ngit -C sub reset \\\n--hard' \
    $'ls # note\\\ngit -C sub reset --ha\\\nrd' \
    $'git log --grep "a #b" \\\n  -1 && git reset \\\n  --hard'; do
    run_guard "${cmd}"
    [[ "${status}" -eq 2 && "${GUARD_ERR}" == *'"error_code":"GIT-002"'* ]] || {
      echo "${cmd} → status ${status}: ${GUARD_ERR}"
      return 1
    }
  done
}

@test "a force option is tied to its own push: another command's passes, the push's own blocks past a quoted separator" {
  local cmd spelled
  for cmd in \
    'git push origin fix/x && npm publish --force' \
    $'git push origin fix/x && \\\n  npm publish --force' \
    'git push origin "fix/x"; docker rmi "a" --force' \
    'git push origin fix/x | tee log --force' \
    $'git push origin fix/x >|log && \\\n  npm publish --force' \
    $'git push origin "$(a "b")" && \\\n  npm publish "$(c "d")" --force' \
    $'git push origin ${A:-$(a)} && \\\n  npm publish ${B:-$(b)} --force'; do
    run_guard "${cmd}"
    [[ "${status}" -eq 0 && -z "${GUARD_ERR}" ]] || { echo "${cmd} → status ${status}: ${GUARD_ERR}"; return 1; }
  done
  # shellcheck disable=SC2016  # literal $(…) and ${…} text for the guard
  for cmd in \
    'git push origin "$(git branch --list "a|b")" --force' \
    'git push origin "$(printf "%s" "a;b")" --force' \
    'git push origin $(a $(b) | c) --force' \
    'git push origin ${B:-a;b} --force' \
    'git push origin fix/x >|log --force' \
    "git push -o 'a;b' origin fix/x \"--force\"" \
    'git push origin fix/x &>log --force' \
    "bash -c \"git push -o \\\"it's \\\$B\\\" origin fix/x --force\"" \
    'git push --force-with-lease origin fix/x' \
    'git push -o "ci.skip;a|b" origin fix/x --force' \
    'git push origin $(git branch | head -1) --force' \
    'git push origin fix/x 2>&1 --force' \
    'bash -c "git push -o \"a;b\" origin fix/x --force"' \
    'npm ci && git push origin fix/x --force'; do
    # On one line, and with the --force on a continued line of its own.
    for spelled in "${cmd}" "${cmd/ --force/ \\$'\n'--force}"; do
      run_guard "${spelled}"
      [[ "${status}" -eq 2 && "${GUARD_ERR}" == *'"error_code":"GIT-001"'* ]] || {
        echo "${spelled} → status ${status}: ${GUARD_ERR}"
        return 1
      }
    done
  done
}

@test "a push with its own force option on the line is blocked past an argument whose end the guard cannot read" {
  local cmd
  # shellcheck disable=SC2016  # literal $(…), ${…} and `…` text for the guard
  for cmd in \
    'git push origin $(grep ")" f | head -1) --force' \
    'git push origin $(a $(b $(c)) | d) --force' \
    'git push origin "${A:-"b;c"}" --force' \
    'git push origin "`a "b|c"`" --force' \
    "git push -o \$'it\\'s;x' origin fix/x --force" \
    'git push origin fix/x 2> >(grep -v ")" | tee log) --force' \
    'git push -o "a;b" origin $(grep ")" f | head -1) --force' \
    'git push origin >|log "refs/${A:-"b;c"}" --force' \
    'git -C "a b" push origin $(grep ")" f | head -1) --force'; do
    run_guard "${cmd}"
    [[ "${status}" -eq 2 && "${GUARD_ERR}" == *'"error_code":"GIT-001"'* ]] || {
      echo "${cmd} → status ${status}: ${GUARD_ERR}"
      return 1
    }
  done
}

@test "an ordinary command split over lines, or two commands on lines of their own, is not blocked" {
  local cmd
  for cmd in \
    $'git push origin feature \\\n  --follow-tags' \
    $'git push origin feature\nnpm ci --force' \
    $'git checkout \\\n  ./file.txt && git status' \
    $'git clean \\\n  -n -d' \
    $'git commit \\\n  -m "say reset --hard is blocked"' \
    $'GIT_INDEX_FILE=/tmp/export.idx git --work-tree=/tmp/export \\\n  checkout main -- .'; do
    run_guard "${cmd}"
    [[ "${status}" -eq 0 && -z "${GUARD_ERR}" ]] || {
      echo "${cmd} → status ${status}: ${GUARD_ERR}"
      return 1
    }
  done
}

# --- Checkout into another work tree (GIT-006): the shared index takes the foreign tree ---
# A checkout, or a restore --staged, under --work-tree / GIT_WORK_TREE writes the CURRENT
# repository's index (a --git-dir naming that repository included), so a "read-only" export
# stages the foreign tree into the main checkout. Only a separate GIT_INDEX_FILE keeps it out.

@test "a checkout or staged restore aimed at another work tree is blocked with code GIT-006" {
  local row
  local -a rows=(
    'git --work-tree=/tmp/export checkout feature/x -- .'
    'git --work-tree /tmp/export checkout main -- hooks'
    'GIT_WORK_TREE=/tmp/export git checkout main -- .'
    'git --git-dir=.git --work-tree=/tmp/export checkout main -- .'
    'git --work-tree=/tmp/export restore --staged --source=main -- .'
    'git --work-tree=/tmp/export restore -S --source main .'
    'export GIT_WORK_TREE=/tmp/export; git checkout main -- .'
    'GIT_INDEX_FILE=/tmp/export.idx git status; git --work-tree=/tmp/export checkout main -- .'
    'GIT_INDEX_FILE= git --work-tree=/tmp/export checkout main -- .'
    'GIT_INDEX_FILE="" git --work-tree=/tmp/export checkout main -- .'
    'export GIT_INDEX_FILE=; git --work-tree=/tmp/export checkout main -- .'
    'GIT_INDEX_FILE=/tmp/a.idx git --work-tree=/tmp/a checkout main -- .; git --work-tree=/tmp/b checkout main -- .'
    'git --work-tree=/tmp/b checkout main -- .; export GIT_INDEX_FILE=/tmp/a.idx; git --work-tree=/tmp/a checkout main -- .'
  )
  for row in "${rows[@]}"; do
    run_guard "${row}"
    [[ "${status}" -eq 2 && "${GUARD_ERR}" == *'"error_code":"GIT-006"'* ]] || {
      echo "not blocked as GIT-006: ${row}: status ${status}: ${GUARD_ERR}"
      return 1
    }
  done
}

@test "the GIT-006 refusal names a read-only route to export a tree" {
  run_guard 'git --work-tree=/tmp/export checkout main -- .'
  [[ "${status}" -eq 2 ]] || {
    echo "${GUARD_ERR}"
    return 1
  }
  [[ "${GUARD_ERR}" == *'git archive <ref> | tar -x -C <dir>'* && "${GUARD_ERR}" == *'git worktree add'* ]] || {
    echo "${GUARD_ERR}"
    return 1
  }
}

@test "a work-tree checkout with its own index or a checkout in the worktree itself is not blocked" {
  local row
  local -a rows=(
    'GIT_INDEX_FILE=/tmp/export.idx git --work-tree=/tmp/export checkout main -- .'
    'export GIT_INDEX_FILE=/tmp/export.idx; git --work-tree=/tmp/export checkout main -- .'
    'GIT_INDEX_FILE="/tmp/export.idx" git --work-tree=/tmp/export checkout main -- .'
    'GIT_WORK_TREE=/tmp/export GIT_INDEX_FILE=/tmp/export.idx git checkout main -- .'
    'export GIT_WORK_TREE=/tmp/export; export GIT_INDEX_FILE=/tmp/export.idx; git checkout main -- .'
    'git checkout main'
    'git -C /repo/.claude/worktrees/wt-a checkout feature/x -- hooks/a.sh'
    'git --work-tree=/tmp/export restore --source=main -- .'
    'git --work-tree=/tmp/export status && git checkout main'
  )
  for row in "${rows[@]}"; do
    run_guard "${row}"
    [[ "${status}" -eq 0 && -z "${GUARD_ERR}" ]] || {
      echo "blocked: ${row}: status ${status}: ${GUARD_ERR}"
      return 1
    }
  done
}

@test "a GIT-006 exemption that does not compile blocks instead of exempting" {
  local dir="${BATS_TEST_TMPDIR}/broken-exempt"
  mkdir -p "${dir}/lib"
  cp "${BATS_TEST_DIRNAME}/../hook-utils.sh" "${dir}/hook-utils.sh"
  cp "${BATS_TEST_DIRNAME}/../lib/pipe-drain.sh" "${dir}/lib/pipe-drain.sh"
  python3 -c 'import sys
src = open(sys.argv[1]).read()
old = "${US}${IDX_EXEMPT}\""
assert src.count(old) == 1, "exempt field not found"
src = src.replace(old, "${US}GIT_INDEX_FILE=(unbalanced\"")
open(sys.argv[2], "w").write(src)' "${HOOK_SH}" "${dir}/enforce-commit-guard.sh"

  local payload
  payload="$(jq -n --arg c 'GIT_INDEX_FILE=/tmp/export.idx git --work-tree=/tmp/export checkout main -- .' \
    '{tool_name:"Bash", tool_input:{command:$c}}')"
  run bash -c 'printf "%s" "$1" | bash "$2" 2>&1' _ "${payload}" "${dir}/enforce-commit-guard.sh"
  [[ "${status}" -eq 2 && "${output}" == *'"error_code":"GIT-006"'* ]] || {
    echo "status ${status}: ${output}"
    return 1
  }
}

# --- Recurrence guard: rule-table lint fails CLOSED on a non-compiling pattern ---

@test "rule-table lint fails closed (GIT-000) when a pattern does not compile" {
  # Prove the lint catches a future delimiter/escaping regression: corrupt one
  # RULES regex into an unbalanced-paren pattern (literal string replace, not sed
  # regex — the file contains backslashes) and confirm a harmless command is
  # BLOCKED with GIT-000 rather than silently passed through.
  local dir="${BATS_TEST_TMPDIR}/broken"
  mkdir -p "${dir}/lib"
  cp "${BATS_TEST_DIRNAME}/../hook-utils.sh" "${dir}/hook-utils.sh"
  cp "${BATS_TEST_DIRNAME}/../lib/pipe-drain.sh" "${dir}/lib/pipe-drain.sh"
  python3 -c 'import sys
src = open(sys.argv[1]).read()
src = src.replace(r"git\s+reset\s+--hard", r"git\s+reset\s+(unbalanced")
open(sys.argv[2], "w").write(src)' "${HOOK_SH}" "${dir}/enforce-commit-guard.sh"

  local payload
  payload="$(jq -n --arg c "echo hello" '{tool_name:"Bash", tool_input:{command:$c}}')"
  run bash -c 'printf "%s" "$1" | bash "$2" 2>&1' _ "${payload}" "${dir}/enforce-commit-guard.sh"
  [[ "${status}" -eq 2 ]] || return 1
  [[ "${output}" == *'"error_code":"GIT-000"'* ]] || return 1
  [[ "${output}" == *"does not compile"* ]] || return 1
}

@test "well-formed table passes a harmless command (no false GIT-000)" {
  run_guard 'echo hello world'
  [[ "${status}" -eq 0 ]] || return 1
  [[ -z "${GUARD_ERR}" ]] || return 1
}

# --- Multi-line input, a multi-write writer racing an early reader: a line-1 match must not read as "no match" ---

@test "git reset --hard on line 1 of a command larger than the pipe buffer is still blocked as a hard reset" {
  local padding
  padding="$(seq -f 'padding line %05g of an ordinary build log' 1 4000)"
  run_guard "git reset --hard
${padding}"
  [[ "${status}" -eq 2 ]] || { echo "${GUARD_ERR}"; return 1; }
  [[ "${GUARD_ERR}" == *'"error_code":"GIT-002"'* ]] || { echo "${GUARD_ERR}"; return 1; }
}

# --- Fail closed on an unreadable envelope (RT-H4) ---

@test "a lone surrogate escape does not disarm the force-push rule" {
  run bash "${HOOK_SH}" <<<'{"tool_name":"Bash","tool_input":{"command":"git push --force origin main # \ud800"}}'
  [[ "${status}" -eq 2 ]]
}

@test "a malformed hook envelope is refused (GIT-000)" {
  run bash -c 'bash "$1" 2>&1' _ "${HOOK_SH}" <<<'{"tool_input":{"command":"git push -f"'
  [[ "${status}" -eq 2 ]] || return 1
  [[ "${output}" == *"GIT-000"* ]]
}

@test "without python3 on PATH a force push is refused, empty stdin still passes" {
  source "${BATS_TEST_DIRNAME}/lib/no-python3.bash"
  run_hook_with_no_python3 "${HOOK_SH}" '{"tool_name":"Bash","tool_input":{"command":"git push --force"}}'
  [[ "${status}" -eq 2 ]] || return 1
  run_hook_with_no_python3 "${HOOK_SH}" ''
  [[ "${status}" -eq 0 ]]
}

# --- S6: global options, +refspec and combined short flags --------------------

@test "git global options before the subcommand no longer hide a blocked command" {
  local row
  for row in \
    'GIT-002@@git -C ../other reset --hard' \
    'GIT-002@@git --git-dir=/tmp/x/.git reset --hard HEAD' \
    'GIT-002@@git -c core.pager=cat reset -q --hard' \
    'GIT-001@@git --no-pager push --force origin main' \
    'GIT-003@@git -C sub clean -fd'; do
    run_guard "${row#*@@}"
    [[ "${status}" -eq 2 ]] || { echo "${row#*@@} → status ${status}: ${GUARD_ERR}"; return 1; }
    [[ "${GUARD_ERR}" == *"\"error_code\":\"${row%%@@*}\""* ]] || { echo "${row#*@@} → ${GUARD_ERR}"; return 1; }
  done
}

@test "a global-option argument with a space in it hides no blocked command, however the space is quoted" {
  local row
  for row in \
    'GIT-002@@git -C "a b" reset --hard' \
    "GIT-003@@git -C 'a b/c d' clean -fd" \
    'GIT-002@@git --git-dir="a b/.git" reset --hard HEAD' \
    "GIT-002@@git --work-tree='a b' --git-dir=x reset --hard" \
    'GIT-001@@git -c "user.name=a b" -C "c d" push --force origin main' \
    'GIT-004@@git -C "a b" checkout .' \
    'GIT-002@@git -c user.name="a b" reset --hard' \
    'GIT-003@@git -C "$HOME"/"a b" clean -fd' \
    'GIT-002@@git --git-dir="a b"/.git reset --hard' \
    'GIT-002@@git -C a\ b reset --hard' \
    'GIT-002@@git --git-dir=a\ b/.git reset --hard' \
    'GIT-001@@git -c user.name="a \"b\" c" push --force origin main' \
    'GIT-002@@git -C $(git rev-parse --show-toplevel) reset --hard' \
    'GIT-002@@git -C `git rev-parse --show-toplevel` reset --hard' \
    'GIT-001@@git -C $(dirname $(pwd)) push --force' \
    'GIT-002@@git --git-dir=$(dirname $(pwd))/repo reset --hard' \
    'GIT-002@@git -C "$(dirname "$(dirname "$(pwd)")")" reset --hard' \
    'GIT-002@@git -C "$(dirname "/u/My Project/app")" reset --hard' \
    'GIT-001@@git -C "$(dirname "/u/My Project/$(id -un)")" push --force' \
    'GIT-002@@git -C `dirname \`pwd\`` reset --hard' \
    'GIT-002@@git -C ${DIR:-a b} reset --hard' \
    'GIT-002@@git -C ${DIR:-${HOME} b} reset --hard' \
    'GIT-001@@bash -c "git -C \"\$(dirname \$(pwd))\" push --force"' \
    'GIT-002@@git -C "a b" reset --hard "c d" && ls' \
    "GIT-002@@bash -c 'git -C a'\\''b reset --hard' && ls"; do
    run_guard "${row#*@@}"
    [[ "${status}" -eq 2 ]] || { echo "${row#*@@} → status ${status}: ${GUARD_ERR}"; return 1; }
    [[ "${GUARD_ERR}" == *"\"error_code\":\"${row%%@@*}\""* ]] || { echo "${row#*@@} → ${GUARD_ERR}"; return 1; }
  done
}

@test "a blocked command inside a global option's unquoted argument is blocked: one level deep with no spaced argument of its own, two levels deep with one" {
  local cmd
  for cmd in \
    'git -C $(git -C x reset --hard) status' \
    'git -C $(dirname $(git -C "a b" reset --hard)) status' \
    'git -C ${DIR:-x $(git -C "a b" reset --hard)} status' \
    'git -C `dirname \`git -C "a b" reset --hard\`` status'; do
    run_guard "${cmd}"
    [[ "${status}" -eq 2 && "${GUARD_ERR}" == *'"error_code":"GIT-002"'* ]] || {
      echo "${cmd} → status ${status}: ${GUARD_ERR}"
      return 1
    }
  done
}

@test "a blocked command that follows a quoted argument inside a global option's quoted substitution is blocked, with a space in its own argument" {
  local cmd
  for cmd in \
    'git -C "$(cd "y z"; git -C ${D:-a b} reset --hard)" status' \
    'git -C "$(cd "y z"; git -C `dirname \`pwd\`` reset --hard)" status'; do
    run_guard "${cmd}"
    [[ "${status}" -eq 2 && "${GUARD_ERR}" == *'"error_code":"GIT-002"'* ]] || {
      echo "${cmd} → status ${status}: ${GUARD_ERR}"
      return 1
    }
  done
}

# An alias defined in the command runs a subcommand no rule can read, so the definition is refused.
@test "an alias defined in the command is blocked with code GIT-007, and the word alias elsewhere passes" {
  local cmd
  for cmd in \
    "git -c alias.x='reset --hard' x" \
    'git -c "alias.wipe=clean -fd" wipe' \
    'git -C sub -c alias.p="push --force" p origin main' \
    'git --no-pager -c alias.x=status x' \
    'git --config-env=alias.x=WIPE x' \
    'git -c Alias.x=status x' \
    'git -c "ALIAS.x=status" x' \
    'git --namespace n -c alias.x=status x' \
    'git --work-tree ../tree -c alias.x=status x' \
    'git -c user.name="a b" -c alias.x=status x' \
    'git -C $(dirname $(pwd)) -c alias.x=status x' \
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.x GIT_CONFIG_VALUE_0=status git x' \
    'export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="Alias.x" GIT_CONFIG_VALUE_0=status; git x' \
    "GIT_CONFIG_PARAMETERS=\"'user.name=a' 'alias.x=status'\" git x"; do
    run_guard "${cmd}"
    [[ "${status}" -eq 2 && "${GUARD_ERR}" == *'"error_code":"GIT-007"'* ]] || {
      echo "${cmd} → status ${status}: ${GUARD_ERR}"
      return 1
    }
  done
  for cmd in \
    'git config --get-regexp alias' \
    'git config alias.st status' \
    'git commit -m "document -c alias.x for the readme"' \
    'git -C "sub" commit -m "document -c alias.x for the readme"' \
    'git -c user.name=alias.x status' \
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=user.name GIT_CONFIG_VALUE_0=alias.x git status' \
    'git log --grep "alias." -c' \
    'rg -c alias. docs/'; do
    run_guard "${cmd}"
    [[ "${status}" -eq 0 ]] || { echo "${cmd} → status ${status}: ${GUARD_ERR}"; return 1; }
  done
}

@test "+refspec force pushes, combined -f flags and forced clean spellings are blocked" {
  local row
  for row in \
    'GIT-001@@git push origin +main' \
    'GIT-001@@git push origin +HEAD:release' \
    'GIT-001@@git push -uf origin main' \
    'GIT-003@@git clean -xfd' \
    'GIT-003@@git clean -f' \
    'GIT-003@@git clean -d --force'; do
    run_guard "${row#*@@}"
    [[ "${status}" -eq 2 ]] || { echo "${row#*@@} → status ${status}: ${GUARD_ERR}"; return 1; }
    [[ "${GUARD_ERR}" == *"\"error_code\":\"${row%%@@*}\""* ]] || { echo "${row#*@@} → ${GUARD_ERR}"; return 1; }
  done
}

@test "ordinary pushes, dry-run cleans and soft resets still pass" {
  local cmd
  for cmd in 'git push -u origin feature-fix' 'git push --follow-tags origin main' 'git -C sub push origin main' \
    'git clean -n -d' 'git -C sub reset --soft HEAD~1' 'git -c user.name=x commit -m "a+b"' \
    'git -C "a b" status' 'git -C "a b" commit -m "say reset --hard is blocked"' "git --git-dir='a b/.git' log -1" \
    'git -c user.name="a b" commit -m "say reset --hard is blocked"' 'git -C a\ b status' \
    'git -C $(git rev-parse --show-toplevel) status' 'git -C $(dirname $(pwd)) push origin main' \
    'git -C ${DIR:-a b} reset --soft HEAD~1' \
    'git -C $(dirname $(pwd)) commit -m "say reset --hard is blocked"' \
    'git -C "$(dirname "/u/My Project/app")" commit -m "say reset --hard is blocked"' \
    'git -C ${DIR:-a b} commit -m "say reset --hard is blocked"' 'git -C `dirname \`pwd\`` log -1'; do
    run_guard "${cmd}"
    [[ "${status}" -eq 0 ]] || { echo "${cmd} → status ${status}: ${GUARD_ERR}"; return 1; }
  done
}
