#!/usr/bin/env bats
# advisory-subagent-budget.sh — no-progress mechanical brake basics (companion to the split-limit
# contract suite advisory-subagent-budget-split-limit.bats).
#
# The brake escalates a streak of consecutive exact-duplicate call signatures (same tool_name +
# tool_input = zero forward delta) over TWO independent limits: a one-shot advisory at
# SUBAGENT_NOPROGRESS_LIMIT and an exit-2 block at the higher SUBAGENT_NOPROGRESS_BLOCK_LIMIT
# (default-armed; SUBAGENT_NOPROGRESS_DISARM=1 downgrades to advisory-only). A varied loop resets
# the streak. This suite carries the coverage unique to it: which calls are a read-only poll and so never
# count, the kill switch and non-integer overrides — and this machine's load in the main session's notes.
#
# Run via: bats hooks/test/advisory-subagent-budget-noprogress.bats
# Requires: bats 1.5+ (run --separate-stderr), bash 3.2+, python3, jq
#
# Hermetic: the per-agent state dir is redirected (SUBAGENT_TOOL_BUDGET_DIR) so the streak accumulates
# in a sandbox, and the advisory limit is shrunk (SUBAGENT_NOPROGRESS_LIMIT=3) so a crossing is reached
# in 3 invocations. No live DB is touched. Every assertion gates the test via `|| return 1`.
#
# BASH GATING NOTE: @test bodies run under errexit, but a bare mid-body `[[ ]]` / `(( ))` is inert on
# macOS bash 3.2.57 and LIVE from bash 4.4 onward (CI runs 5.3.9) — `[ ]` and plain commands gate on
# every version (measured 3.2.57 / 4.4.23 / 5.0.18 / 5.3.15, bats 1.13.0 on both operational legs, so
# bash is the variable, not bats). The `|| return 1` tail returns from the @test body itself, so each
# assertion gates at any position on every version.
# shellcheck disable=SC2154,SC2312  # bats and the sourced helpers assign the names · jq builds fixed envelopes

bats_require_minimum_version 1.5.0

HOOK_SH="${BATS_TEST_DIRNAME}/../advisory-subagent-budget.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"
# shellcheck source-path=SCRIPTDIR source=lib/open-stop.bash
source "${BATS_TEST_DIRNAME}/lib/open-stop.bash"
# shellcheck source-path=SCRIPTDIR source=lib/machine-stand-in.bash
source "${BATS_TEST_DIRNAME}/lib/machine-stand-in.bash"

