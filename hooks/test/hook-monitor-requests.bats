#!/usr/bin/env bats
# hook-monitor-requests.bats — how a hook talks to the monitor on this machine (hooks/lib/hook-utils.sh):
#   * hook_monitor_port returns a port number or nothing: an exported value that is not one is refused.
#   * hook_monitor_url_is_local takes a full address override in two shapes only (loopback http, file:///).
#   * hook_monitor_docs_url gives the clauded-docs address: the accepted override, else the monitor's port.
#   * hook_monitor_curl reads no curl config file and goes through no proxy the environment names.
#   * every curl call in the hooks is that one: no hook file but the shared wrapper runs curl itself.
#   * a hook with an address override (scope drift, verification gate, session context) makes no request
#     at all for an override in neither shape. The workflow gate's override has its rows in its own suite.
#
# Hermetic: a WORK sandbox holds the fixtures, a recording curl shim and a loopback server this suite
# starts and stops itself; HOME and the data root point into the sandbox.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"
LIB="${GA}/hooks/lib/hook-utils.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"

setup() {
  command -v curl >/dev/null 2>&1 || skip "curl required"
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  command -v jq >/dev/null 2>&1 || skip "jq required"
  WORK="$(mktemp -d -t hook-monitor-requests.XXXXXX)"
  SERVER_PID=""
}

teardown() {
  # only the server this test started, by its pid
  if [[ -n "${SERVER_PID:-}" ]]; then kill "${SERVER_PID}" 2>/dev/null || true; fi
  if ga_guard_path "${WORK:-}"; then rm -rf -- "${WORK:?}"; fi
}

# A curl that records its arguments (one per line, calls separated by a line of "--call--") and prints
# nothing. Put first on PATH by the tests that must see whether, and how, curl was called.
make_recording_curl() {
  mkdir -p "${WORK}/bin"
  {
    printf '#!/usr/bin/env bash\n'
    printf 'printf "%%s\\n" "--call--" "$@" >>%q\n' "${WORK}/curl.args"
    printf 'exit 22\n'
  } >"${WORK}/bin/curl"
  chmod +x "${WORK}/bin/curl"
}

# Start a loopback server that answers every GET with one fixed body; sets SERVER_PID and SERVER_PORT.
start_loopback_server() {
  python3 -c '
import http.server, socketserver, sys

class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = b"from-the-monitor\n"
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass

# not HTTPServer: its bind looks up the name of 127.0.0.1, and a host with no answer for it blocks there for seconds
server = socketserver.TCPServer(("127.0.0.1", 0), Handler)
with open(sys.argv[1], "w") as fh:
    fh.write(str(server.server_address[1]))
server.serve_forever()
' "${WORK}/port" >/dev/null 2>&1 &
  SERVER_PID=$!
  local i
  for ((i = 0; i < 100; i++)); do
    [[ -s "${WORK}/port" ]] && break
    sleep 0.1
  done
  SERVER_PORT="$(cat "${WORK}/port")"
  [[ "${SERVER_PORT}" =~ ^[0-9]+$ ]]
}

@test "hook_monitor_port returns an exported port number, and refuses a value that is not one" {
  run env ATRIUM_MONITOR_PORT=31000 bash -c 'source "$1"; hook_monitor_port' _ "${LIB}"
  [[ "${status}" -eq 0 && "${output}" == "31000" ]] || return 1

  local value
  for value in '80@elsewhere.example' '16145/api' '16145 ' ' 16145' '0' '65536' '123456' '-1' '08080' \
    '16145#x' 'port' '1e3' $'16145\n80'; do
    run env ATRIUM_MONITOR_PORT="${value}" bash -c 'source "$1"; hook_monitor_port 2>/dev/null' _ "${LIB}"
    [[ "${status}" -eq 1 && -z "${output}" ]] || {
      printf 'value [%s]: status %s, printed [%s]\n' "${value}" "${status}" "${output}"
      return 1
    }
  done
  # the refusal says what is wrong and does not repeat the value
  run env ATRIUM_MONITOR_PORT='80@elsewhere.example' bash -c 'source "$1"; hook_monitor_port' _ "${LIB}"
  [[ "${output}" == *"invalid ATRIUM_MONITOR_PORT"* && "${output}" != *"elsewhere"* ]] || return 1
}

