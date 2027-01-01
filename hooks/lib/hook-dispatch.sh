# shellcheck shell=bash
# hook-dispatch.sh — one Claude Code hook process per event instead of one per registered hook.
# Sourced by hooks/dispatch-pretooluse.sh and hooks/dispatch-posttooluse.sh; not executable on its own.
# Opt-in: wire_hooks registers the dispatchers in place of the per-hook PreToolUse/PostToolUse rows
# only when config.toml sets [hooks] dispatch = true (lib/ga-config-hooks.sh → sync_hook_dispatchers).
#
# What it does, per call:
#   1. reads the payload from stdin once, into a private temp dir;
#   2. parses it once and writes the field snapshot (hook_dispatch_write_snapshot): what the extractors
#      in hook-utils.sh print for each field, so the hooks started below read their fields from it
#      with shell builtins and start no interpreter of their own for that;
#   3. takes tool_name from that parse and picks the event's rows from EXPECTED_HOOK_BINDINGS
#      (lib/ga-env.sh) whose matcher matches it, with the host's matcher rules (hook_dispatch_matches);
#   4. starts every picked hook as its own child, in parallel as the host does, each reading the same
#      payload file on stdin, with its own stdout/stderr files and exit status;
#   5. folds the results into ONE hook result the host reads exactly as it would have read the set.
#
# Why children and not functions: a hook run in-process (sourced in a subshell) sees the dispatcher's
# $0 (hook_emit_error names the hook from it, and that name is in the exit-2 text the model reads),
# its $$ (enforce-commit-guard keys files on it), BASH_SUBSHELL > 0 (enforce-delegation's fail-closed
# ERR trap tests for 0) and the dispatcher's shell options. None of the bound hooks is free of all four,
# so every hook runs as the same executable the host would have started. The saving is the host's
# per-hook launch and, through the snapshot, the per-hook parse of the payload; a hook's own logic,
# its own embedded interpreter runs included, is untouched.
#
# Folding (code.claude.com/docs/en/hooks → Exit code output, Decision control):
#   * no hook printed anything and none exited non-zero → silent exit 0 (stderr kept for the debug log);
#   * exactly one hook printed or exited non-zero → its stdout, exit status and stderr pass through
#     byte for byte (the stderr of hooks that exited 0 is added only when that hook also exited 0, so a
#     block reason never carries another hook's debug lines);
#   * every such hook exited 2 with empty stdout → exit 2 with their stderr joined in binding order;
#   * anything else → one JSON object, exit 0: PreToolUse decisions by host precedence
#     deny > defer > ask > allow (an exit 2 counts as deny with its stderr as the reason), PostToolUse
#     blocks as decision "block"; additionalContext, systemMessage, reasons and stopReason joined with a
#     newline in binding order; continue=false when any hook said so; a hook that failed (any other exit
#     status with no JSON, or unparseable JSON) is reported as "<hook> hook failed: <stderr>" in
#     systemMessage, the notice the host would have shown, and changes no decision; a rewrite
#     (updatedInput, updatedToolOutput) is taken from the first hook that returns one — no bound hook
#     returns one today, and the host documents no rule for two.
# One exception to "as the host would have read the set": a PreToolUse gate named in
# HOOK_FAIL_CLOSED_GATES (lib/ga-env.sh) that ends without a verdict — any end but exit 0 or exit 2 —
# blocks the call (exit 2, with a "[hook-dispatch]" line naming the gate and how it ended). The host
# lets such a call through; for these gates the dispatcher does not.
# A result file that is gone when the hooks are done (the work dir removed under the dispatcher) is not
# read as a silent hook: the call ends like one whose hooks could not be picked, PreToolUse blocked and
# PostToolUse a failed hook, with a "[hook-dispatch]" line that names the hook.
# Known difference: the host caps each additionalContext string at 10,000 characters per hook; joined
# notes are measured as one string, so notes that each fit could together spill to a file preview.
#
# Time limit: the host ends a command hook at its binding's timeout, 600 seconds when the binding sets
# none, and the other hooks' results still count. The dispatcher is one hook to the host, so it ends a
# child itself a little earlier (HOOK_DISPATCH_HOOK_TIMEOUT_S) and reports it as "<hook> hook failed:
# timed out"; the results of the hooks that finished are folded as usual. A child that answers the
# stop with exit 2 keeps its block.
#
# Bash 3.2 compatible (no associative arrays, no wait -n, no mapfile).

