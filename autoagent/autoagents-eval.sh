#!/bin/bash
# autoagents-eval.sh — agent-instruction regression eval (5-point scale)
# Modes:
#   (1) default (manual): regression-eval uncommitted .md changes → verdict logged, no commit
#   (2) --unstaged <file>: runner.js flow — eval one uncommitted file; never rollback/commit
#       → emits RESULT: PASS|FAIL on stdout, exit 0/1
#   (3) --post-commit <file>: legacy-compat alias
# Exit codes (autoagents-eval.sh-scoped; daemon-apply.sh owns a different 4/5/6):
#   0 = PASS or nothing to eval · 1 = FAIL (eval verdict, no verdict in the answer's first line,
#   preflight, or claude run)
#   4 = claude binary not found · 5 = git status failed on the default-mode scan
#   6 = shared path guard (scripts/lib/path-guard.sh) or config accessors
#   (scripts/lib/atrium-config.sh) missing — nothing is scanned
#
# why this arg combo (the headless `claude -p` eval invocation further below):
#   --tools "Read,Glob,Grep" → Write-less by design: a read-only eval needs no write tool
#   cwd "$AGENTS_DIR" → an OWNED dir, never /tmp: --setting-sources project,local resolves against cwd
#   a world-writable cwd would let any local user plant .claude settings into the run — vector absent here
#   --permission-mode dontAsk + --allowedTools Read,Glob,Grep → the three read tools are
#   pre-approved (no prompt-stall on a headless cron) and anything else is DENIED, never granted
#   --strict-mcp-config → no MCP surface at all: MCP servers are found by an upward walk from the
#   cwd, and the --tools allowlist bounds built-in tools only
#   residual: the read tools still reach files outside the agents dir; the eval answer is only
#   logged and parsed for RESULT, never written into a tracked file

set -euo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

# ga_guard_path gates the scratch removal below; loaded from the same install tree as the libs below.
PATH_GUARD="${HOME}/.glass-atrium/scripts/lib/path-guard.sh"
if [[ ! -r "${PATH_GUARD}" ]]; then
  printf '%s\n' "[autoagents-eval] FATAL: cannot source the shared path guard: ${PATH_GUARD}" >&2
  exit 6
fi
# shellcheck source=/dev/null
source "${PATH_GUARD}"

# The config accessors name the log folder and the eval model; checked the same way, before the first log line.
CONFIG_LIB="${HOME}/.glass-atrium/scripts/lib/atrium-config.sh"
if [[ ! -r "${CONFIG_LIB}" ]]; then
  printf '%s\n' "[autoagents-eval] FATAL: cannot source the config accessors: ${CONFIG_LIB}" >&2
  exit 6
fi
# shellcheck source=/dev/null
source "${CONFIG_LIB}"

# EXIT-trap teardown of the default-mode git-stderr scratch file (unset until that scan runs).
# shellcheck disable=SC2329  # invoked from the EXIT trap string
delete_git_err_file() {
  # shellcheck disable=SC2310  # pure predicate — nothing inside it for errexit to catch
  if ga_guard_path "${GIT_ERR_FILE:-}"; then rm -f -- "${GIT_ERR_FILE:?}"; fi
}

AGENTS_DIR="$HOME/.claude/agents"

# claude CLI resolution: AUTOAGENTS_EVAL_CLAUDE_BIN (Bats/CI stub override) →
# PATH → Homebrew Apple Silicon → Homebrew Intel. Mirrors daemon-cycle.sh's
# fallback chain — portable across runners that lack /opt/homebrew on PATH.
# Loud-fail with the same exit 4 ("claude binary not found") as siblings.
if [ -n "${AUTOAGENTS_EVAL_CLAUDE_BIN:-}" ]; then
  CLAUDE="$AUTOAGENTS_EVAL_CLAUDE_BIN"
elif command -v claude >/dev/null 2>&1; then
  CLAUDE="$(command -v claude)"
elif [ -x /opt/homebrew/bin/claude ]; then
  CLAUDE="/opt/homebrew/bin/claude"
elif [ -x /usr/local/bin/claude ]; then
  CLAUDE="/usr/local/bin/claude"
else
  echo "[autoagents-eval] FATAL: claude binary not found (AUTOAGENTS_EVAL_CLAUDE_BIN, PATH, /opt/homebrew/bin, /usr/local/bin)" >&2
  exit 4
fi

