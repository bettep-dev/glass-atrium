#!/usr/bin/env bats
# shellcheck disable=SC2154  # bats sets BATS_TEST_DIRNAME, BATS_TEST_TMPDIR, status, output and stderr
# shellcheck disable=SC2030,SC2031  # each @test runs in a subshell of its own; setup sets LOOK_SH anew for every one
# ga-page-look.bats — pins the picture command: its two fixed lists, that only reads reach the monitor,
# and that a run leaves its picture and nothing else.
#
# No run reaches a real monitor: every one names the port of a stand-in server of its own, or a dead port.
# The cases that need a browser use the monitor's own packages and skip, by name, where none stand.

bats_require_minimum_version 1.5.0

setup() {
  REPO_ROOT="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd -P)"
  LOOK_SH="${REPO_ROOT}/scripts/ga-page-look.sh"
  SITE="${BATS_TEST_TMPDIR}/site"
  # every run's own folders land here → what a run leaves behind is what this folder holds
  LOOKS="${BATS_TEST_TMPDIR}/looks"
  mkdir -p "${SITE}" "${LOOKS}"
  : >"${SITE}/changes.log"
  : >"${SITE}/reads.log"
  SERVER_PIDS=()
  export ATRIUM_MONITOR_PORT="${GA_DOCTOR_DEAD_PORT}"
}

teardown() {
  local pid
  for pid in ${SERVER_PIDS[@]+"${SERVER_PIDS[@]}"}; do
    kill "${pid}" 2>/dev/null || true
    wait "${pid}" 2>/dev/null || true
  done
}

require_browser() {
  command -v node >/dev/null 2>&1 || skip "node required"
  node -e 'process.exit(require("node:fs").existsSync(require(process.argv[1]).chromium.executablePath()) ? 0 : 1)' \
    "${REPO_ROOT}/monitor/node_modules/playwright" 2>/dev/null || skip "the monitor's packages and their browser required"
}

# Starts a stand-in monitor that serves <site>/page.html at / and logs every request: reads.log holds the GETs,
# changes.log everything else. Args: $1=site folder. Sets SERVER_PORT.
start_server() {
  local site="$1" tries
  cat >"${site}/server.js" <<'JS'
const fs = require("node:fs");
const site = process.argv[2];
// a worker sends from outside the page
const BODIES = { "/worker.js": 'oninstall = (event) => event.waitUntil(fetch("/act", { method: "POST" }));' };
const log = (name, request) => fs.appendFileSync(`${site}/${name}.log`, `${request.method} ${request.url}\n`);
const server = require("node:http").createServer((request, response) => {
  log(request.method === "GET" ? "reads" : "changes", request);
  if (request.url === "/held") return;
  if (request.url === "/stream") {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(": open\n\n");
    return;
  }
  response.writeHead(200, { "content-type": request.url.endsWith(".js") ? "text/javascript" : "text/html" });
  response.end(request.url === "/" ? fs.readFileSync(`${site}/page.html`) : BODIES[request.url]);
});
server.on("upgrade", (request, socket) => { log("changes", request); socket.destroy(); });
server.listen(0, "127.0.0.1", () => fs.writeFileSync(`${site}/port`, String(server.address().port)));
JS
  node "${site}/server.js" "${site}" 3>&- &
  SERVER_PIDS+=("$!")
  for ((tries = 0; tries < 100; tries++)); do
    [[ -s "${site}/port" ]] && break
    sleep 0.1
  done
  SERVER_PORT="$(cat "${site}/port")"
}

# A page that names, by a read, the page and the width it was drawn for. Args: $1=what else it does while loading
write_page() {
  cat >"${SITE}/page.html" <<HTML
<!doctype html><meta name="viewport" content="width=device-width"><h1>Stand-in</h1>
<script>fetch("/drawn?page=" + location.hash.slice(1) + "&width=" + innerWidth); ${1:-}</script>
HTML
}

# Args: the command's own. Sets status, output and stderr.
run_look() {
  TMPDIR="${LOOKS}" run --separate-stderr bash "${LOOK_SH}" "$@"
}

get_left_behind() {
  find "${LOOKS}" -mindepth 1
}