# Seconds a child may run: under the host's 600-second command-hook default (the dispatchers are bound
# with no timeout of their own), with room left to fold and print. GA_HOOK_DISPATCH_HOOK_TIMEOUT_S
# overrides it (tests; an install that binds the dispatcher with its own timeout).
HOOK_DISPATCH_HOOK_TIMEOUT_S=585

# Largest payload, in characters, a snapshot is written for. Each extractor call reads the stored
# payload back and compares it with its argument; past this size that costs more than the parse it
# replaces (measured: about 28 ms per megabyte against a 22 ms interpreter start), so the hooks of a
# larger call parse for themselves.
HOOK_DISPATCH_SNAPSHOT_MAX_CHARS=262144

# The one parse. stdin = the payload text and a newline, exactly what an extractor pipes to its own
# interpreter; argv[1] = the directory to create; argv[2] = "stdlib" to parse with the json package.
# Every value is produced by the expression the extractors use (str(value), encoded for a stdout with
# errors="backslashreplace"), so what a hook reads back is what its own parse would have printed. No
# directory is completed for a payload the extractors treat as unreadable (malformed JSON, a root
# that is not an object), for a stdout that is not UTF-8, or for nesting deeper than 64 levels — far
# below any recursion limit, so a value is never stored that one process could print and another not.
# The default loader calls the C scanner the json package itself is built on, with the package's own
# settings, and applies the three checks json.loads adds around it (no byte-order mark, JSON
# whitespace skipped before the value, nothing but JSON whitespace after it): the same objects, without
# the import of the package's regular-expression front end, which is half the start time. Without
# that scanner the package is imported instead; hooks/test/hook-field-snapshot.bats runs both.
# shellcheck disable=SC2016  # Python source, not shell expansion
HOOK_DISPATCH_SNAPSHOT_PY='
import sys
import posix

snap, loader = sys.argv[1], sys.argv[2]
out = sys.stdout
enc = out.encoding or "utf-8"
errs = out.errors or "strict"
if enc.lower().replace("_", "-") not in ("utf-8", "utf8"):
    sys.exit(3)

scan = None
if loader != "stdlib":
    try:
        from _json import make_scanner

        class Settings:
            strict = True
            object_hook = None
            object_pairs_hook = None
            parse_float = float
            parse_int = int
            parse_constant = {"-Infinity": float("-inf"), "Infinity": float("inf"), "NaN": float("nan")}.__getitem__

        scan = make_scanner(Settings)
    except Exception:
        scan = None

text = sys.stdin.read()
if scan is None:
    import json

    d = json.loads(text)
else:
    if text.startswith("\ufeff"):
        sys.exit(3)
    pos, size = 0, len(text)
    while pos < size and text[pos] in " \t\n\r":
        pos += 1
    d, pos = scan(text, pos)
    while pos < size and text[pos] in " \t\n\r":
        pos += 1
    if pos != size:
        sys.exit(3)
if not isinstance(d, dict):
    sys.exit(3)

todo = [(d, 1)]
while todo:
    node, depth = todo.pop()
    if depth > 64:
        sys.exit(3)
    for kid in node.values() if isinstance(node, dict) else node:
        if isinstance(kid, (dict, list)):
            todo.append((kid, depth + 1))

SAFE = frozenset("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_")

def put(scope, key, value):
    if not 0 < len(key) <= 64 or not SAFE.issuperset(key):
        return False
    try:
        s = str(value)
        t = s.rstrip("\n")
        cut = len(s) - len(t)
        if "\x00" in s or cut > 64:
            raise ValueError(key)
        body = t.encode(enc, "backslashreplace")
        try:
            flag = 1 if t.encode(enc, errs) == body else 2
        except Exception:
            flag = 2
    except Exception:
        flag, cut, body = 0, 0, b""
    name = "".join("-" + c if "A" <= c <= "Z" else c for c in key)
    with open("%s/%s.%s" % (snap, scope, name), "wb") as fh:
        fh.write(b"%d %d\n" % (flag, cut) + body)
    return True