# Owner-only, beside the apply script's own log: in /tmp any local account could read it or plant a symlink there.
LOG_DIR="$(atrium_daemon_log_dir)"
LOG_FILE="${LOG_DIR}/autoagents-eval.log"
# absolute only: every append after the cd below would resolve a relative path against the agents dir
if [[ "${LOG_DIR}" != /* || -L "${LOG_FILE}" ]] \
  || ! (umask 077 && mkdir -p -- "${LOG_DIR}" && chmod -- 700 "${LOG_DIR}" \
    && : >>"${LOG_FILE}" && chmod -- 600 "${LOG_FILE}"); then
  printf '%s\n' "[autoagents-eval] WARN cannot use the log ${LOG_FILE} (relative path, symlink or not writable) — writing to stderr instead" >&2
  LOG_FILE=""
fi

# Appends one timestamped line to the run log, or to stderr when the log cannot be used.
log() {
  local line
  line="[$(date -u +%Y-%m-%dT%H:%M:%SZ)] ${1}"
  if [[ -n "${LOG_FILE}" ]]; then
    printf '%s\n' "${line}" >>"${LOG_FILE}"
  else
    printf '%s\n' "${line}" >&2
  fi
}

diagnose_failure() {
  local file_list="$1" issues_text="$2"
  local delta_pct=0 delta_class="minimal_delta" recommendation="FIX_AND_RETRY"
  for raw_file in $(echo "$file_list" | tr ',' '\n'); do
    local file
    file=$(echo "$raw_file" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
    [ -z "$file" ] && continue
    local filepath="${AGENTS_DIR}/${file}"
    [ ! -f "$filepath" ] && continue
    local total_lines
    total_lines=$(wc -l < "$filepath" | tr -d ' ')
    [ "$total_lines" -eq 0 ] && total_lines=1
    local numstat
    numstat=$(cd "$AGENTS_DIR" && git diff --numstat -- "$file" 2>/dev/null || true) # GA-ABSORB[handled@empty-numstat-continue-guard-next-line]: no diff is data — the guard skips the file
    [ -z "$numstat" ] && continue
    local added removed
    added=$(echo "$numstat" | awk '{print $1}')
    removed=$(echo "$numstat" | awk '{print $2}')
    [ "$added" = "-" ] && continue
    local changed=$((added + removed))
    delta_pct=$((changed * 100 / total_lines))
    [ "$delta_pct" -gt 20 ] && delta_class="major_rewrite"
    echo "DIAG: ${file} — +${added}/-${removed} (${delta_pct}% delta) → ${delta_class}"
  done
  # in-shell match, no pipe: an early-exit grep fed a multi-line value races its writer under pipefail
  (shopt -s nocasematch && [[ "${issues_text}" == *korean* ]]) && echo "DIAG-FIX: language → Translate to English"
  (shopt -s nocasematch && [[ "${issues_text}" == *frontmatter* || "${issues_text}" == *yaml* ]]) && echo "DIAG-FIX: YAML → Fix structure"
  [ "$delta_class" = "major_rewrite" ] && recommendation="ROLLBACK"
  echo "RECOMMENDATION: ${recommendation}"
}

# Verdict of an eval answer, from its first line alone: PASS, FAIL, or unreadable when that line states neither.
# Exactly one blank after "RESULT:", the form the eval prompt asks for.
get_verdict() (
  shopt -s nocasematch
  first_line="${1%%$'\n'*}"
  if [[ "${first_line}" =~ ^RESULT:\ PASS[[:space:]]*$ ]]; then
    echo "PASS"
  elif [[ "${first_line}" =~ ^RESULT:\ FAIL[[:space:]]*$ ]]; then
    echo "FAIL"
  else
    echo "unreadable"
  fi
)

# First 15 issue lines of an eval answer; sed alone, since a grep without a match would end the run before its report.
get_issues() {
  printf '%s\n' "${1}" | sed -n '/^ISSUES:/,$p' | sed -e 1d -e '/^SUMMARY:/d' -e '/^FILES_CHECKED:/d' -e '/^RESULT:/d' | sed -n '1,15p'
}

POST_COMMIT_MODE=0
POST_COMMIT_FILE=""
# --post-commit <file>: legacy-compat (evals an already-committed file)
# --unstaged <file>:    runner.js flow — evals uncommitted (unstaged) changes
if { [ "${1:-}" = "--post-commit" ] || [ "${1:-}" = "--unstaged" ]; } && [ -n "${2:-}" ]; then
  POST_COMMIT_MODE=1
  POST_COMMIT_FILE="$2"
fi

cd "$AGENTS_DIR"

if [ "$POST_COMMIT_MODE" -eq 1 ]; then
  FILE_LIST="$POST_COMMIT_FILE"
  FILE_COUNT=1
  # Branch on tracked status first (untracked new files are valid targets too)
  if ! git ls-files --error-unmatch -- "$POST_COMMIT_FILE" >/dev/null 2>&1; then
    log "untracked new file confirmed — ${POST_COMMIT_FILE}"
  elif git diff --quiet -- "$POST_COMMIT_FILE" 2>/dev/null; then # GA-ABSORB[handled@post-commit-if-elif-else-chain]: exit status IS the branch selector; every branch logs
    log "warn: no unstaged diff on ${POST_COMMIT_FILE} (committed or unchanged)"
  else
    log "unstaged diff confirmed — ${POST_COMMIT_FILE}"
  fi
  log "single-file eval mode — ${FILE_LIST}"
else
  # unstaged + untracked .md files (archive/ excluded)
  # D(staged or worktree deletion) excluded: eval LLM cannot read deleted files -> false-positive FAIL
  # git is split OUT of the filter pipeline: under pipefail a substitution reports the RIGHTMOST
  # status, so a trailing grep no-match (1) and a git failure (128) both collapsed into the same
  # empty string and the same affirmative-false "no changes" success below.
  GIT_ERR_FILE="$(mktemp)"
  trap 'delete_git_err_file' EXIT
  GIT_RC=0
  GIT_OUT="$(git status --porcelain -- '*.md' 2>"${GIT_ERR_FILE}")" || GIT_RC=$?
  GIT_ERR_TEXT="$(cat "${GIT_ERR_FILE}")"
  if [[ "${GIT_RC}" -ne 0 ]]; then # GA-CONVERTED: git-status failure loud-fails (captured git stderr + named exit 5) instead of collapsing into the empty no-changes path
    printf '%s\n' "[autoagents-eval] FATAL: git status failed (exit ${GIT_RC}) in ${AGENTS_DIR}" >&2
    if [[ -n "${GIT_ERR_TEXT}" ]]; then
      printf '%s\n' "${GIT_ERR_TEXT}" >&2
    fi
    log "FATAL: git status failed (exit ${GIT_RC}) — ${GIT_ERR_TEXT}"
    exit 5
  fi
  CHANGED=$(printf '%s\n' "${GIT_OUT}" | grep -E '^\s*[MAR\?]' | grep -v '^.D' | grep -v 'archive/' || true) # GA-ABSORB[benign]: grep exit 1 = no match — zero rows is data

  if [ -z "$CHANGED" ]; then
    log "no changes — exit"
    exit 0
  fi

  FILE_LIST=$(echo "$CHANGED" | awk '{print $NF}' | tr '\n' ', ' | sed 's/,$//')
  FILE_COUNT=$(echo "$CHANGED" | wc -l | tr -d ' ')
fi

log "changes detected: ${FILE_COUNT} — ${FILE_LIST}"

# ── 1.5 LLM preflight ──────────────────────────────
# shellcheck source=/dev/null
source "$HOME/.glass-atrium/scripts/llm-preflight.sh"
PREFLIGHT_REASON=$(llm_preflight 10.00) || {
  log "LLM preflight failed: $PREFLIGHT_REASON"
  echo "RESULT: FAIL"
  echo "REASON: LLM preflight failed — $PREFLIGHT_REASON"
  exit 1
}
log "LLM preflight passed"

# Background-worker model id from the daemon-config.json SoT, via atrium_resolve_worker_model
# (lib/atrium-config.sh) — the same resolver every other daemon path uses.
# DAEMON_CONFIG override hook → canonical default when empty.
WORKER_MODEL="$(atrium_resolve_worker_model "${DAEMON_CONFIG:-}")"
log "eval model resolved: ${WORKER_MODEL}"

# ── 2. run regression eval via claude -p ────────────────────────

EVAL_PROMPT="You are reviewing agent instruction files in ~/.claude/agents/.

You must read GLASS_ATRIUM_GLOBAL_RULES.md first, then read every changed file in ${FILE_LIST}.
Do not guess. If a file cannot be read, treat that as FAIL.

Evaluate each file on these 5 checks:
1. Consistency with GLASS_ATRIUM_GLOBAL_RULES.md
2. No role boundary violations between agents
3. Frontmatter is valid YAML and carries both name and description
4. A skills key, where the file carries one, is a well-formed list
5. Instruction content is written in English, outside the carve-outs named below

A changed file is an agent instruction file only when it opens with a YAML frontmatter
block carrying a name key. Checks 3 and 4 apply to those files alone — a shared rule doc,
a reference or a template under the same directory is still checked on 1, 2 and 5.

Body section headings are a ceiling, not a floor. Do not require any heading to
be present, and do not fail a file for a heading another agent file happens to carry.

FAIL conditions:
- Any one of the 5 checks fails for any file
- GLASS_ATRIUM_GLOBAL_RULES.md or any target file is not readable
- Frontmatter is unparseable, or name or description is absent
- A skills key is present but is not a well-formed list
- Korean text appears outside the carve-outs of the Output Language rule you read in
  GLASS_ATRIUM_GLOBAL_RULES.md. Read that list there and apply it as written — it is
  wider than \"file paths and proper nouns\", and it exempts text the file REPRODUCES
  rather than authors. Never flag against a paraphrase of it.

When checking role boundary violations:
- Mark FAIL only for explicit responsibility overlap, explicit instruction conflict, or explicit scope leakage
- Do not fail based on weak implication alone

Output format rules:
- Start with exactly one line: RESULT: PASS or RESULT: FAIL
- Second line: FILES_CHECKED: comma-separated list
- Third line onward: ISSUES:
- Final line: SUMMARY:
- If PASS, write \"None\" after ISSUES:
- All descriptions, issues, and summary must be written in English
- Do not include any preamble before RESULT"

# Telemetry + debug output suppressed; stdout only captured.
# Bare-harness pattern: minimal Read/Glob/Grep tool whitelist (read-only eval — no Write/Edit/Bash needed).
# --setting-sources project,local: load agents-dir project rules so eval has GLASS_ATRIUM_GLOBAL_RULES.md context.
EVAL_RESULT=$(OTEL_METRICS_EXPORTER=none OTEL_LOGS_EXPORTER=none CLAUDE_CODE_ENABLE_TELEMETRY=0 \
  "$CLAUDE" -p \
  --model "$WORKER_MODEL" \
  --setting-sources project,local \
  --tools "Read,Glob,Grep" \
  --strict-mcp-config \
  --permission-mode dontAsk \
  --allowedTools "Read,Glob,Grep" \
  --max-budget-usd 2.00 \
  --output-format text \
  "$EVAL_PROMPT" 2>/dev/null | sed '/^{$/,/^}$/d' || echo "EVAL_ERROR") # GA-ABSORB[handled@EVAL_ERROR-sentinel-branch]: a failed run yields the sentinel that the branch below turns into RESULT: FAIL

log "eval result: $(echo "$EVAL_RESULT" | sed -n '1,5p')"
VERDICT="$(get_verdict "${EVAL_RESULT}")"

# ── 3. post-commit mode: emit eval result on stdout then exit ─
if [ "$POST_COMMIT_MODE" -eq 1 ]; then
  if [[ "${EVAL_RESULT}" == *EVAL_ERROR* ]]; then
    echo "RESULT: FAIL"
    echo "REASON: claude -p execution failed"
    log "post-commit FAIL (claude execution failed)"
    exit 1
  fi
  if [[ "${VERDICT}" == "PASS" ]]; then
    echo "RESULT: PASS"
    SUMMARY=$(echo "$EVAL_RESULT" | sed -n 's/^SUMMARY:[[:space:]]*//p' | sed -n '1p')
    [ -n "$SUMMARY" ] && echo "SUMMARY: $SUMMARY"
    log "post-commit PASS"
    exit 0
  else
    ISSUES="$(get_issues "${EVAL_RESULT}")"
    DIAGNOSIS=$(diagnose_failure "$FILE_LIST" "$ISSUES")
    echo "RESULT: FAIL"
    if [[ "${VERDICT}" == "unreadable" ]]; then
      echo "REASON: the first line of the answer is neither RESULT: PASS nor RESULT: FAIL"
    fi
    # sed -n '1,Np', not head: it reads to EOF, so the writer never takes SIGPIPE and errexit never aborts the report
    echo "$EVAL_RESULT" | sed -n '/^ISSUES:/,$p' | sed -n '1,20p'
    if [ -n "$DIAGNOSIS" ]; then
      echo ""
      echo "DIAGNOSIS:"
      echo "$DIAGNOSIS"
    fi
    log "post-commit FAIL (first line: ${VERDICT}) — $(echo "$DIAGNOSIS" | grep RECOMMENDATION || true)" # GA-ABSORB[benign]: a missing RECOMMENDATION line degrades the message only — exit 1 fires regardless
    exit 1
  fi
fi

# ── 4. default mode: verdict + commit/report ──────────────────

if [[ "${EVAL_RESULT}" == *EVAL_ERROR* ]]; then
  log "claude -p execution failed"
  exit 1
fi

if [[ "${VERDICT}" == "PASS" ]]; then
  # pass → no commit (user manual-commit policy)
  log "PASS — awaiting commit (manual policy)"
  exit 0

else
  # fail → diagnose + log, await approval
  ISSUES="$(get_issues "${EVAL_RESULT}")"
  DIAGNOSIS=$(diagnose_failure "$FILE_LIST" "$ISSUES")
  log "FAIL — awaiting approval (first line: ${VERDICT}) — $(echo "$DIAGNOSIS" | grep RECOMMENDATION || true)" # GA-ABSORB[benign]: a missing RECOMMENDATION line degrades the message only — exit 1 fires regardless
  exit 1
fi