@test "an argument outside the two lists is refused by name and nothing is opened" {
  local -a rows=(
    "an address|http://127.0.0.1:1/"
    "an address as an option|--url=http://127.0.0.1:1/"
    "an item of a page|queue?item=12"
    "a page as the browser spells it|#queue"
    "a page in another case|Queue"
    "two pages in one argument|queue cost"
    "a script|javascript:void(0)"
    "no name at all|"
  )
  local row name arg shown
  for row in "${rows[@]}"; do
    IFS='|' read -r name arg <<<"${row}"
    printf -v shown '%q' "${arg}"
    run_look "${arg}"
    [[ "${status}" -eq 2 && -z "${output}" && "${stderr}" == *"refused: ${shown}"* ]] \
      || { echo "${name}: ${status} ${output} ${stderr}"; return 1; }
    run_look queue "${arg}"
    [[ "${status}" -eq 2 && -z "${output}" && "${stderr}" == *"refused: ${shown}"* ]] \
      || { echo "${name}, as a width: ${status} ${output} ${stderr}"; return 1; }
  done
  run_look queue phone "#send"
  [[ "${status}" -eq 2 && "${stderr}" == *"refused: \\#send"* ]] || { echo "a third argument: ${status} ${stderr}"; return 1; }
  run_look
  [[ "${status}" -eq 2 && -z "${output}" ]] || { echo "no argument: ${status} ${stderr}"; return 1; }
  [[ -z "$(get_left_behind)" ]]
}

@test "the page list is the monitor's own menu" {
  local menu listed
  menu="$(sed -n '/^const NAV = \[/,/^\];/s/.*{ id: "\([a-z-]*\)".*/\1/p' "${REPO_ROOT}/monitor/public/src/app.jsx" | sort)"
  run_look --help
  [[ "${status}" -eq 0 ]] || { echo "${output} ${stderr}"; return 1; }
  listed="$(sed -n 's/^Pages: //p' <<<"${output}" | tr ' ' '\n' | sort)"
  [[ -n "${menu}" && "${listed}" == "${menu}" ]] || { echo "menu: ${menu}"; echo "listed: ${listed}"; return 1; }
}

@test "an install with no browser to use gets one line and no picture" {
  command -v node >/dev/null 2>&1 || skip "node required"
  local install="${BATS_TEST_TMPDIR}/install" row name line
  mkdir -p "${install}/scripts/lib" "${install}/monitor/node_modules/playwright"
  cp "${LOOK_SH}" "${install}/scripts/"
  cp "${REPO_ROOT}/scripts/lib/atrium-config.sh" "${REPO_ROOT}/scripts/lib/path-guard.sh" "${install}/scripts/lib/"
  LOOK_SH="${install}/scripts/ga-page-look.sh"
  local -a rows=(
    "the package is not installed|"
    "the package finds no browser|exports.chromium = { launch: async () => { throw new Error('no executable'); } };"
  )
  for row in "${rows[@]}"; do
    IFS='|' read -r name line <<<"${row}"
    [[ -z "${line}" ]] || printf '%s\n' "${line}" >"${install}/monitor/node_modules/playwright/index.js"
    run_look queue
    [[ "${status}" -eq 3 && -z "${output}" ]] || { echo "${name}: ${status} ${output} ${stderr}"; return 1; }
    [[ "${stderr}" == "ga-page-look: No browser found that this command can use; no picture was taken" ]] \
      || { echo "${name}: ${stderr}"; return 1; }
    [[ -z "$(get_left_behind)" ]] || { echo "${name}: left $(get_left_behind)"; return 1; }
  done
}