posix.mkdir(snap, 0o700)
top = [k for k, v in d.items() if put("f", k, v)]
ti = d.get("tool_input")
sub = [k for k, v in ti.items() if put("t", k, v)] if isinstance(ti, dict) else []
with open(snap + "/meta", "w", encoding="ascii") as fh:
    fh.write("1 %s %d\n %s \n %s \n" % (
        "d" if isinstance(ti, dict) else "n",
        1 if isinstance(d.get("tool_name", ""), str) else 0,
        " ".join(top), " ".join(sub)))
'

# Writes the field snapshot (layout: hooks/hook-utils.sh → "Field snapshot") for payload text $2 into
# the new directory $1; $3 = "stdlib" picks the json-package loader. The text is what a hook holds
# after `$(cat)`: the bytes of stdin without NULs and trailing newlines. Returns 0 only when the
# snapshot is complete and reads back as this payload in this shell, with the _HOOK_SNAP_* values of
# that read left set for the caller. After any other outcome the caller must not name the directory.
hook_dispatch_write_snapshot() {
  local dir="$1" text="$2" loader="${3:-}"
  [[ -n "${text}" && "${#text}" -le "${HOOK_DISPATCH_SNAPSHOT_MAX_CHARS}" ]] || return 1
  declare -F _hook_snapshot_open >/dev/null 2>&1 || return 1
  command -v python3 >/dev/null 2>&1 || return 1
  printf '%s\n' "${text}" | python3 -I -S -c "${HOOK_DISPATCH_SNAPSHOT_PY}" "${dir}" "${loader}" >/dev/null 2>&1 || return 1
  _hook_snapshot_env
  {
    printf '%s' "${text}" >"${dir}/payload" \
      && printf '%s' "${_HOOK_SNAP_ENV}" >"${dir}/env" \
      && : >"${dir}/ready"
  } 2>/dev/null || return 1
  # read it back the way a hook will; on success the _HOOK_SNAP_* values stay set for the caller
  GA_HOOK_FIELD_SNAPSHOT="${dir}" _hook_snapshot_open "${text}"
}

