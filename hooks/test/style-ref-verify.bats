#!/usr/bin/env bats
# style-ref-verify.sh — [COMPLETION] style_ref cross-check against the session Read history; an
# unreadable transcript is a loud-fail (exit 5). Hermetic: the hook reads only its stdin payload.

HOOK_SH="${BATS_TEST_DIRNAME}/../style-ref-verify.sh"

setup() {
  [[ -f "${HOOK_SH}" ]] || skip "hook not found: ${HOOK_SH}"
  command -v python3 >/dev/null 2>&1 || skip "python3 not on PATH"
  command -v jq >/dev/null 2>&1 || skip "jq not on PATH"
}

# Payload with a style_ref-bearing [COMPLETION] block and transcript_path $1. The path reaches jq and
# the payload the hook on stdin → no argument nears Linux's 128 KiB per-string exec limit.
run_hook() {
  local payload
  payload="$(printf '%s' "${1}" | jq -Rsc --arg m "$(printf '[COMPLETION]\nresult: done\nstyle_ref: hooks/sibling.sh\n[/COMPLETION]')" \
    '{last_assistant_message: $m, transcript_path: .}')"
  run bash "${HOOK_SH}" <<<"${payload}"
}

# ~160 KiB of duplicated tpath-key lines → a multi-write writer, which races a reader that stops at line 1
# at any size; a writer left with a write dies of SIGPIPE, which pipefail turns into an ERR-trap internal error.
@test "an unreadable transcript loud-fails with no internal error when its reported path exceeds the pipe buffer" {
  local padding
  padding="$(seq -f '@@tpath@@padding line %05g of a duplicated tpath key' 1 3000)"
  run_hook "${BATS_TEST_TMPDIR}/absent-transcript.jsonl
${padding}"

  [[ "${status}" -eq 5 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"LOUD-FAIL: transcript precondition unmet (reason=unreadable, tpath=${BATS_TEST_TMPDIR}/absent-transcript.jsonl)"* ]] \
    || { echo "${output}"; return 1; }
  [[ "${output}" != *"internal error"* ]] || { echo "${output}"; return 1; }
}

# Payload with style_ref $1 in its [COMPLETION] block and transcript_path $2.
run_hook_with() {
  local message payload
  message="$(printf '[COMPLETION]\nresult: done\nstyle_ref: %s\n[/COMPLETION]' "${1}")"
  payload="$(jq -cn --arg m "${message}" --arg t "${2}" '{last_assistant_message: $m, transcript_path: $t}')"
  run bash "${HOOK_SH}" <<<"${payload}"
}

# A transcript whose assistant read the files given as arguments, one Read each.
write_read_transcript() {
  local out="${1}" path
  shift
  : >"${out}"
  for path in "$@"; do
    jq -cn --arg p "${path}" \
      '{type: "assistant", message: {role: "assistant", content: [{type: "tool_use", name: "Read", input: {file_path: $p}}]}}' \
      >>"${out}"
  done
}

@test "a relative style_ref whose file was read under its absolute path passes silently" {
  local transcript="${BATS_TEST_TMPDIR}/agent.jsonl"
  write_read_transcript "${transcript}" /work/repo/README.md /work/repo/hooks/sibling.sh
  local ref
  for ref in hooks/sibling.sh ./hooks/sibling.sh sibling.sh /work/repo/hooks/sibling.sh; do
    STYLE_REF_READCACHE_OFF=1 run_hook_with "${ref}" "${transcript}"
    [[ "${status}" -eq 0 && -z "${output}" ]] || { echo "ref [${ref}]: status ${status}: ${output}"; return 1; }
  done
}

# The reference names a file; a Read of another file does not stand in for it, however much of the
# name or the path the two share.
@test "a style_ref is not corroborated by a Read of another file" {
  local transcript="${BATS_TEST_TMPDIR}/agent.jsonl"
  write_read_transcript "${transcript}" /work/repo/lib/y/index.ts /work/repo/src/MyButton.tsx /work/repo/hooks/sibling.sh.bak
  local ref
  for ref in src/x/index.ts Button.tsx hooks/sibling.sh hooks s /; do
    STYLE_REF_READCACHE_OFF=1 run_hook_with "${ref}" "${transcript}"
    [[ "${status}" -eq 0 ]] || { echo "ref [${ref}]: status ${status}: ${output}"; return 1; }
    [[ "${output}" == *"WARN: style_ref=\"${ref}\" not found in session Read history"* ]] \
      || { echo "ref [${ref}] passed as read: ${output}"; return 1; }
  done
}