@test "hook_monitor_url_is_local takes loopback http and file:/// and nothing else" {
  # shellcheck source=../lib/hook-utils.sh
  source "${LIB}"
  local url
  for url in 'http://127.0.0.1:16145/api/clauded-docs' 'http://127.0.0.1/api' 'http://localhost:9/x' \
    'http://[::1]:16145/api/clauded-docs' 'http://127.0.0.1:16145' 'file:///tmp/fixtures/clauded-docs'; do
    hook_monitor_url_is_local "${url}" || {
      printf 'refused: %s\n' "${url}"
      return 1
    }
  done
  for url in '' 'https://127.0.0.1:16145/api' 'http://elsewhere.example/api' \
    'http://127.0.0.1.elsewhere.example/api' 'http://127.0.0.1@elsewhere.example/api' \
    'http://127.0.0.1:16145@elsewhere.example/api' 'http://127.0.0.1:16145/api?next=x' \
    'http://127.0.0.1:16145/api#frag' 'http://127.0.0.1:123456/api' 'http://127.0.0.1:16145/a b' \
    'http://127.0.0.2/api' 'http://0.0.0.0/api' 'ftp://127.0.0.1/api' 'file://elsewhere.example/share/x' \
    'file:///tmp/x?y' '-o/tmp/planted' '--config=/tmp/x' ' http://127.0.0.1/api' \
    $'http://127.0.0.1/api\nhttp://elsewhere.example/'; do
    if hook_monitor_url_is_local "${url}"; then
      printf 'accepted: %s\n' "${url}"
      return 1
    fi
  done
}

@test "hook_monitor_docs_url gives an accepted override as it is, the port's address without one, and nothing otherwise" {
  local rows=(
    'loopback override|http://localhost:9/docs|31000|0|http://localhost:9/docs'
    'fixture override|file:///tmp/fixtures/docs|31000|0|file:///tmp/fixtures/docs'
    'no override||31000|0|http://127.0.0.1:31000/api/clauded-docs'
    'refused override, a port at hand|http://elsewhere.example/api/clauded-docs|31000|1|'
    'no override, a value that is no port||80@elsewhere.example|1|'
  )
  local row name override port want_status want
  for row in "${rows[@]}"; do
    IFS='|' read -r name override port want_status want <<<"${row}"
    run env ATRIUM_MONITOR_PORT="${port}" \
      bash -c 'source "$1"; hook_monitor_docs_url "$2" 2>/dev/null' _ "${LIB}" "${override}"
    [[ "${status}" -eq "${want_status}" && "${output}" == "${want}" ]] || {
      printf '%s: status %s, printed [%s]\n' "${name}" "${status}" "${output}"
      return 1
    }
  done
}

@test "hook_monitor_curl reads no curl config file" {
  # a config file that would send the output somewhere else
  mkdir -p "${WORK}/home"
  printf 'output = "%s"\n' "${WORK}/planted" >"${WORK}/home/.curlrc"
  printf 'doc-body\n' >"${WORK}/doc"

  run env HOME="${WORK}/home" GA_DATA_ROOT="${WORK}/.glass-atrium" CURL_HOME="${WORK}/home" \
    bash -c 'source "$1"; hook_monitor_curl -sf --max-time 5 -- "file://$2"' _ "${LIB}" "${WORK}/doc"
  [[ "${status}" -eq 0 && "${output}" == "doc-body" ]] || {
    printf 'status %s: %s\n' "${status}" "${output}"
    return 1
  }
  [[ ! -e "${WORK}/planted" ]] || return 1

  # control: the same file IS read by a plain curl, so the row above tests something
  run env HOME="${WORK}/home" GA_DATA_ROOT="${WORK}/.glass-atrium" CURL_HOME="${WORK}/home" \
    curl -sf --max-time 5 -- "file://${WORK}/doc"
  [[ -e "${WORK}/planted" ]] || {
    printf 'control: a plain curl did not read the config file, so the row above proves nothing\n'
    return 1
  }
}

@test "hook_monitor_curl goes through no proxy the environment names" {
  start_loopback_server
  # a proxy nobody listens on: a request sent to it fails
  local -a proxy_env=(http_proxy="http://127.0.0.1:9" HTTP_PROXY="http://127.0.0.1:9"
    all_proxy="http://127.0.0.1:9" ALL_PROXY="http://127.0.0.1:9" no_proxy="" NO_PROXY="")

  run env "${proxy_env[@]}" \
    bash -c 'source "$1"; hook_monitor_curl -sf --max-time 5 -- "http://127.0.0.1:$2/api/doc"' _ "${LIB}" "${SERVER_PORT}"
  [[ "${status}" -eq 0 && "${output}" == "from-the-monitor" ]] || {
    printf 'status %s: %s\n' "${status}" "${output}"
    return 1
  }

  # control: a plain curl in the same environment does go to the proxy and fails
  run env "${proxy_env[@]}" curl -q -sf --max-time 5 -- "http://127.0.0.1:${SERVER_PORT}/api/doc"
  [[ "${status}" -ne 0 ]] || return 1
}

