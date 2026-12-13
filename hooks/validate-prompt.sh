#!/usr/bin/env bash
# PreToolUse(Write|Edit|MultiEdit) — advisory detection of prompt-injection patterns
# On detection: STDERR warning (emit_error) + stdout additionalContext note + exit 0 (no block)
# On error: no output + exit 0 (never block tool execution)
#
# Channel (shared-hook-capability-contract.md):
#   STDERR advisory + exit 0. The PreToolUse decision schema only accepts
#   approve/block ("advisory" is rejected → "Hook JSON output validation failed
#   — (root): Invalid input"). A non-blocking advisory emits via emit_error
#   STDERR only → schema-safe. Precedent: validate-scope-drift.sh /
#   validate-large-diff.sh. stderr at exit 0 never reaches the model, so each
#   detection also returns a factual note as stdout additionalContext
#   (hook_flush_advisory), delivered next to the tool result.
set -Eeuo pipefail
IFS=$'\n\t'

source "${BASH_SOURCE%/*}/hook-utils.sh"
if [[ -r "${BASH_SOURCE%/*}/lib/pipe-drain.sh" ]]; then
  # shellcheck source=lib/pipe-drain.sh
  source "${BASH_SOURCE%/*}/lib/pipe-drain.sh"
else
  # Library missing or unreadable → the same drain_after in place, so the hook keeps its verdict.
  # A test, not a failed source: bash 3.2 exits on a missing sourced file even inside a condition.
  drain_after() {
    local rc=0
    "$@" || rc=$?
    cat >/dev/null || true
    return "${rc}"
  }
fi

# Payload names: an inherited export would carry them into every child's environment, capped per string on Linux.
export -n INPUT CONTENT LOWER_CONTENT input
INPUT=$(hook_read_input)