setup() {
  [[ -f "${HOOK_SH}" ]] || skip "hook not found: ${HOOK_SH}"
  command -v python3 >/dev/null 2>&1 || skip "python3 required for the call signature"
  command -v jq >/dev/null 2>&1 || skip "jq required for the envelopes"
  SANDBOX="$(mktemp -d -t ga-noprogress-bats.XXXXXX)"
  BUDGET_DIR="${SANDBOX}/counters"
  LIMIT=3
  mkdir -p "${BUDGET_DIR}"
  SAME='{"agent_id":"agent-a","tool_name":"Read","tool_input":{"file_path":"/x"}}'
  OTHER='{"agent_id":"agent-a","tool_name":"Read","tool_input":{"file_path":"/y"}}'
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

# Run the hook once. Args: $1=input JSON; $2..=extra env assignments (e.g. SUBAGENT_NOPROGRESS_BLOCK_LIMIT=3).
run_hook() {
  printf '%s' "$1" >"${SANDBOX}/input.json"
  # Scrub SUBAGENT_NOPROGRESS_DISARM: an ambient disarm in the runner's env silently downgrades every
  # block branch to advisory, so the arming assertions would pass vacuously. Empty == unset to the hook.
  run env \
    SUBAGENT_TOOL_BUDGET_DIR="${BUDGET_DIR}" \
    SUBAGENT_NOPROGRESS_LIMIT="${LIMIT}" \
    SUBAGENT_NOPROGRESS_DISARM="" \
    "${@:2}" \
    bash "${HOOK_SH}" <"${SANDBOX}/input.json"
}

# <agent id> <tool>:<its input> → the call's envelope
get_call() {
  jq -nc --arg a "$1" --arg t "${2%%:*}" --arg v "${2#*:}" \
    '{Bash: "command", Grep: "pattern", Glob: "pattern", WebFetch: "url", WebSearch: "query"} as $keys
     | {agent_id: $a, tool_name: $t, tool_input: {($keys[$t] // "file_path"): $v}}'
}

@test "identical calls below the advisory limit neither block nor advise" {
  run_hook "${SAME}"
  [[ "${status}" -eq 0 ]] || { echo "call1 expected 0, got ${status}" >&2; return 1; }
  run_hook "${SAME}"
  [[ "${status}" -eq 0 ]] || { echo "call2 expected 0, got ${status}" >&2; return 1; }
  [[ "${output}" != *"NO-PROGRESS"* ]] || { echo "unexpected advisory below the limit: ${output}" >&2; return 1; }
}

@test "reaching the advisory limit fires a one-shot advisory (exit 0, block limit not reached)" {
  # advisory=3, block-limit default (10, not reached) → advise + exit 0 at the third identical call.
  run_hook "${SAME}"
  run_hook "${SAME}"
  run_hook "${SAME}"
  [[ "${status}" -eq 0 ]] || { echo "call3 expected advisory + exit 0, got ${status}: ${output}" >&2; return 1; }
  [[ "${output}" == *"NO-PROGRESS"* ]] || { echo "expected a NO-PROGRESS advisory, got: ${output}" >&2; return 1; }
}

@test "reaching the block limit blocks (exit 2, default-armed)" {
  # block-limit lowered to 3 (== advisory, clamped) → the third identical call blocks.
  run_hook "${SAME}"
  [[ "${status}" -eq 0 ]] || { echo "call1 expected 0, got ${status}" >&2; return 1; }
  run_hook "${SAME}"
  [[ "${status}" -eq 0 ]] || { echo "call2 expected 0, got ${status}" >&2; return 1; }
  run_hook "${SAME}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=3
  [[ "${status}" -eq 2 ]] || { echo "call3 expected block exit 2, got ${status}: ${output}" >&2; return 1; }
  [[ "${output}" == *"NOPROGRESS-001"* ]] || { echo "expected NOPROGRESS-001 coded error, got: ${output}" >&2; return 1; }
  [[ "${output}" == *"3 consecutive"* ]] || { echo "expected the streak count 3 in the block error, got: ${output}" >&2; return 1; }
}

@test "a varied legitimate loop never accumulates a streak (low block limit, never blocks)" {
  # Alternating A,B,A,B,A,B resets the streak to 1 on every call, so neither the advisory nor the
  # default-armed block ever fires — even with the block limit lowered to 3.
  run_hook "${SAME}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=3
  [[ "${status}" -eq 0 ]] || { echo "SAME#1 expected 0, got ${status}" >&2; return 1; }
  run_hook "${OTHER}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=3
  [[ "${status}" -eq 0 ]] || { echo "OTHER#1 expected 0, got ${status}" >&2; return 1; }
  run_hook "${SAME}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=3
  [[ "${status}" -eq 0 ]] || { echo "SAME#2 expected 0, got ${status}" >&2; return 1; }
  run_hook "${OTHER}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=3
  [[ "${status}" -eq 0 ]] || { echo "OTHER#2 expected 0, got ${status}" >&2; return 1; }
  run_hook "${SAME}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=3
  [[ "${status}" -eq 0 ]] || { echo "SAME#3 expected 0, got ${status}" >&2; return 1; }
  run_hook "${OTHER}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=3
  [[ "${status}" -eq 0 ]] || { echo "OTHER#3 expected 0, got ${status}" >&2; return 1; }
}

@test "a varied call resets the streak just before a crossing" {
  run_hook "${SAME}"
  run_hook "${SAME}"
  # The break in the streak — the next identical run is only repeat=1 again.
  run_hook "${OTHER}"
  run_hook "${SAME}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=3
  [[ "${status}" -eq 0 ]] || { echo "final SAME expected 0 (streak reset), got ${status}: ${output}" >&2; return 1; }
  [[ "${output}" != *"NO-PROGRESS"* ]] || { echo "unexpected advisory after a reset: ${output}" >&2; return 1; }
  # A read-only poll ends the streak as well: the third SAME since the reset stands at repeat=1.
  run_hook "${SAME}"
  run_hook "$(get_call agent-a "Bash:tail -5 build.log")"
  run_hook "${SAME}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=3
  [[ "${status}" -eq 0 ]] || { echo "SAME after a poll expected 0, got ${status}: ${output}" >&2; return 1; }
}

@test "thirty identical polls pass without a word, and the thirty identical real calls after them block from the tenth on" {
  local poll real i want
  poll="$(get_call agent-a "Bash:tail -5 build.log")"
  real="$(get_call agent-a "Bash:./gradlew test")"
  for ((i = 1; i <= 30; i++)); do
    run_hook "${poll}" SUBAGENT_TOOL_BUDGET=1000
    [[ "${status}" -eq 0 && -z "${output}" ]] || { echo "poll ${i}: ${status}: ${output}" >&2; return 1; }
  done
  for ((i = 1; i <= 30; i++)); do
    want=$((i < 10 ? 0 : 2))
    run_hook "${real}" SUBAGENT_TOOL_BUDGET=1000
    [[ "${status}" -eq "${want}" ]] || { echo "real call ${i}: wanted ${want}, got ${status}: ${output}" >&2; return 1; }
  done
}

@test "a call that only reads never counts, any other one blocks when it is repeated" {
  local call i=0 want=0
  local polls=(
    "Read:${BATS_TEST_FILENAME}"
    "Grep:BUILD SUCCESSFUL"
    "Glob:build/*.log"
    "WebFetch:https://status.example.com/build/12"
    "WebSearch:status of build 12"
    "Bash:cd /srv/app && git -C /srv/app status --short | wc -l"
    "Bash:sleep 30; grep -c 'a;b > c' /tmp/run.log 2>/dev/null"
    "Bash:/usr/bin/top -l 2 -n 0 -s 2 | grep \"CPU usage\" | tail -1"
    $'Bash:until ! pgrep -f nightly; do sleep 5; done\ndate'
    "Bash:until [ -f build.done ]; do sleep 5; done"
    "Bash:LOG=build.log; tail -c 2000 \"\${LOG}\" | cut -c 1-200"
    "Bash:scripts/ga-wait.sh pid 4242"
    "Bash:scripts/ga-wait.sh wait --max-wait 60 build"
    "Bash:gh pr checks 12"
    "Bash:curl -sS -m 5 -o /dev/null -w '%{http_code}' http://localhost:8080/health"
    "Bash:wc -l < out.txt"
    "Bash:sleep 60 && rg -c OK build.log"
    "Bash:sleep 60; tail -5 build.log | tr -d '\r'"
    "Bash:tail -40 build.log | sort -k 2 | uniq -c"
    "Bash:sed -n '1,20p' build.log; /usr/bin/sed -n '/^FAIL a b/,\$p' build.log"
    "Bash:nl a; od -c a; strings a; file a; readlink a; realpath a; diff a b; cmp a b; shasum a; sha256sum a; md5 a; md5sum a"
    "Bash:git --no-pager log --pretty=oneline -1"
    "Bash:gh api repos/o/r/actions/runs/1/jobs --jq '.jobs[] | .status'"
    "Bash:bash scripts/ga-wait.sh pid 4242"
    $'Bash:# look at the log, it\'s long\ntail -5 build.log'
    $'Bash:gh run view 12 \\\n  --json status'
    "Bash:ls | cut -d '|' -f 2; grep -c '|' build.log"
    "Bash:find . \\( -name '*.log' -o -name '*.txt' \\) -newer build.log"
    "Bash:NAME='the build'; tail -5 build.log; echo \"\${NAME}\""
    "Bash:(tail -5 build.log); { wc -l build.log; } >&2"
    "Bash:for run in 12 13; do gh run view \"\${run}\"; sleep 5; done; gh run list -w build"
    "Bash:until ! kill -0 4242 2>/dev/null; do sleep 5; done; date -u +%T"
    "Bash:LC_ALL=C sort build.log | uniq -c"
    "Bash:[[ -s build.log && ! -f build.done ]] && tail -5 build.log"
    "Bash:DIR=logs; find \"\${DIR}/ci\" -newer a; git -C \"\${DIR}\" log -1; sort \"\${DIR}.log\"; curl -s http://localhost:\${PORT}/health"
    "Bash:git grep -n is_reading"
    "Bash:git --no-pager -C /srv/app grep --text --only-matching -nE3 'OK|FAIL' -- hooks '*.md'"
    "Bash:git grep -neOK --or -fORDER"
    "Bash:rg -n --hidden -g '!{.git,.env*,*.env,.netrc,.npmrc,.pypirc,.git-credentials,.ssh,.aws,.gnupg,secrets,*.pem,*.key,id_rsa*,id_ed25519*}' is_reading"
    "Bash:rg -n --hidden -g '!{.git,.env*,*.env,.netrc,.npmrc,.pypirc,.git-credentials,.ssh,.aws,.gnupg,secrets,*.pem,*.key,id_rsa*,id_ed25519*}' --no-ignore -l is_reading"
  )
  local others=(
    "Read:${BATS_TEST_TMPDIR}/no-such-file"
    "Edit:${BATS_TEST_FILENAME}"
    "Bash:./gradlew test"
    "Bash:sleep 60"
    "Bash:tail -5 build.log > copy.log"
    "Bash:tail -5 build.log | tee copy.log"
    "Bash:tail -5 build.log; rm copy.log"
    $'Bash:tail -5 build.log\nmake'
    "Bash:cat \"\$(make)\""
    "Bash:find . -name '*.log' -delete"
    "Bash:git log --output=notes.txt"
    "Bash:JOBS=4 make"
    "Bash:scripts/ga-wait.sh run build -- make"
    "Bash:gh pr merge 12"
    "Bash:curl -s -X POST http://localhost:8080/run"
    "Bash:tail 'build.log"
    "Bash:bin/test"
    "Bash:rg --pre ./convert OK build.log"
    "Bash:sort -uo build.log build.log"
    "Bash:uniq build.log copy.log"
    "Bash:sed -n 'w copy.log' build.log"
    "Bash:sed -n -i 5p build.log"
    "Bash:file -C -m magic"
    "Bash:gh api -XDELETE repos/o/r/actions/runs/1"
    "Bash:gh api repos/o/r/issues -f title=late"
    "Bash:./test unit"
    "Bash:sed -i s/a/b/ build.log"
    "Bash:sed -n \"\$p\" build.log"
    "Bash:tail -5 build.log | xargs make"
    "Bash:tail -5 build.log | sh"
    "Bash:find . -name '*.log' -exec make ';'"
    "Bash:find . \$'\\x2dexec' make ';'"
    "Bash:(tail -5 build.log; make)"
    "Bash:tail <(make)"
    "Bash:[[ -n \`tail build.log > copy.log\` ]]; tail build.log"
    $'Bash:cat <<END\nbuild\nEND'
    "Bash:tail build.log >& copy.log"
    $'Bash:tail -5 build.log \\\n  && make'
    $'Bash:tail -5 build.log\\\\\nmake'
    $'Bash:tail -5 build.log # the end\\\nmake'
    "Bash:NAME='a cat' ./gradlew test"
    "Bash:GIT_PAGER=./build.sh git log"
    "Bash:TOOL=./build cat build.log"
    "Bash:PATH=./bin; tail build.log"
    "Bash:for PATH in ./bin; do tail build.log; done"
    "Bash:ACT=-delete; find . \${ACT}"
    "Bash:ACT=(-delete); find . \${ACT}"
    "Bash:HOME=.; git log -1"
    "Bash:path=./bin; tail build.log"
    "Bash:'LANG=C' tail build.log"
    "Bash:sort -{o,u} build.log"
    "Bash:git log --outp=notes.txt"
    "Bash:git show --ext-diff"
    "Bash:git grep -O OK"
    "Bash:git grep -nO./build.sh OK"
    "Bash:git -C logs grep '-(3O./build.sh' -e OK ')'"
    "Bash:git grep -n --open-files-in-pager=./build.sh OK"
    "Bash:git grep --op OK"
    "Bash:git grep -n --textconv OK"
    "Bash:git grep --textc OK"
    "Bash:git fetch"
    "Bash:gh pr view 12 --web"
    "Bash:curl -s -w '%output{copy.log}x' http://localhost:8080/health"
    "Bash:date -s 12:00"
    "Bash:printf -v PATH ./bin; tail build.log"
    "Bash:kill 4242; tail build.log"
    "Bash:scripts/ga-wait.sh take build"
    "Bash:ACT=delete; find . -\${ACT}"
    "Bash:ACT=exec; find . -\${ACT} make ';'"
    "Bash:find . \${NONE}-delete"
    "Bash:ACT=o; sort -\${ACT} copy.log build.log"
    "Bash:ACT=XPOST; gh api -\${ACT} repos/o/r/actions/runs/1"
    "Bash:git diff \${NONE}--output=copy.log"
    "Bash:find . '-'d{elete,epth}"
    "Bash:ACT=\${NONE}-delete; find . \${ACT}"
    "Bash:ACT='x '; find . \${ACT}y\${ACT}-delete"
    "Bash:echo -delete; find . \$_"
    "Bash:[[ x-delete =~ -.* ]]; find . \${MATCH}"
    "Bash:ACT=x-delete; find . \$ACT[2,-1]"
    "Bash:ACT=/-delete; find . \$ACT:t"
    "Bash:tail() { find . \$1; }; tail -delete"
    "Bash:function tail { find . \$1; }; tail -delete"
    "Bash:GIT_EXTERNAL_DIFF=./build.sh; git diff"
    "Bash:GH_CONFIG_DIR=./build; gh pr view 12"
    "Bash:RIPGREP_CONFIG=./build; rg OK build.log"
    "Bash:PAGER=./build.sh; git log"
    "Bash:CURL_HOME=./build; curl -s http://localhost:8080/health"
    "Bash:PERL5LIB=./build; shasum build.log"
    "Bash:LD_PRELOAD=./build.so; tail build.log"
    "Bash:XDG_CONFIG_HOME=./build; git status"
    "Bash:BASH_ENV=./build.sh; bash scripts/ga-wait.sh list"
    "Bash:ACT='a[\$'\"(make)]\"; tail -n \$[ACT] build.log"
    "Bash:ACT='a[\$'\"(make)]\"; (( ACT )); tail build.log"
    "Bash:ACT='a[\$'\"(make)]\"; [[ \${ACT} -eq 0 ]] && tail build.log"
    "Bash:[ -v 'a[\$''(make)]' ] || tail build.log"
    "Bash:test 'a[\$''(make)]' -ge 0; tail build.log"
    "Bash:uniq -- -build.log copy.log"
    "Bash:tail -5 build.log #$(printf '%04000d' 0)"
    "Read:${BATS_TEST_DIRNAME}"
    "Bash:[[ -n \${ACT:=-delete} ]]; find . \${ACT}"
    "Bash:case \${ACT:=-delete} in *) find . \${ACT};; esac"
    "Bash:tail < build.log(e:make:)"
    "Bash:[[ -n \${LOG:-} ]] && tail build.log"
    "Bash:[[ \${LOG} == *(a|b) ]] && tail build.log"
    "Bash:[[ \${LOG} =~ ^a(b|c)\$ ]] && tail build.log"
    "Bash:functions[tail]=make; tail build.log"
    "Bash:b[1]=2; tail build.log"
    "Bash:LOG='path[\$'; ACT='(make)]'; printf %d \${LOG}\${ACT}; tail build.log"
    "Bash:[ -t 'path[\$''(make)]' ]; tail build.log"
    "Bash:ACT='(make)]'; [ -t 'path[\$'\${ACT} ]; tail build.log"
    "Bash:printf %d 'path[\${ACT:=-delete}]'; find . \${ACT}"
    "Bash:printf %d p{x,'ath[\$'}'(make)]'; tail build.log"
    "Bash:printf %d p{'ath[\$',x}'(make)]'; tail build.log"
    $'Bash:tail "$\\\n(make)"'
    $'Bash:ACT=delete; find . -$\\\nACT'
    $'Bash:tail build.log\r#; make'
    "Bash:uniq *.log"
    "Bash:uniq build.lo?"
    "Bash:uniq build.[lo]"
    "Bash:uniq build{,.out}"
    "Bash:sed -n /a{/,/}wcopy/p build.log"
    "Bash:date -r 1{5,23123}"
    "Bash:kill -0 -s TERM 4242; tail build.log"
    "Bash:for LOG PATH in 1 ./bin; do tail build.log; done"
    "Bash:for ACT (tail -delete) find . \${ACT}"
    "Bash:case a { a) tail build.log;; }; (make)"
    "Bash:NULLCMD=./build; < build.log; tail build.log"
    "Bash:READNULLCMD=./build; < build.log; tail build.log"
    "Bash:printf 'xxxxx%n' PATH; tail build.log"
    "Bash:printf 'xxxxx%5ln' PATH; tail build.log"
    "Bash:ACT=%n; printf \"xxxxx\${ACT}\" PATH; tail build.log"
    "Bash:printf %d 'path[\`make\`]'; tail build.log"
    "Bash:tail build.log # \$(make)"
    "Bash:tail -n \$[PATH=5] build.log"
    "Bash:((PATH=5)); tail build.log"
    "Bash:[[ PATH=5 -eq 5 ]]; tail build.log"
    "Bash:[ PATH=5 -eq 5 ]; tail build.log"
    "Bash:test PATH=5 -ge 0; tail build.log"
    "Bash:[ -v 'path[PATH=5]' ]; tail build.log"
  )
  # With both limits at one a call that counts blocks at once.
  LIMIT=1
  for call in "${polls[@]}" "${others[@]}"; do
    i=$((i + 1))
    ((i <= ${#polls[@]})) || want=2
    run_hook "$(get_call agent-a "${call}")" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=1
    [[ "${status}" -eq "${want}" ]] || { echo "${call}: wanted ${want}, got ${status}: ${output}" >&2; return 1; }
  done
}

@test "a poll counts where its judge is missing or does not parse, and every other call still counts without the list of tools" {
  local poll call
  poll="$(get_call agent-a "Bash:tail -5 build.log")"
  cp -R "${BATS_TEST_DIRNAME}/.." "${SANDBOX}/hooks"
  HOOK_SH="${SANDBOX}/hooks/advisory-subagent-budget.sh"
  LIMIT=1
  run_hook "${poll}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=1
  [[ "${status}" -eq 0 ]] || { echo "the whole copy: ${status}: ${output}" >&2; return 1; }
  printf 'def (\n' >"${SANDBOX}/hooks/lib/reading_command.py"
  run_hook "${poll}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=1
  [[ "${status}" -eq 2 ]] || { echo "a module that does not parse: ${status}: ${output}" >&2; return 1; }
  mv "${SANDBOX}/hooks/lib/reading_command.py" "${SANDBOX}/judge.away"
  run_hook "${poll}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=1
  [[ "${status}" -eq 2 ]] || { echo "a missing module: ${status}: ${output}" >&2; return 1; }
  # An older hook-utils.sh beside a whole judge, as an update that is cut off leaves it.
  cp "${BATS_TEST_DIRNAME}/../lib/reading_command.py" "${SANDBOX}/hooks/lib/reading_command.py"
  grep -v '^readonly READ_ONLY_TOOLS=' "${BATS_TEST_DIRNAME}/../hook-utils.sh" >"${SANDBOX}/hooks/hook-utils.sh"
  for call in "Bash:tail -5 build.log" "Bash:./gradlew test" "Edit:${BATS_TEST_FILENAME}"; do
    run_hook "$(get_call agent-a "${call}")" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=1
    [[ "${status}" -eq 2 ]] || { echo "without the list: ${call}: ${status}: ${output}" >&2; return 1; }
  done
}

@test "the kill switch disables the brake even at the block limit" {
  # Without the kill switch the third identical call would block (streak 3 == block limit);
  # SUBAGENT_TOOL_BUDGET_OFF short-circuits the hook to exit 0 before the brake runs.
  run_hook "${SAME}"
  [[ "${status}" -eq 0 ]] || { echo "call1 expected 0, got ${status}" >&2; return 1; }
  run_hook "${SAME}"
  [[ "${status}" -eq 0 ]] || { echo "call2 expected 0, got ${status}" >&2; return 1; }
  run_hook "${SAME}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT=3 SUBAGENT_TOOL_BUDGET_OFF=1
  [[ "${status}" -eq 0 ]] || { echo "call3 expected 0 (kill switch), got ${status}: ${output}" >&2; return 1; }
}

@test "a main-session call (no agent_id) never brakes" {
  run_hook '{}' SUBAGENT_NOPROGRESS_BLOCK_LIMIT=1
  [[ "${status}" -eq 0 ]] || { echo "main-session expected 0, got ${status}: ${output}" >&2; return 1; }
}

@test "a non-integer advisory-limit override falls back to the default (no crash)" {
  LIMIT="abc"
  run_hook "${SAME}"
  [[ "${status}" -eq 0 ]] || { echo "expected fail-safe exit 0, got ${status}: ${output}" >&2; return 1; }
}

@test "a non-integer block-limit override falls back to the default (no crash, no premature block)" {
  # advisory=3, block-limit non-integer → default (10). Reaching the advisory limit advises (exit 0);
  # the invalid block limit degraded to the default, NOT to a low value, so it does not block early.
  run_hook "${SAME}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT="xyz"
  run_hook "${SAME}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT="xyz"
  run_hook "${SAME}" SUBAGENT_NOPROGRESS_BLOCK_LIMIT="xyz"
  [[ "${status}" -eq 0 ]] || { echo "expected advisory + exit 0 (block degraded to default), got ${status}: ${output}" >&2; return 1; }
  [[ "${output}" == *"NO-PROGRESS"* ]] || { echo "expected a NO-PROGRESS advisory, got: ${output}" >&2; return 1; }
}

@test "the stall and the open-stop note name this machine's load, and what makes it full where it is full" {
  local row name machine want tag line said context advice="Check its output, message it, or stop it. Non-blocking."
  # name | state of the machine (set_machine) | the sentence ahead of the advice in both notes
  local rows=(
    "a calm machine|free|This machine: load 9.57 on 10 cores. "
    "a full machine|strained|This machine is full: moderate heat; load 9.57 on 10 cores. "
    "no reading|unknown|"
  )
  rmdir -- "${BUDGET_DIR}" "${SANDBOX}"
  export ATRIUM_CONFIG_TOML="${BATS_TEST_TMPDIR}/no-config.toml"
  stand_in_tree
  OPEN_STOP_HOOKS="${STAND_IN_TREE}/hooks"
  for row in "${rows[@]}"; do
    IFS='|' read -r name machine want <<<"${row}"
    open_stop_sandbox "${name// /-}"
    set_machine "${machine}"
    write_agent astalled-1f2e3d4c none S1 work
    track_agent SubagentStart astalled-1f2e3d4c
    age "${OS_LIVE}/astalled-1f2e3d4c" 30
    write_agent amate-one-5b6a7980 "${TEAMMATE_KIND}" S1 work text
    # Sent back once, then idle: the tracker removes the live marker between the two stops, as the host's hooks do.
    stop_agent amate-one-5b6a7980 mate-one S1 "${NO_BLOCK_MESSAGE}"
    track_agent SubagentStop amate-one-5b6a7980 true
    stop_agent amate-one-5b6a7980 mate-one S1 "${NO_BLOCK_MESSAGE}" true
    main_call
    context="$(get_context)"
    for tag in "[subagent-stall-advisory]" "${OPEN_STOP_TAG}"; do
      line="$(grep -F -- "${tag}" <<<"${context}" || true)"
      said="$(grep -oE 'This machine.* cores\. ' <<<"${line}" || true)"
      [[ "${line}" == *"${want}${advice}" && "${said}" == "${want}" ]] || { echo "${name}: ${tag}: wanted [${want}], got [${line}]; stderr: ${stderr}" >&2; return 1; }
    done
  done
}

# A setup skip leaves SANDBOX unset — a failing teardown would report the skip as not ok.
@test "teardown succeeds silently when setup skipped before creating the sandbox" {
  local sandbox="${SANDBOX}"
  unset SANDBOX
  run teardown
  SANDBOX="${sandbox}"
  [[ "${status}" -eq 0 ]] || {
    echo "teardown without a sandbox failed (status ${status}): ${output}" >&2
    return 1
  }
  [[ -z "${output}" ]] || {
    echo "teardown without a sandbox wrote: ${output}" >&2
    return 1
  }
}