@test "hook_monitor_curl takes http and file only" {
  run bash -c 'source "$1"; hook_monitor_curl -sf --max-time 2 -- "ftp://127.0.0.1:9/x"' _ "${LIB}"
  # curl exit 1: unsupported (here: disallowed) protocol, before any connection is tried
  [[ "${status}" -eq 1 ]] || {
    printf 'status %s: %s\n' "${status}" "${output}"
    return 1
  }
}

# The structural rule. A line that runs curl (not a comment, not `command -v curl`, not text inside a
# message) stands in one place only: the shared wrapper's hook_monitor_curl.
@test "no hook runs curl but through the shared call" {
  local file line bad=""
  while IFS= read -r file; do
    [[ "${file}" != "${LIB}" ]] || continue
    while IFS= read -r line; do
      [[ "${line}" =~ ^[0-9]+:[[:space:]]*# ]] && continue
      [[ "${line}" == *"command -v curl"* ]] && continue
      bad+="${file}:${line}"$'\n'
    done < <(grep -nE '(^|[[:space:]"(|;&])curl[[:space:]]+(-|"\$)' "${file}" || true)
  done < <(find "${GA}/hooks" -type f -name '*.sh' -not -path '*/test/*' | sort)
  [[ -z "${bad}" ]] || {
    printf 'curl run outside hook_monitor_curl:\n%s' "${bad}"
    return 1
  }
  # the rule sees the call it is about: in the wrapper the same pattern finds exactly the shared call
  local found
  found="$(grep -cE '(^|[[:space:]"(|;&])curl[[:space:]]+(-|"\$)' "${LIB}")"
  [[ "${found}" -eq 1 ]] || { printf 'curl lines in the wrapper: %s\n' "${found}"; return 1; }
  grep -qE "^[[:space:]]*curl -q --noproxy '\*' --proto '=http,file' \"\\\$@\"\$" "${LIB}"
}

@test "scope drift makes no request for an address override in neither shape" {
  make_recording_curl
  local url input
  input="$(jq -n '{session_id: "sess-x", tool_input: {file_path: "/work/repo/src/a.ts"}}')"
  for url in 'http://elsewhere.example/api/clauded-docs' 'https://127.0.0.1:16145/api/clauded-docs' \
    'http://127.0.0.1@elsewhere.example/api/clauded-docs' '-o/tmp/planted'; do
    : >"${WORK}/curl.args"
    run env -u PLAN_FILE HOME="${WORK}" GA_DATA_ROOT="${WORK}/.glass-atrium" ATRIUM_MONITOR_PORT=16145 \
      SCOPE_DRIFT_MONITOR_URL="${url}" SCOPE_DRIFT_CACHE_DIR="${WORK}/cache" PATH="${WORK}/bin:${PATH}" \
      bash -c 'bash "$0" 2>&1' "${GA}/hooks/validate-scope-drift.sh" <<<"${input}"
    [[ "${status}" -eq 0 && -z "${output}" ]] || {
      printf 'url [%s]: status %s: %s\n' "${url}" "${status}" "${output}"
      return 1
    }
    [[ ! -s "${WORK}/curl.args" ]] || {
      printf 'url [%s]: curl was called:\n%s\n' "${url}" "$(cat "${WORK}/curl.args")"
      return 1
    }
  done

  # control: an accepted override is requested, through the options above and after a `--`
  : >"${WORK}/curl.args"
  run env -u PLAN_FILE HOME="${WORK}" GA_DATA_ROOT="${WORK}/.glass-atrium" ATRIUM_MONITOR_PORT=16145 \
    SCOPE_DRIFT_MONITOR_URL='http://127.0.0.1:16145/api/clauded-docs' SCOPE_DRIFT_CACHE_DIR="${WORK}/cache" \
    PATH="${WORK}/bin:${PATH}" bash -c 'bash "$0" 2>&1' "${GA}/hooks/validate-scope-drift.sh" <<<"${input}"
  [[ "${status}" -eq 0 ]] || return 1
  local args
  args="$(paste -sd' ' "${WORK}/curl.args")"
  [[ "${args}" == "--call-- -q --noproxy * --proto =http,file "*" -- http://127.0.0.1:16145/api/clauded-docs?doc_status=implementing&limit=200" ]] || {
    printf 'args: %s\n' "${args}"
    return 1
  }
}

@test "a port that is not a number gives scope drift no address to request" {
  make_recording_curl
  local input
  input="$(jq -n '{session_id: "sess-x", tool_input: {file_path: "/work/repo/src/a.ts"}}')"
  run env -u PLAN_FILE -u SCOPE_DRIFT_MONITOR_URL HOME="${WORK}" GA_DATA_ROOT="${WORK}/.glass-atrium" \
    ATRIUM_MONITOR_PORT='80@elsewhere.example' SCOPE_DRIFT_CACHE_DIR="${WORK}/cache" PATH="${WORK}/bin:${PATH}" \
    bash -c 'bash "$0" 2>/dev/null' "${GA}/hooks/validate-scope-drift.sh" <<<"${input}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ ! -s "${WORK}/curl.args" ]] || {
    printf 'curl was called:\n%s\n' "$(cat "${WORK}/curl.args")"
    return 1
  }
}

@test "the verification gate makes no request for an address override in neither shape" {
  make_recording_curl
  mkdir -p "${WORK}/data/session-spawns"
  printf '%s\n' "glass-atrium-qa-code-reviewer" >"${WORK}/data/session-spawns/sess-v"
  local payload url
  payload="$(jq -n '{tool_name: "Agent", session_id: "sess-v",
    tool_input: {subagent_type: "glass-atrium-dev-shell",
      prompt: "[SIZE-EST] bundles=1 tool_uses~=10 — small.\n[SCOPE] files=monitor/src/a.ts · deliverable=bug-fix · out=none\nImplement clauded-docs/101."}}')"
  for url in 'http://elsewhere.example/api/clauded-docs' 'https://127.0.0.1:16145/api/clauded-docs' '-o/tmp/planted'; do
    : >"${WORK}/curl.args"
    run env HOME="${WORK}" GA_DATA_ROOT="${WORK}/.glass-atrium" HOOK_DATA_DIR="${WORK}/data" \
      VGATE_FIRED_LOG="${WORK}/fired.log" VGATE_MONITOR_URL="${url}" PATH="${WORK}/bin:${PATH}" \
      bash -c 'printf "%s" "$1" | bash "$2" >/dev/null 2>&1' _ "${payload}" "${GA}/hooks/enforce-verification-gate.sh"
    [[ ! -s "${WORK}/curl.args" ]] || {
      printf 'url [%s]: curl was called:\n%s\n' "${url}" "$(cat "${WORK}/curl.args")"
      return 1
    }
  done

  # control: an accepted override is requested, so the rows above are not silent for another reason
  : >"${WORK}/curl.args"
  run env HOME="${WORK}" GA_DATA_ROOT="${WORK}/.glass-atrium" HOOK_DATA_DIR="${WORK}/data" \
    VGATE_FIRED_LOG="${WORK}/fired.log" VGATE_MONITOR_URL='http://127.0.0.1:9/api/clauded-docs' PATH="${WORK}/bin:${PATH}" \
    bash -c 'printf "%s" "$1" | bash "$2" >/dev/null 2>&1' _ "${payload}" "${GA}/hooks/enforce-verification-gate.sh"
  local args
  args="$(paste -sd' ' "${WORK}/curl.args")"
  [[ "${args}" == "--call-- -q --noproxy * --proto =http,file "*" -- http://127.0.0.1:9/api/clauded-docs/101" ]] || {
    printf 'args: %s\n' "${args}"
    return 1
  }
}