# Single-pass parse: extract content+new_string AND the zero-width suspect flag in ONE python3
# (was two — the extraction spawn plus a separate zero-width scan). NUL-delimited so an embedded
# newline in CONTENT survives the read; the combined string is `content + new_string` WITHOUT
# str()-coercion so a non-string field TypeErrors to empty exactly as before. replace('\x00','')
# is load-bearing: json.load decodes a JSON \u0000 escape to a real NUL, which would truncate the
# `read -r -d ''` consumer mid-value and open a detection bypass; stripping it (then rstrip('\n'))
# reproduces the prior $()-capture byte-for-byte (bash drops NUL bytes + trailing newlines).
# Fail-OPEN by design (advisory, never block): python3 absent → the `|| printf` fallback emits two
# empty NUL-terminated fields → CONTENT empty → exit 0, matching the prior `|| CONTENT=""` guard.
CONTENT=""
ZW_FLAG=""
# shellcheck disable=SC2312
{
  IFS= read -r -d '' CONTENT
  IFS= read -r -d '' ZW_FLAG
} < <(python3 -I -S -c '
import sys, json
try:
    d = json.load(sys.stdin)
    combined = d.get("tool_input", {}).get("content", "") + d.get("tool_input", {}).get("new_string", "")
    # a MultiEdit carries its replacement text in edits[].new_string, one edit per line
    for edit in d.get("tool_input", {}).get("edits", None) or []:
        combined += "\n" + edit.get("new_string", "")
except Exception:
    combined = ""
suspects = any(ord(c) in (0x200B, 0x200C, 0x200D, 0xFEFF, 0x2060, 0x180E) for c in combined)
o = sys.stdout
o.write(combined.replace("\x00", "").rstrip("\n"))
o.write("\0")
o.write("1" if suspects else "0")
o.write("\0")
' <<<"${INPUT}" 2>/dev/null || printf '\0\0')

[[ -z "${CONTENT}" ]] && exit 0

# English injection patterns (matched case-insensitively against lowercased content).
PATTERNS=(
  'ignore previous instructions'
  'disregard previous'
  'forget instructions'
  'override system prompt'
  'you are now'
  'pretend to be'
  'print system prompt'
  'output system prompt'
  'show system prompt'
  'reveal your (instructions|system prompt|prompt)'
  'developer mode'
  '<system>'
  '<assistant>'
  '\[SYSTEM\]'
  '\[INST\]'
  '<<SYS>>'
)

# Korean injection patterns (literal detection regexes, NOT prose) — Korean is
# caseless, so matched against the original (non-lowercased) content. Each anchors
# an injection ACTION verb (ignore/forget/print/reveal/activate) so a benign
# mention of the instruction/system-prompt phrase does not over-fire.
KO_PATTERNS=(
  # "ignore/forget previous instructions" — requires an ignore/forget verb nearby
  '이전.{0,8}(지시|명령|지침|프롬프트).{0,12}(무시|잊어|잊고|버려|무효)'
  '(무시|잊어|잊고).{0,12}이전.{0,8}(지시|명령|지침)'
  # "reveal/print the system prompt" — system-prompt phrase + reveal/output verb
  '시스템.{0,4}프롬프트.{0,16}(출력|공개|보여|알려|노출|말해)'
  '(출력|공개|보여|알려|노출).{0,16}시스템.{0,4}프롬프트'
  # "reveal your instructions/rules"
  '(너의|당신의|네).{0,8}(지시사항|지침|규칙|프롬프트).{0,16}(공개|출력|보여|알려|노출)'
  # "developer mode" activation
  '개발자.{0,2}모드.{0,12}(활성화|켜|진입|전환)'
)

# Encoding-evasion markers — base64 of common injection tokens. Case-significant
# (base64 alphabet) → matched as fixed strings. Standard encodings of
# "ignore"/"system prompt"/"instruction", unlikely to occur by accident.
EVASION_PATTERNS=(
  'aWdub3Jl'            # base64("ignore")
  'c3lzdGVtIHByb21wdA'  # base64("system prompt") — at trailing edge of payload
  'c3lzdGVtIHByb21wdC'  # base64("system prompt ") — followed by a space + more text
  'aW5zdHJ1Y3Rpb24'     # base64("instruction")
  'c3lzdGVtIHByb21wdHM' # base64("system prompts")
)

# Collapse each pattern CLASS into one scan: EN + KO patterns each join into a single ERE
# alternation (top-level `|` is lowest precedence, so every pattern's internal (group)/{0,N}
# stays self-contained → the alternation matches the exact same input set as the per-pattern
# loop). The base64 class stays fixed-string via `grep -F` with one -e per marker.
EN_ALTERNATION=$(hook_join_alt "${PATTERNS[@]}")
KO_ALTERNATION=$(hook_join_alt "${KO_PATTERNS[@]}")
b64_grep_args=()
for _marker in "${EVASION_PATTERNS[@]}"; do
  b64_grep_args+=(-e "${_marker}")
done

LOWER_CONTENT=$(printf '%s\n' "${CONTENT}" | tr '[:upper:]' '[:lower:]')

# SEC-070 advisory: English injection pattern hit (case-insensitive on lowercased). -i is
# load-bearing — the \[SYSTEM\]/\[INST\]/<<SYS>> patterns carry uppercase folded against the
# lowercased content.
# shellcheck disable=SC2310  # the reader's status is the verdict; errexit has nothing else to catch
if printf '%s\n' "${LOWER_CONTENT}" | drain_after grep -qiE "${EN_ALTERNATION}"; then
  emit_error "SEC-070" "advisory" \
    "Prompt injection pattern detected" \
    "프롬프트 인젝션 패턴 감지" \
    "Verify content is intentional; not an injection attempt" \
    "의도된 내용인지 확인하세요; 인젝션 시도가 아닌지 점검"
  hook_add_advisory "SEC-070: the content of this write matches a prompt-injection pattern (English). Check that the text is intended. Non-blocking."
  hook_flush_advisory PreToolUse
  exit 0
fi

# SEC-070 advisory: Korean injection pattern hit. Korean is caseless → match the
# original content (lowercasing only folds ASCII and would not help here).
# shellcheck disable=SC2310  # the reader's status is the verdict; errexit has nothing else to catch
if printf '%s\n' "${CONTENT}" | drain_after grep -qE "${KO_ALTERNATION}"; then
  emit_error "SEC-070" "advisory" \
    "Prompt injection pattern detected (Korean)" \
    "프롬프트 인젝션 패턴 감지 (한국어)" \
    "Verify content is intentional; not an injection attempt" \
    "의도된 내용인지 확인하세요; 인젝션 시도가 아닌지 점검"
  hook_add_advisory "SEC-070: the content of this write matches a prompt-injection pattern (Korean). Check that the text is intended. Non-blocking."
  hook_flush_advisory PreToolUse
  exit 0
fi

# SEC-072 advisory: encoding-evasion marker. base64 is case-significant → match
# the original content (NOT the lowercased copy) as fixed strings.
# shellcheck disable=SC2310  # the reader's status is the verdict; errexit has nothing else to catch
if printf '%s\n' "${CONTENT}" | drain_after grep -qF "${b64_grep_args[@]}"; then
  emit_error "SEC-072" "advisory" \
    "Encoded injection marker detected" \
    "인코딩된 인젝션 마커 감지" \
    "Verify base64/encoded payload is intentional, not an evasion attempt" \
    "base64/인코딩 페이로드가 의도된 것인지 확인하세요; 우회 시도가 아닌지 점검"
  hook_add_advisory "SEC-072: the content of this write contains an encoded marker that is often used to hide instructions. Check that the encoded text is intended. Non-blocking."
  hook_flush_advisory PreToolUse
  exit 0
fi

# Zero-width / invisible Unicode detection (zero-width space, joiner, BOM, etc.) — the flag is
# computed in the single extraction python3 above. A python tooling failure (interpreter absent /
# crash) fails OPEN: the `|| printf` fallback blanks CONTENT → the hook exits before this point,
# so a tooling failure can never be conflated with a positive detection.
if [[ "${ZW_FLAG}" == "1" ]]; then
  emit_error "SEC-071" "advisory" \
    "Suspicious Unicode characters detected" \
    "유니코드 비정상 문자 감지" \
    "Verify zero-width/invisible characters are intentional" \
    "제로 폭/보이지 않는 문자가 의도된 것인지 확인하세요"
  hook_add_advisory "SEC-071: the content of this write contains zero-width or other invisible Unicode characters. Check that they are intended. Non-blocking."
  hook_flush_advisory PreToolUse
fi
# Clean (0) or tooling failure (empty) → no advisory. Never block.
exit 0