# Host matcher rules: "" or "*" match all; a matcher made only of letters, digits, _, -, space, comma
# and | is an exact name or a list of exact names split on | or , (surrounding spaces trimmed);
# anything else is an unanchored regular expression. Bash ERE stands in for the host's JavaScript
# RegExp; the bound matchers use only the shared subset (test/hook-dispatch.bats pins that).
# Args: $1=matcher $2=tool name. Returns 0 on a match.
hook_dispatch_matches() {
  local matcher="$1" tool="$2" part rest
  if [[ -z "${matcher}" || "${matcher}" == "*" ]]; then
    return 0
  fi
  if [[ "${matcher}" =~ ^[A-Za-z0-9_\ ,\|-]+$ ]]; then
    rest="${matcher}"
    while [[ -n "${rest}" ]]; do
      part="${rest%%[|,]*}"
      if [[ "${part}" == "${rest}" ]]; then
        rest=""
      else
        rest="${rest#*[|,]}"
      fi
      # trim surrounding spaces
      part="${part#"${part%%[! ]*}"}"
      part="${part%"${part##*[! ]}"}"
      if [[ -n "${part}" && "${part}" == "${tool}" ]]; then
        return 0
      fi
    done
    return 1
  fi
  [[ "${tool}" =~ ${matcher} ]]
}

# Prints the basenames bound to event $1 whose matcher matches tool $2, one per line, in binding order,
# each once. $3 = the file that holds EXPECTED_HOOK_BINDINGS; a row's fields are split on a literal TAB.
# Returns 1 when the file is unreadable or holds no rows at all.
hook_dispatch_select() {
  local event="$1" tool="$2" sot="$3" i line rows=0 ev base matcher seen=$'\n'
  # shellcheck disable=SC2310  # the reader's status is the answer
  _hook_dispatch_read_rows EXPECTED_HOOK_BINDINGS "${sot}" || return 1
  for ((i = 0; i < ${#_HOOK_DISPATCH_ROWS[@]}; i++)); do
    line="${_HOOK_DISPATCH_ROWS[i]}"
    [[ "${line}" == *$'\t'* ]] || continue
    rows=$((rows + 1))
    ev="${line%%$'\t'*}"
    line="${line#*$'\t'}"
    base="${line%%$'\t'*}"
    if [[ "${line}" == *$'\t'* ]]; then
      matcher="${line#*$'\t'}"
    else
      matcher=""
    fi
    [[ "${ev}" == "${event}" ]] || continue
    [[ "${seen}" == *$'\n'"${base}"$'\n'* ]] && continue
    hook_dispatch_matches "${matcher}" "${tool}" || continue
    seen+="${base}"$'\n'
    printf '%s\n' "${base}"
  done
  ((rows > 0))
}

# Prints the basenames in HOOK_FAIL_CLOSED_GATES of file $1, one per line. An unreadable file or one
# with no such array prints nothing: no gate is fail-closed.
hook_dispatch_fail_closed_gates() {
  local i line
  # shellcheck disable=SC2310  # an unreadable file is the empty list
  _hook_dispatch_read_rows HOOK_FAIL_CLOSED_GATES "$1" || return 0
  for ((i = 0; i < ${#_HOOK_DISPATCH_ROWS[@]}; i++)); do
    line="${_HOOK_DISPATCH_ROWS[i]}"
    [[ -n "${line}" && "${line}" != \#* ]] || continue
    printf '%s\n' "${line}"
  done
  return 0
}

# Sets _HOOK_DISPATCH_ROWS to the lines of array $1 in file $2 between its opening line and the closing
# paren, with indent and surrounding quotes stripped, blank and comment lines included (the reading of
# test/hook-bindings-complete.bats::array_rows). Returns 1 when the file is unreadable. A variable, not
# output: no child and no temp file whose failure would leave the gate list empty without a word.
_hook_dispatch_read_rows() {
  local name="$1" sot="$2" line in_rows=0
  _HOOK_DISPATCH_ROWS=()
  [[ -r "${sot}" ]] || return 1
  while IFS= read -r line || [[ -n "${line}" ]]; do
    if ((in_rows == 0)); then
      # cheap glob first: only the one opening line pays for the anchored test
      [[ "${line}" == *"${name}=("* && "${line}" =~ ^[[:space:]]*${name}=\($ ]] && in_rows=1
      continue
    fi
    [[ "${line}" =~ ^[[:space:]]*\)[[:space:]]*$ ]] && break
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line#\"}"
    _HOOK_DISPATCH_ROWS+=("${line%\"}")
  done <"${sot}"
  return 0
}

# tool_name of payload file $1 (empty when absent). jq first, python3 second; returns 1 when neither
# can read the file.
hook_dispatch_tool_name() {
  local payload="$1" name
  if command -v jq >/dev/null 2>&1; then
    if name="$(jq -r 'if type == "object" then (.tool_name // "") | tostring else "" end' <"${payload}" 2>/dev/null)"; then
      printf '%s' "${name}"
      return 0
    fi
  fi
  if command -v python3 >/dev/null 2>&1; then
    if name="$(python3 -I -S -c '
import json, sys
d = json.load(sys.stdin)
v = d.get("tool_name", "") if isinstance(d, dict) else ""
sys.stdout.write("" if v is None else str(v))
' <"${payload}" 2>/dev/null)"; then
      printf '%s' "${name}"
      return 0
    fi
  fi
  return 1
}

# The dispatcher cannot tell which hooks to run, or cannot read back what they decided. PreToolUse blocks
# (the gates it would have run include blocking ones), PostToolUse reports a failed hook.
# Args: $1=event $2=message.
_hook_dispatch_fail() {
  (printf '[hook-dispatch] %s\n' "$2") >&2 || true
  if [[ "$1" == "PreToolUse" ]]; then
    exit 2
  fi
  exit 1
}

# Folds N results into one JSON object (see the header). Args: $1=event $2=work dir; then one
# basename per hook in binding order; results are <work>/<i>.out, <i>.err, <i>.rc for i = 0..N-1.
# Prints "<exit status>\n<stdout>" framing on stdout: line 1 is the status, the rest the body.
# The JSON output itself is what the host reads; stderr of the fold goes to the debug log.
_hook_dispatch_fold() {
  python3 -I -S -c '
import json, sys

event, work = sys.argv[1], sys.argv[2]
names = sys.argv[3:]
rank = {"allow": 1, "ask": 2, "defer": 3, "deny": 4}

contexts, messages, stops, debug = [], [], [], []
decisions = []          # (decision, reason) in binding order
stop = False
extra_top, extra_hso = {}, {}
first = {}              # first value of a rewrite field (updatedInput, updatedToolOutput, ...)
known_top = {"continue", "stopReason", "suppressOutput", "systemMessage", "decision", "reason", "hookSpecificOutput"}
known_hso = {"hookEventName", "permissionDecision", "permissionDecisionReason", "additionalContext"}
rewrite = {"updatedInput", "updatedToolOutput", "updatedMCPToolOutput"}

def read(path):
    with open(path, "rb") as fh:
        return fh.read().decode("utf-8", "replace")

for i, name in enumerate(names):
    out = read("%s/%d.out" % (work, i))
    err = read("%s/%d.err" % (work, i))
    try:
        rc = int(read("%s/%d.rc" % (work, i)).strip() or "1")
    except ValueError:
        rc = 1
    text = out.strip()
    obj, bad = None, None
    if text.startswith("{"):
        try:
            obj = json.loads(text)
            if not isinstance(obj, dict):
                obj, bad = None, "hook JSON output is not an object"
        except ValueError as exc:
            bad = "hook JSON output could not be parsed: %s" % exc
    hso = obj.get("hookSpecificOutput") if obj is not None else None
    if hso is not None and (not isinstance(hso, dict) or hso.get("hookEventName") != event):
        obj, hso, bad = None, None, "hookSpecificOutput.hookEventName does not match %s" % event
    if rc == 2:
        decisions.append(("deny" if event == "PreToolUse" else "block", err.rstrip("\n")))
    elif obj is None:
        if bad is not None or rc != 0:
            detail = err.strip() or bad or ("exit status %d" % rc)
            messages.append("%s hook failed: %s" % (name, detail))
        elif text:
            debug.append(out.rstrip("\n"))
    if err.strip() and rc != 2:
        debug.append(err.rstrip("\n"))
    if obj is None:
        continue
    if obj.get("continue") is False:
        stop = True
        if obj.get("stopReason"):
            stops.append(str(obj["stopReason"]))
    if obj.get("systemMessage"):
        messages.append(str(obj["systemMessage"]))
    for key, val in obj.items():
        if key not in known_top:
            extra_top.setdefault(key, val)
    hso = hso or {}
    if hso.get("additionalContext"):
        contexts.append(str(hso["additionalContext"]))
    for key, val in hso.items():
        if key in rewrite:
            first.setdefault(key, val)
        elif key not in known_hso:
            extra_hso.setdefault(key, val)
    if rc == 2:
        continue
    if event == "PreToolUse":
        dec, why = hso.get("permissionDecision"), hso.get("permissionDecisionReason")
        if dec is None and obj.get("decision") in ("approve", "block"):
            dec = {"approve": "allow", "block": "deny"}[obj["decision"]]
            why = obj.get("reason")
        if dec in rank:
            decisions.append((dec, "" if why is None else str(why)))
    elif obj.get("decision") == "block":
        decisions.append(("block", "" if obj.get("reason") is None else str(obj["reason"])))

result = dict(extra_top)
spec = {"hookEventName": event}
spec.update(extra_hso)
if event == "PreToolUse":
    if decisions:
        win = max((d for d, _ in decisions), key=lambda d: rank[d])
        reasons = [r for d, r in decisions if d == win and r]
        spec["permissionDecision"] = win
        if reasons:
            spec["permissionDecisionReason"] = "\n".join(reasons)
elif decisions:
    result["decision"] = "block"
    reasons = [r for _, r in decisions if r]
    if reasons:
        result["reason"] = "\n".join(reasons)
spec.update(first)
if contexts:
    spec["additionalContext"] = "\n".join(contexts)
if len(spec) > 1:
    result["hookSpecificOutput"] = spec
if messages:
    result["systemMessage"] = "\n".join(messages)
if stop:
    result["continue"] = False
    if stops:
        result["stopReason"] = "\n".join(stops)
if debug:
    sys.stderr.write("\n".join(debug) + "\n")
sys.stdout.write("0\n")
if result:
    sys.stdout.write(json.dumps(result, ensure_ascii=False, separators=(",", ":")) + "\n")
' "$@"
}

# Entry point. Args: $1=event (PreToolUse | PostToolUse) $2=hooks dir (the dispatcher script's own dir).
# GA_HOOK_DISPATCH_BINDINGS overrides the file read for EXPECTED_HOOK_BINDINGS (tests).
hook_dispatch_main() {
  local event="$1" hooks_dir="$2" sot work tool text known=0 i n rc sig=0 only=-1 all_block=1 base limit
  local closed=$'\n' how said
  local -a names pids rcs
  sot="${GA_HOOK_DISPATCH_BINDINGS:-${hooks_dir}/../lib/ga-env.sh}"
  # never pass on a snapshot this call did not write
  unset GA_HOOK_FIELD_SNAPSHOT

  work="$(mktemp -d "${TMPDIR:-/tmp}/ga-hook-dispatch.XXXXXX" 2>/dev/null)" \
    || _hook_dispatch_fail "${event}" "could not create a temp dir; no ${event} hook ran"
  HOOK_DISPATCH_WORK="${work}"
  HOOK_DISPATCH_PIDS=""
  HOOK_DISPATCH_WATCH=""
  trap '_hook_dispatch_cleanup' EXIT
  trap '_hook_dispatch_stop 143' TERM
  trap '_hook_dispatch_stop 130' INT
  trap '_hook_dispatch_stop 129' HUP

  # cat, not read: bash reads a pipe one byte per call, and a Write payload can be megabytes
  cat >"${work}/payload" 2>/dev/null || true
  # the text a hook holds after `$(cat)`; 2>/dev/null: bash 4.4+ reports the NULs it drops
  { text="$(<"${work}/payload")"; } 2>/dev/null || text=""
  tool=""
  # shellcheck disable=SC2310  # predicates: a status of 1 is the no-snapshot branch
  if hook_dispatch_write_snapshot "${work}/fields" "${text}"; then
    export GA_HOOK_FIELD_SNAPSHOT="${work}/fields"
    # tool_name from the same parse when it is absent or a string every reader prints alike
    if [[ "${_HOOK_SNAP_TOOL}" == "1" ]] && _hook_snapshot_lookup f tool_name && [[ "${_HOOK_SNAP_FLAG}" != "2" ]]; then
      tool="${_HOOK_SNAP_VAL}"
      known=1
    fi
  fi
  if ((known == 0)); then
    tool="$(hook_dispatch_tool_name "${work}/payload")" \
      || _hook_dispatch_fail "${event}" "could not read tool_name (jq and python3 both unavailable or the payload is not JSON); no ${event} hook ran"
  fi

  names=()
  while IFS= read -r base; do
    [[ -n "${base}" ]] && names+=("${base}")
  done < <(hook_dispatch_select "${event}" "${tool}" "${sot}" || printf '%s\n' "__ga_dispatch_no_rows__")
  if [[ "${names[*]-}" == *"__ga_dispatch_no_rows__"* ]]; then
    _hook_dispatch_fail "${event}" "no hook bindings could be read from ${sot}; no ${event} hook ran"
  fi
  n=${#names[@]}
  ((n > 0)) || exit 0
  # the gates whose verdict this call must not go without (PreToolUse only: a PostToolUse hook runs
  # after the call, so there is nothing left to hold back)
  if [[ "${event}" == "PreToolUse" ]]; then
    while IFS= read -r base; do
      [[ -n "${base}" ]] && closed+="${base}"$'\n'
    done < <(hook_dispatch_fail_closed_gates "${sot}")
  fi
  # the watcher's timer (_hook_dispatch_watch), made before any hook starts
  mkfifo "${work}/timer" 2>/dev/null \
    || _hook_dispatch_fail "${event}" "could not create the timer in ${work}; no ${event} hook ran"

  pids=()
  for ((i = 0; i < n; i++)); do
    "${hooks_dir}/${names[i]}" <"${work}/payload" >"${work}/${i}.out" 2>"${work}/${i}.err" &
    pids+=("$!")
    HOOK_DISPATCH_PIDS+=" $!"
  done
  limit="${GA_HOOK_DISPATCH_HOOK_TIMEOUT_S:-}"
  [[ "${limit}" =~ ^[1-9][0-9]*$ ]] || limit="${HOOK_DISPATCH_HOOK_TIMEOUT_S}"
  # No EXIT trap while the watcher is forked: a subshell that a SIGTERM reaches before it has reset its
  # traps runs the one it inherited, and this one would delete the work dir under the results still to be
  # read. The dispatcher's own stop of the watcher is a SIGKILL, which runs no trap; a SIGTERM can still
  # come from outside. A stop of the dispatcher itself between these lines leaves the dir behind rather
  # than a wrong result.
  trap - EXIT
  # its own stdio: a watcher holding the dispatcher's stdout would keep the host reading after the exit
  _hook_dispatch_watch "${limit}" "${work}" "${pids[@]}" </dev/null >/dev/null 2>&1 9<>"${work}/timer" &
  HOOK_DISPATCH_WATCH="$!"
  trap '_hook_dispatch_cleanup' EXIT
  rcs=()
  for ((i = 0; i < n; i++)); do
    rc=0
    # 2>/dev/null: the shell's own "Terminated" line for a child the watcher stopped
    wait "${pids[i]}" 2>/dev/null || rc=$?
    if [[ -e "${work}/${i}.late" ]] && ((rc != 2)); then
      # stopped at the limit: the host would have dropped this hook's output and reported the timeout
      rc=124
      : >"${work}/${i}.out"
      printf 'timed out after %s s\n' "${limit}" >>"${work}/${i}.err"
    fi
    if ((rc != 0 && rc != 2)) && [[ "${closed}" == *$'\n'"${names[i]}"$'\n'* ]]; then
      # No verdict from a gate the call must not go without (HOOK_FAIL_CLOSED_GATES) → the call is
      # blocked. The gate's own stderr follows the dispatcher's line, for whoever has to find the fault.
      how="exit status ${rc}"
      [[ -e "${work}/${i}.late" ]] && how="stopped at the ${limit} s time limit"
      { said="$(<"${work}/${i}.err")"; } 2>/dev/null || said=""
      {
        printf '[hook-dispatch] %s ended without a verdict (%s). It is a blocking gate, so this call is blocked. If a retry ends the same way the gate itself is broken: run `glass-atrium doctor`.\n' "${names[i]}" "${how}"
        [[ -z "${said}" ]] || printf '%s\n' "${said}"
      } >"${work}/${i}.err" 2>/dev/null || true
      { : >"${work}/${i}.out"; } 2>/dev/null || true
      rc=2
    fi
    # the status stays in memory for the exits below; the file is the fold's copy. 2>/dev/null: a
    # work dir that is gone is reported once, by the check after this loop
    rcs+=("${rc}")
    { printf '%s\n' "${rc}" >"${work}/${i}.rc"; } 2>/dev/null || true
    if ((rc != 0)) || [[ -s "${work}/${i}.out" ]]; then
      sig=$((sig + 1))
      only=${i}
      if ((rc != 2)) || [[ -s "${work}/${i}.out" ]]; then
        all_block=0
      fi
    fi
  done
  HOOK_DISPATCH_PIDS=""
  _hook_dispatch_unwatch

  # Every hook's stdout, stderr and status file must still be there. Without them the dispatcher cannot
  # tell what a hook decided (an empty stdout reads as "said nothing"), so the call ends the way it does
  # when the hooks could not be picked, with the dispatcher's own message.
  for ((i = 0; i < n; i++)); do
    [[ -f "${work}/${i}.out" && -f "${work}/${i}.err" && -f "${work}/${i}.rc" ]] && continue
    _hook_dispatch_fail "${event}" "the result files of ${names[i]} are gone from ${work}; no ${event} hook result could be used"
  done

  if ((sig == 0)); then
    _hook_dispatch_cat_stderr "${work}" "${n}"
    exit 0
  fi
  if ((sig == 1)); then
    rc="${rcs[only]}"
    cat -- "${work}/${only}.out" 2>/dev/null || true
    if ((rc == 0)); then
      _hook_dispatch_cat_stderr "${work}" "${n}"
    else
      cat -- "${work}/${only}.err" >&2 2>/dev/null || true
    fi
    exit "${rc}"
  fi
  if ((all_block == 1)); then
    local joined="" part
    for ((i = 0; i < n; i++)); do
      [[ "${rcs[i]}" == "2" ]] || continue
      part="$(<"${work}/${i}.err")"
      joined+="${joined:+$'\n'}${part}"
    done
    (printf '%s\n' "${joined}") >&2 || true
    exit 2
  fi

  local folded status body
  if folded="$(_hook_dispatch_fold "${event}" "${work}" "${names[@]}")"; then
    status="${folded%%$'\n'*}"
    body="${folded#*$'\n'}"
    [[ "${folded}" == *$'\n'* ]] || body=""
    [[ -n "${body}" ]] && printf '%s\n' "${body}"
    exit "${status}"
  fi
  # No python3 to fold with: keep every block (exit 2 + the blockers' stderr) and otherwise report
  # each failed or printing hook's stderr; their structured output cannot be merged without a parser.
  local joined2="" blocked=0 part2
  for ((i = 0; i < n; i++)); do
    if [[ "${rcs[i]}" == "2" ]]; then
      blocked=1
      part2="$(<"${work}/${i}.err")"
      joined2+="${joined2:+$'\n'}${part2}"
    fi
  done
  if ((blocked == 1)); then
    (printf '%s\n' "${joined2}") >&2 || true
    exit 2
  fi
  (printf '[hook-dispatch] python3 unavailable: %d hook results could not be merged; their stdout is dropped\n' "${sig}") >&2 || true
  _hook_dispatch_cat_stderr "${work}" "${n}"
  exit 1
}

# Every hook's stderr, in binding order, to the dispatcher's stderr (the host's debug log at exit 0).
# Empty files are skipped, so a silent call forks no cat. Args: $1=work dir $2=hook count.
_hook_dispatch_cat_stderr() {
  local i
  for ((i = 0; i < $2; i++)); do
    if [[ -s "$1/${i}.err" ]]; then
      cat -- "$1/${i}.err" >&2 2>/dev/null || true
    fi
  done
  return 0
}

# The time limit (see the header). Runs as a background subshell. Args: $1=seconds $2=work dir; then
# the child pids in binding order. At the limit every child still running gets <work>/<i>.late and
# SIGTERM, and SIGKILL two seconds later if it is still there. _hook_dispatch_unwatch ends it early.
# The clock is `read -t` on fd 9, which the caller opens read-write on <work>/timer, a FIFO nobody
# writes to, not a `sleep` child: a child would outlive a stop of the watcher and hold whatever the
# dispatcher's caller had left open. With no child and nothing to clean up, the watcher can be ended by
# SIGKILL wherever it stands. SIGTERM would not do: on bash 3.2 the watcher inherits a handler for it
# once the dispatcher has set an EXIT trap, cleared or not, and a SIGTERM that lands just before the
# read blocks is acted on only when the read ends, at the limit.
_hook_dispatch_watch() {
  local limit="$1" work="$2" pid i=0 late=""
  local IFS=$' \t\n' # the pid list below is split on spaces
  shift 2
  read -r -t "${limit}" -u 9 || true
  for pid in "$@"; do
    if kill -0 "${pid}" 2>/dev/null; then
      : >"${work}/${i}.late"
      kill -TERM "${pid}" 2>/dev/null || true
      late+=" ${pid}"
    fi
    i=$((i + 1))
  done
  [[ -n "${late}" ]] || exit 0
  read -r -t 2 -u 9 || true
  for pid in ${late}; do
    kill -KILL "${pid}" 2>/dev/null || true
  done
  exit 0
}

# Ends the watcher, by KILL for the reason given above it. Safe to call twice and with none started.
# 2>/dev/null on the wait: the shell's own "Killed" line must not stand in a block reason.
_hook_dispatch_unwatch() {
  local pid="${HOOK_DISPATCH_WATCH:-}"
  HOOK_DISPATCH_WATCH=""
  [[ -n "${pid}" ]] || return 0
  kill -KILL "${pid}" 2>/dev/null || true
  wait "${pid}" 2>/dev/null || true
  return 0
}

# ga_guard_path comes from hook-utils.sh (sourced by the entry script); without it the temp dir is
# left behind rather than deleted unguarded.
_hook_dispatch_cleanup() {
  local w="${HOOK_DISPATCH_WORK:-}"
  _hook_dispatch_unwatch
  declare -F ga_guard_path >/dev/null 2>&1 || return 0
  if ga_guard_path "${w}"; then
    rm -rf -- "${w:?}"
  fi
  return 0
}

# Host timeout or interrupt: stop the children too, so no hook outlives the call it was started for.
_hook_dispatch_stop() {
  local pid
  for pid in ${HOOK_DISPATCH_PIDS:-}; do
    kill -TERM "${pid}" 2>/dev/null || true
  done
  _hook_dispatch_unwatch
  exit "$1"
}