@test "the session context makes no request for an address override in neither shape" {
  make_recording_curl
  local url envelope='{"hook_event_name":"SessionStart","session_id":"sess-s"}'
  for url in 'http://elsewhere.example/api/clauded-docs' 'https://127.0.0.1:16145/api/clauded-docs' \
    'http://127.0.0.1@elsewhere.example/api/clauded-docs' '-o/tmp/planted'; do
    : >"${WORK}/curl.args"
    run env HOME="${WORK}" GA_DATA_ROOT="${WORK}/.glass-atrium" SESSION_CONTEXT_MONITOR_URL="${url}" \
      PATH="${WORK}/bin:${PATH}" bash "${GA}/hooks/inject-session-context.sh" <<<"${envelope}"
    [[ "${status}" -eq 0 ]] || {
      printf 'url [%s]: status %s: %s\n' "${url}" "${status}" "${output}"
      return 1
    }
    [[ ! -s "${WORK}/curl.args" ]] || {
      printf 'url [%s]: curl was called:\n%s\n' "${url}" "$(cat "${WORK}/curl.args")"
      return 1
    }
  done

  # control: an accepted override is requested, through the shared options and after a `--`
  : >"${WORK}/curl.args"
  run env HOME="${WORK}" GA_DATA_ROOT="${WORK}/.glass-atrium" \
    SESSION_CONTEXT_MONITOR_URL='http://127.0.0.1:9/api/clauded-docs' \
    PATH="${WORK}/bin:${PATH}" bash "${GA}/hooks/inject-session-context.sh" <<<"${envelope}"
  [[ "${status}" -eq 0 ]] || return 1
  local args
  args="$(paste -sd' ' "${WORK}/curl.args")"
  [[ "${args}" == "--call-- -q --noproxy * --proto =http,file "*" -- http://127.0.0.1:9/api/clauded-docs?doc_status="* ]] || {
    printf 'args: %s\n' "${args}"
    return 1
  }
}
