#!/usr/bin/env bats
# shellcheck disable=SC2154  # bats sets BATS_TEST_DIRNAME, BATS_TEST_TMPDIR, status, output and stderr
# shellcheck disable=SC2030,SC2031  # each @test runs in a subshell of its own; setup sets LOOK_SH anew for every one
# ga-page-look.bats — pins the picture command: its two fixed lists, that only GET and HEAD reach the monitor,
# and that a run leaves its picture and nothing else.
#
# No run reaches a real monitor: every one names the port of a stand-in server of its own, or a dead port.
# What the command does itself is shown with a stand-in for the browser's package, so it runs wherever node stands;
# what a real browser does with it needs the monitor's own packages and skips, by name, where none stand.

bats_require_minimum_version 1.5.0

setup() {
  REPO_ROOT="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd -P)"
  LOOK_SH="${REPO_ROOT}/scripts/ga-page-look.sh"
  SITE="${BATS_TEST_TMPDIR}/site"
  # every run's own folders land here → what a run leaves behind is what this folder holds
  LOOKS="${BATS_TEST_TMPDIR}/looks"
  mkdir -p "${SITE}" "${LOOKS}"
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

require_node() {
  command -v node >/dev/null 2>&1 || skip "node required"
}

# An install of its own, its monitor without the browser's package. Sets LOOK_SH.
create_install() {
  local install="${BATS_TEST_TMPDIR}/install"
  mkdir -p "${install}/scripts/lib" "${install}/monitor/node_modules/playwright"
  cp "${LOOK_SH}" "${install}/scripts/"
  cp "${REPO_ROOT}/scripts/lib/atrium-config.sh" "${REPO_ROOT}/scripts/lib/path-guard.sh" "${install}/scripts/lib/"
  LOOK_SH="${install}/scripts/ga-page-look.sh"
}

# Gives that install a stand-in for the package. Its browser opens the page, then sends each line of <sends>
# ("METHOD path [protocol to upgrade to]") by the way out it was given. Args: $1=what differs, with <sends> and <tab> at hand
write_package() {
  cat >"${BATS_TEST_TMPDIR}/install/monitor/node_modules/playwright/index.js" <<JS
const http = require("node:http");
const sends = [];
let wayOut;
const getStatus = (page, line) => new Promise((resolve) => {
  const [method, path, upgrade] = line.split(" ");
  const target = method === "CONNECT" ? new URL(page).host : new URL(path, page).href;
  const headers = upgrade ? { connection: "upgrade", upgrade } : {};
  const request = http.request(wayOut, { method, path: target, headers, agent: false });
  request.on("response", (response) => response.resume().on("end", () => resolve(response.statusCode)));
  request.on("error", () => resolve(0)).end();
});
const tab = {
  goto: async (page) => {
    const status = await getStatus(page, "GET /");
    for (const line of sends) await getStatus(page, line);
    return { ok: () => status === 200 };
  },
  waitForLoadState: async () => {},
  screenshot: async () => Buffer.from("picture"),
};
const browser = { newPage: async () => tab, close: async () => {} };
exports.chromium = { launch: async ({ proxy }) => { wayOut = proxy.server; return browser; } };
${1:-}
JS
}

# Starts a stand-in monitor that serves <site>/page.html at / and logs every request: reads.log holds GET and HEAD,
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
  log(["GET", "HEAD"].includes(request.method) ? "reads" : "changes", request);
  if (request.url === "/held") return;
  if (request.url === "/stream") return response.writeHead(200, { "content-type": "text/event-stream" }).write(": open\n\n");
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

# Fails unless the last run ended with one line on stderr and nothing else, or with its cause in one line above that one.
# Args: $1=row name, $2=status, $3=that line, $4=pattern of the cause where one is named
check_no_picture() {
  local cause=""
  if (($# > 3)); then
    cause="${stderr%%$'\n'*}"
    # shellcheck disable=SC2053  # $4 is a pattern: a browser's own words are not pinned
    [[ "${cause}" == "ga-page-look: "$4 ]] || { echo "$1: no cause named: ${status} ${output} ${stderr}"; return 1; }
    cause+=$'\n'
  fi
  [[ "${status}" -eq "$2" && -z "${output}" && "${stderr}" == "${cause}ga-page-look: $3" ]] \
    || { echo "$1: ${status} ${output} ${stderr}"; return 1; }
  [[ -z "$(get_left_behind)" ]] || { echo "$1: left $(get_left_behind)"; return 1; }
}

# Fails unless the picture is alone in its folder and nobody else has a right on either. Args: $1=row name, $2=picture path
check_picture_alone() {
  local folder="${2%/*}"
  [[ -s "$2" && "$(find "${folder}" -mindepth 1)" == "$2" ]] || { echo "$1: left $(find "${folder}")"; return 1; }
  [[ -z "$(find "${folder}" \( -perm -040 -o -perm -010 -o -perm -004 -o -perm -001 \))" ]] \
    || { echo "$1: readable by others"; return 1; }
}

# Starts a run in the background and returns once its page holds a read open. Sets HELD_PID.
start_held_run() {
  local tries
  : >"${SITE}/reads.log"
  TMPDIR="${LOOKS}" ATRIUM_MONITOR_PORT="${SERVER_PORT}" bash "${LOOK_SH}" dashboard >"${BATS_TEST_TMPDIR}/out" 2>&1 3>&- &
  HELD_PID="$!"
  for ((tries = 0; tries < 300; tries++)); do
    grep -qxF "GET /held" "${SITE}/reads.log" && break
    sleep 0.1
  done
  # process numbers alone; every process of the run but its shell names its folder
  [[ -n "$(pgrep -f "${LOOKS}/ga-page-look")" ]] || { echo "no browser was up: $(cat "${BATS_TEST_TMPDIR}/out")"; return 1; }
}

# Stops a run once its page holds a read open, by each signal, and fails unless nothing of it stays
check_stopped_runs() {
  local row name signal code stopped
  for row in "ended|TERM|143" "terminal closed|HUP|129"; do
    IFS='|' read -r name signal code <<<"${row}"
    start_held_run || { echo "${name}: not started"; return 1; }
    kill "-${signal}" "${HELD_PID}"
    stopped=0
    wait "${HELD_PID}" || stopped=$?
    [[ "${stopped}" -eq "${code}" ]] || { echo "${name}: ${stopped} $(cat "${BATS_TEST_TMPDIR}/out")"; return 1; }
    [[ -z "$(pgrep -f "${LOOKS}/ga-page-look" || true)" ]] || { echo "${name}: a process of the run is still there"; return 1; }
    [[ -z "$(get_left_behind)" && ! -s "${BATS_TEST_TMPDIR}/out" ]] \
      || { echo "${name}: left $(get_left_behind) $(cat "${BATS_TEST_TMPDIR}/out")"; return 1; }
  done
}

@test "an argument outside the two lists is refused by name and nothing is opened" {
  local -a rows=(
    "an address|http://127.0.0.1:1/"
    "an address as an option|--url=http://127.0.0.1:1/"
    "an item of a page|clauded-docs?item=12"
    "an item of the queue|queue/12"
    "an item of the queue as the browser spells it|queue?item=12"
    "a page as the browser spells it|#wiki"
    "a page in another case|Wiki"
    "two pages in one argument|wiki cost"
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
    run_look wiki "${arg}"
    [[ "${status}" -eq 2 && -z "${output}" && "${stderr}" == *"refused: ${shown}"* ]] \
      || { echo "${name}, as a width: ${status} ${output} ${stderr}"; return 1; }
  done
  run_look wiki phone "#send"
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
  [[ -n "${menu}" && "${listed}" == "${menu}" ]] \
    || { echo "menu: ${menu}"; echo "listed: ${listed}"; return 1; }
}

@test "an install with no browser to use gets one line and no picture" {
  require_node
  create_install
  local line="No browser found that this command can use; no picture was taken"
  run_look dashboard
  check_no_picture "the package is not installed" 3 "${line}" || return 1
  write_package "exports.chromium.launch = async () => { throw new Error('browserType.launch: Executable doesn\\'t exist at /none\\nbox'); };"
  run_look dashboard
  check_no_picture "the package finds no browser" 3 "${line}"
}

@test "a run without a picture names what failed: the browser's start, the monitor's answer, or what came after it" {
  require_node
  create_install
  start_server "${SITE}"
  write_page
  local silent="agents: The monitor did not answer with this page; no picture was taken" ended="agents: The run ended without a picture"
  local -a rows=(
    "a browser that does not start|1|${ended}|browserType.launch: Timeout|exports.chromium.launch = async () => { throw new Error('browserType.launch: Timeout\\nBrowser logs'); };"
    "no answer|5|${silent}|page.goto: Timeout|tab.goto = async () => { throw new Error('page.goto: Timeout\\nCall log'); };"
    "an answer with an error status|5|${silent}||tab.goto = async () => ({ ok: () => false });"
    "a page that does not end loading|1|${ended}|page.waitForLoadState: Timeout|tab.waitForLoadState = async () => { throw new Error('page.waitForLoadState: Timeout'); };"
    "a picture that fails|1|${ended}|page.screenshot: Timeout|tab.screenshot = async () => { throw new Error('page.screenshot: Timeout\\nCall log'); };"
  )
  local row name code line cause script
  for row in "${rows[@]}"; do
    IFS='|' read -r name code line cause script <<<"${row}"
    write_package "${script}"
    ATRIUM_MONITOR_PORT="${SERVER_PORT}" run_look agents
    check_no_picture "${name}" "${code}" "${line}" ${cause:+"${cause}"} || return 1
  done
}

@test "a run hands on nothing of its caller's environment but the program path and the home folder" {
  require_node
  create_install
  start_server "${SITE}"
  write_page
  # names alone; the last one is macOS's own, set in every process
  write_package "require('node:fs').writeFileSync('${SITE}/names', Object.keys(process.env).filter((name) => name !== '__CF_USER_TEXT_ENCODING').sort().join(' '));"
  printf 'require("node:fs").writeFileSync("%s/preloaded", "");\n' "${SITE}" >"${SITE}/preload.js"
  NODE_OPTIONS="--require=${SITE}/preload.js" DEBUG='pw:*' ATRIUM_MONITOR_PORT="${SERVER_PORT}" run_look cost
  [[ "${status}" -eq 0 && -z "${stderr}" ]] || { echo "${status} ${output} ${stderr}"; return 1; }
  [[ ! -e "${SITE}/preloaded" ]] || { echo "the caller's preload ran"; return 1; }
  [[ "$(cat "${SITE}/names")" == "HOME PATH TMPDIR" ]] || { echo "names: $(cat "${SITE}/names")"; return 1; }
}

@test "whatever a browser sends, only GET and HEAD reach the monitor" {
  require_node
  create_install
  start_server "${SITE}"
  write_page
  local -a rows=(
    "a sent form body|sends.push('POST /act');"
    "a deletion|sends.push('DELETE /act');"
    "a method no list names|sends.push('PROPFIND /act');"
    "a tunnel|sends.push('CONNECT /act');"
    "a socket|sends.push('GET /act websocket');"
    "a change, then a picture that fails|sends.push('POST /act'); tab.screenshot = async () => { throw new Error('closed'); };"
  )
  local row name script
  for row in "${rows[@]}"; do
    IFS='|' read -r name script <<<"${row}"
    write_package "${script}"
    ATRIUM_MONITOR_PORT="${SERVER_PORT}" run_look outcomes
    [[ ! -e "${SITE}/changes.log" && "$(sort -u "${SITE}/reads.log")" == "GET /" ]] \
      || { echo "${name} reached the server: $(cat "${SITE}"/*.log)"; return 1; }
    check_no_picture "${name}" 4 "outcomes: Stopped: the page tried to change something while loading; no picture was taken" || return 1
  done
  write_package "sends.push('GET /rows', 'HEAD /rows');"
  ATRIUM_MONITOR_PORT="${SERVER_PORT}" run_look outcomes
  [[ "${status}" -eq 0 && -z "${stderr}" ]] || { echo "two reads: ${status} ${output} ${stderr}"; return 1; }
  [[ "$(tail -n 2 "${SITE}/reads.log")" == "GET /rows"$'\n'"HEAD /rows" ]] || { cat "${SITE}/reads.log"; return 1; }
  check_picture_alone "two reads" "${output}"
}

@test "a request that names no address is refused, and the run goes on" {
  require_node
  create_install
  start_server "${SITE}"
  write_page
  # another program of this machine at the proxy's port; the browser itself names a full address to its proxy
  write_package "const { goto } = tab;
const getRefusal = (method) => new Promise((resolve) => {
  const request = http.request(wayOut + '/act', { method, agent: false }, (response) => resolve(response.resume().statusCode));
  request.on('error', resolve).end();
});
tab.goto = async (page) => {
  require('node:fs').writeFileSync('${SITE}/refusals', [await getRefusal('GET'), await getRefusal('POST')].join(' '));
  return goto(page);
};"
  ATRIUM_MONITOR_PORT="${SERVER_PORT}" run_look architecture
  [[ "${status}" -eq 0 && -z "${stderr}" ]] || { echo "${status} ${output} ${stderr}"; return 1; }
  [[ "$(cat "${SITE}/refusals")" == "403 403" ]] || { echo "answered: $(cat "${SITE}/refusals")"; return 1; }
  [[ ! -e "${SITE}/changes.log" && "$(cat "${SITE}/reads.log")" == "GET /" ]] || { cat "${SITE}"/*.log; return 1; }
  check_picture_alone "two requests by path alone" "${output}"
}

@test "a browser that does not close hides no stopped change" {
  require_node
  create_install
  start_server "${SITE}"
  write_page
  # it keeps a read open; a run that waits for the end of it is ended by the timer
  local stays="browser.close = async () => { throw new Error('browser.close: Target closed'); };
tab.screenshot = async () => {
  setTimeout(() => process.exit(9), 10_000).unref();
  getStatus('http://127.0.0.1:${SERVER_PORT}', 'GET /held');
  while (!require('node:fs').readFileSync('${SITE}/reads.log', 'utf8').includes('/held')) await new Promise((resolve) => setTimeout(resolve, 20));
};"
  write_package "sends.push('POST /act'); ${stays}"
  ATRIUM_MONITOR_PORT="${SERVER_PORT}" run_look improvement
  [[ ! -e "${SITE}/changes.log" ]] || { cat "${SITE}/changes.log"; return 1; }
  check_no_picture "a change" 4 "improvement: Stopped: the page tried to change something while loading; no picture was taken" || return 1
  write_package "${stays}"
  : >"${SITE}/reads.log"
  ATRIUM_MONITOR_PORT="${SERVER_PORT}" run_look improvement
  check_no_picture "no change" 1 "improvement: The run ended without a picture" "browser.close: Target closed"
}

@test "a page that keeps a stream open is pictured without a wait for the stream's end" {
  require_node
  create_install
  start_server "${SITE}"
  write_page
  # a run that waits for the loading limit is ended by the timer
  write_package "const { goto } = tab;
let stream;
tab.goto = async (page) => {
  const answer = await goto(page);
  stream = http.get(wayOut, { path: new URL('/stream', page).href, agent: false });
  await new Promise((resolve) => stream.on('response', resolve));
  setTimeout(() => process.exit(9), 10_000).unref();
  return answer;
};
browser.close = async () => stream.on('error', () => {}).destroy();"
  ATRIUM_MONITOR_PORT="${SERVER_PORT}" run_look queue
  [[ "${status}" -eq 0 && -z "${stderr}" ]] || { echo "${status} ${output} ${stderr}"; return 1; }
  grep -qxF "GET /stream" "${SITE}/reads.log" || { cat "${SITE}/reads.log"; return 1; }
  check_picture_alone "an open stream" "${output}"
}

@test "a run stopped in the middle leaves no process and no folder" {
  require_node
  create_install
  start_server "${SITE}"
  write_page
  write_package "sends.push('GET /held');"
  check_stopped_runs
}

@test "what a killed run left goes with a later run, once it is old; every other folder stays" {
  require_node
  create_install
  start_server "${SITE}"
  write_page
  local row name folder left finished link empty root="${BATS_TEST_TMPDIR}"
  export ATRIUM_MONITOR_PORT="${SERVER_PORT}"
  write_package
  run_look wiki
  finished="${output%/*}"
  write_package "sends.push('GET /held');"
  start_held_run
  left="$(find "${LOOKS}" -mindepth 2 -maxdepth 2 -name work)"
  left="${left%/work}"
  write_package

  touch -t 202001010000 "${left}"
  run_look wiki
  [[ -d "${left}/work" ]] || { echo "a living run lost its folder"; return 1; }
  # the shell and all it started, so nobody cleans up
  # shellcheck disable=SC2046  # one process number a word
  kill -KILL "${HELD_PID}" $(pgrep -f "${left}")
  wait "${HELD_PID}" || true
  touch "${left}"
  run_look wiki
  [[ -d "${left}/work" ]] || { echo "a folder of just now is gone"; return 1; }

  local -a stays=(
    "a finished run's picture|${finished}"
    "another command's folder|${LOOKS}/ga-page-looks.${HELD_PID}.abcdef"
    "a name without a run's number|${LOOKS}/ga-page-look.abcdef"
    "a longer name|${LOOKS}/ga-page-look.${HELD_PID}.abcdef.kept"
    "a run's name in another folder|${LOOKS}/other/ga-page-look.${HELD_PID}.abcdef"
    "a run's name above the root|${root}/ga-page-look.${HELD_PID}.abcdef"
    "a link's target|${root}/target"
  )
  for row in "${stays[@]:1}"; do
    mkdir -p "${row#*|}/work"
  done
  link="${LOOKS}/ga-page-look.${HELD_PID}.linked"
  ln -s "${root}/target" "${link}"
  # a run killed before it made anything in its folder
  empty="${LOOKS}/ga-page-look.${HELD_PID}.before"
  mkdir "${empty}"
  touch -h -t 202001010000 "${left}" "${empty}" "${link}" "${stays[@]#*|}"
  run_look wiki
  [[ "${status}" -eq 0 && -z "${stderr}" ]] || { echo "${status} ${output} ${stderr}"; return 1; }
  [[ ! -e "${left}" && ! -e "${empty}" ]] || { echo "left: $(get_left_behind)"; return 1; }
  [[ -s "${finished}/wiki-desktop.png" && -L "${link}" ]] || { echo "gone: a picture or a link"; return 1; }
  for row in "${stays[@]:1}"; do
    IFS='|' read -r name folder <<<"${row}"
    [[ -d "${folder}/work" ]] || { echo "gone: ${name}"; return 1; }
  done
}

@test "every page is pictured at both widths, in a folder only this account reads" {
  require_browser
  local menu page row width css pixels picture
  write_page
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
      check_picture_alone "${page} ${width}" "${picture}" || return 1
    done
  done <<<"${menu}"
  # no width named → the desktop's
  ATRIUM_MONITOR_PORT="${SERVER_PORT}" run_look dashboard
  [[ "${status}" -eq 0 ]] || { echo "${output} ${stderr}"; return 1; }
  [[ "$(tail -n 2 "${SITE}/reads.log")" == *"/drawn?page=dashboard&width=1440"* ]]
}

@test "an account without the package's own browser build gets the no-browser line" {
  require_browser
  # the package looks for its build below the home folder; the words it answers with are its own
  local home="${BATS_TEST_TMPDIR}/home"
  mkdir "${home}"
  HOME="${home}" GA_DATA_ROOT="${home}/.glass-atrium" run_look wiki phone
  check_no_picture "no build" 3 "No browser found that this command can use; no picture was taken"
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
    IFS='|' read -r name script <<<"${row}"
    write_page "${script}"
    ATRIUM_MONITOR_PORT="${SERVER_PORT}" run_look outcomes
    [[ ! -s "${SITE}/changes.log" ]] || { echo "${name} reached the server: $(cat "${SITE}/changes.log")"; return 1; }
    check_no_picture "${name}" 4 "outcomes: Stopped: the page tried to change something while loading; no picture was taken" || return 1
  done
}

@test "a read of any other address stays inside, and the picture is still taken" {
  require_browser
  local other="${BATS_TEST_TMPDIR}/other" other_port
  mkdir -p "${other}"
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
  check_no_picture "a dead port" 5 "cost: The monitor did not answer with this page; no picture was taken" "page.goto: *"
}

@test "a run stopped in the middle leaves no browser, no profile and no picture" {
  require_browser
  write_page 'fetch("/held");'
  start_server "${SITE}"
  check_stopped_runs
}