@test "every page is pictured at both widths, in a folder only this account reads" {
  require_browser
  local menu page row width css pixels picture
  write_page 'fetch("/stream");'
  start_server "${SITE}"
  menu="$(bash "${LOOK_SH}" --help | sed -n 's/^Pages: //p' | tr ' ' '\n')"
  while read -r page; do
    for row in "phone|360|720" "desktop|1440|1440"; do
      IFS='|' read -r width css pixels <<<"${row}"
      : >"${SITE}/reads.log"
      ATRIUM_MONITOR_PORT="${SERVER_PORT}" run_look "${page}" "${width}"
      [[ "${status}" -eq 0 && -z "${stderr}" ]] || { echo "${page} ${width}: ${status} ${output} ${stderr}"; return 1; }
      picture="${output}"
      grep -qxF "GET /drawn?page=${page}&width=${css}" "${SITE}/reads.log" \
        || { echo "${page} ${width}: $(cat "${SITE}/reads.log")"; return 1; }
      [[ "$(node -p 'require("node:fs").readFileSync(process.argv[1]).readUInt32BE(16)' "${picture}")" == "${pixels}" ]] \
        || { echo "${page} ${width}: not ${pixels} wide"; return 1; }
      # the folder and the picture, nothing beside them, and no right for anybody else
      [[ "$(find "${picture%/*}" -mindepth 1)" == "${picture}" ]] \
        || { echo "${page} ${width}: left $(find "${picture%/*}")"; return 1; }
      [[ -z "$(find "${picture%/*}" \( -perm -040 -o -perm -010 -o -perm -004 -o -perm -001 \))" ]] \
        || { echo "${page} ${width}: readable by others"; return 1; }
    done
  done <<<"${menu}"
  # no width named → the desktop's
  ATRIUM_MONITOR_PORT="${SERVER_PORT}" run_look queue
  [[ "${status}" -eq 0 ]] || { echo "${output} ${stderr}"; return 1; }
  [[ "$(tail -n 2 "${SITE}/reads.log")" == *"/drawn?page=queue&width=1440"* ]]
}

@test "a page that tries to change something reaches nothing and gets no picture" {
  require_browser
  local -a rows=(
    'a sent form body|fetch("/act", { method: "POST", body: "x" });'
    'a deletion|fetch("/act", { method: "DELETE" });'
    'a beacon|navigator.sendBeacon("/act", "x");'
    'a form that submits itself|addEventListener("load", () => { const form = document.createElement("form"); form.method = "post"; form.action = "/act"; document.body.append(form); form.submit(); });'
    'a socket|new WebSocket("ws://" + location.host + "/act");'
    'a worker|navigator.serviceWorker.register("/worker.js");'
  )
  local row name script
  start_server "${SITE}"
  for row in "${rows[@]}"; do
    name="${row%%|*}"
    script="${row#*|}"
    write_page "${script}"
    ATRIUM_MONITOR_PORT="${SERVER_PORT}" run_look outcomes
    [[ ! -s "${SITE}/changes.log" ]] || { echo "${name} reached the server: $(cat "${SITE}/changes.log")"; return 1; }
    [[ "${status}" -eq 4 && -z "${output}" ]] || { echo "${name}: ${status} ${output} ${stderr}"; return 1; }
    [[ "${stderr}" == "ga-page-look: outcomes: Stopped: the page tried to change something while loading; no picture was taken" ]] \
      || { echo "${name}: ${stderr}"; return 1; }
    [[ -z "$(get_left_behind)" ]] || { echo "${name}: left $(get_left_behind)"; return 1; }
  done
}

@test "a read of any other address stays inside, and the picture is still taken" {
  require_browser
  local other="${BATS_TEST_TMPDIR}/other" other_port
  mkdir -p "${other}"
  : >"${other}/page.html"
  start_server "${other}"
  other_port="${SERVER_PORT}"
  write_page "new Image().src = \"http://127.0.0.1:${other_port}/told\";"
  start_server "${SITE}"
  ATRIUM_MONITOR_PORT="${SERVER_PORT}" run_look wiki
  [[ "${status}" -eq 0 && -s "${output}" ]] || { echo "${status} ${output} ${stderr}"; return 1; }
  [[ ! -e "${other}/reads.log" ]] || { echo "left: $(cat "${other}/reads.log")"; return 1; }
}

@test "a monitor that does not answer is named and nothing stays behind" {
  require_browser
  run_look cost phone
  [[ "${status}" -eq 5 && -z "${output}" ]] || { echo "${status} ${output} ${stderr}"; return 1; }
  [[ "${stderr}" == "ga-page-look: cost: The monitor did not answer with this page; no picture was taken" ]] || { echo "${stderr}"; return 1; }
  [[ -z "$(get_left_behind)" ]]
}

@test "a run stopped in the middle leaves no browser, no profile and no picture" {
  require_browser
  local row name signal code pid tries stopped
  write_page 'fetch("/held");'
  start_server "${SITE}"
  for row in "ended|TERM|143" "terminal closed|HUP|129"; do
    IFS='|' read -r name signal code <<<"${row}"
    : >"${SITE}/reads.log"
    TMPDIR="${LOOKS}" ATRIUM_MONITOR_PORT="${SERVER_PORT}" bash "${LOOK_SH}" queue >"${BATS_TEST_TMPDIR}/out" 2>&1 3>&- &
    pid="$!"
    for ((tries = 0; tries < 300; tries++)); do
      grep -qxF "GET /held" "${SITE}/reads.log" && break
      sleep 0.1
    done
    # process numbers alone; every process of the run names its folder
    [[ -n "$(pgrep -f "${LOOKS}/ga-page-look")" ]] || { echo "${name}: no browser was up: $(cat "${BATS_TEST_TMPDIR}/out")"; return 1; }
    kill "-${signal}" "${pid}"
    stopped=0
    wait "${pid}" || stopped=$?
    [[ "${stopped}" -eq "${code}" ]] || { echo "${name}: ${stopped} $(cat "${BATS_TEST_TMPDIR}/out")"; return 1; }
    [[ -z "$(pgrep -f "${LOOKS}/ga-page-look" || true)" ]] || { echo "${name}: a process of the run is still there"; return 1; }
    [[ -z "$(get_left_behind)" && ! -s "${BATS_TEST_TMPDIR}/out" ]] \
      || { echo "${name}: left $(get_left_behind) $(cat "${BATS_TEST_TMPDIR}/out")"; return 1; }
  done
}
