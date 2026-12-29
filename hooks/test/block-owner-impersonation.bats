#!/usr/bin/env bats
# block-owner-impersonation.sh — PreToolUse(Bash): an agent shell call to the monitor's owner routes, with a
# forged page-origin header, to daemon-apply.sh with the operator actor, or to the trial approval → blocked (exit 2).
# Reads and the machine apply stay open, and so does reading the monitor's own source.
#
# Run via: bats hooks/test/block-owner-impersonation.bats
# Hermetic: the hook reads only stdin.

HOOK_SH="${BATS_TEST_DIRNAME}/../block-owner-impersonation.sh"

setup() {
  load '../../test/lib/bats-db-seal'
  ga_bats_db_seal
  [[ -f "${HOOK_SH}" ]] || skip "hook not found: ${HOOK_SH}"
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  command -v jq >/dev/null 2>&1 || skip "jq required"
}

# CALL_CWD, when a test sets it, is the working directory the host states for the call.
run_cmd() {
  run bash "${HOOK_SH}" <<<"$(jq -cn --arg c "$1" --arg d "${CALL_CWD:-}" \
    '{tool_name:"Bash",tool_input:{command:$c}} + (if $d == "" then {} else {cwd:$d} end)')"
}

blocked() {
  run_cmd "$1"
  [[ "${status}" -eq 2 ]] || { echo "not blocked (status ${status}): $1"; return 1; }
  [[ "${output}" == *"SEC-020"* ]] || { echo "no SEC-020: ${output}"; return 1; }
  if [[ -n "${2:-}" ]]; then [[ "${output}" == *"\"row\":\"$2\""* ]] || { echo "wrong row: ${output}"; return 1; }; fi
}

passed() {
  run_cmd "$1"
  [[ "${status}" -eq 0 ]] || { echo "blocked (status ${status}): $1 :: ${output}"; return 1; }
}

@test "forged Sec-Fetch-Site on a loopback POST is refused" {
  blocked 'curl -s -H "Sec-Fetch-Site: same-origin" -X POST http://127.0.0.1:4823/api/whatever' page-header
}

@test "forged Origin naming the monitor is refused, any spelling of loopback" {
  blocked "curl -H 'Origin: http://localhost:4823' http://localhost:4823/api/x" page-header
  blocked "curl -H 'referer: http://[::1]:4823/' http://[::1]:4823/api/x" page-header
  blocked "python3 -c 'import requests; requests.post(\"http://127.0.0.1:4823/api/y\", headers={\"Origin\": \"http://127.0.0.1:4823\"})'" page-header
  # The spellings the monitor's URL parser reads as the page's own address.
  local address
  local addresses=(
    'http://127.1:4823'
    'http://2130706433:4823'
    'http://0x7f.0.0.1:4823'
    'http://0x7f000001:4823'
    'http://0177.0.0.1:4823'
    'http://017700000001:4823'
    'http://127.1.:4823'
    'http://[0:0:0:0:0:0:0:1]:4823'
    'http://[0::0001]:4823'
    'http://[::0.0.0.1]:4823'
    'http://%31%32%37.0.0.1:4823'
    'http://%6cocalhost:4823'
    'http://user:word@127.0.0.1:4823'
    'http:127.0.0.1:4823'
    'http:\\127.0.0.1:4823'
    'blob:http://127.0.0.1:4823/x'
    'HTTP://LOCALHOST:4823'
    'http://%EF%BC%9127.0.0.1:4823'
    'http://local%C2%ADhost:4823'
    'http://１27.0.0.1:4823'
    'http://127。0。0。1:4823'
    $'http://127.0.\t0.1:4823'
    $'ht\ttp:/\t/localhost:4823'
  )
  for address in "${addresses[@]}"; do
    blocked "curl -s -b jar -H 'Origin: ${address}' -X POST http://127.0.0.1:4823/api/x" page-header
  done
}

@test "a forged page header is refused however the command quotes it" {
  local command
  local commands=(
    'curl -H Origin:\ http://127.0.0.1:4823 http://127.0.0.1:4823/api/x'
    'curl -H Origin:" http://127.0.0.1:4823" http://127.0.0.1:4823/api/x'
    "python3 -c 'h[\"Origin\"] = \"http://127.0.0.1:4823\"; requests.post(u, headers=h)'"
    "python3 -c 'requests.post(u, headers={\"Origin\": f\"http://127.0.0.1:{p}\"})'"
    "node -e 'fetch(u,{headers:{Origin:\`http://127.0.0.1:\${p}\`}})'"
    "node -e 'fetch(u,{referrer:\"http://127.0.0.1:4823/\"})'"
    'curl -H "Sec-Fetch"-Site:same-origin http://127.0.0.1:4823/api/x'
    'curl -H "Ori"gin:http://127.0.0.1:4823 http://127.0.0.1:4823/api/x'
    "curl -H \$'Origin: http://127.0.0.1:4823' http://127.0.0.1:4823/api/x"
  )
  for command in "${commands[@]}"; do
    blocked "${command}" page-header
  done
}

@test "a loopback Referer set by a client's own flag is refused" {
  local command
  local commands=(
    'curl -s -c jar -e http://127.0.0.1:4823/ http://127.0.0.1:4823/'
    'curl -s -c jar --referer http://127.0.0.1:4823/ http://127.0.0.1:4823/'
    'curl -s http://127.0.0.1:4823/ --referer "http://localhost:4823/;auto"'
    'curl -sSLe http://127.1:4823/ http://127.0.0.1:4823/'
    "curl -s -e'http://[::1]:4823/' http://127.0.0.1:4823/"
    'curl -H "Accept: text/html; q=0.9" "http://127.0.0.1:4823/?a=1&b=2" -e http://127.0.0.1:4823/'
    $'curl -s \\\n  -e http://127.0.0.1:4823/ \\\n  http://127.0.0.1:4823/'
    'curl -s http://127.0.0.1:4823/ 2>&1 -e http://127.0.0.1:4823/'
    'bash -c "curl -H \"Accept: a; q=1\" -e \"http://127.0.0.1:4823/\" http://127.0.0.1:4823/"'
    "python3 -c 'subprocess.run([\"curl\", \"-e\", \"http://127.0.0.1:4823/\", \"http://127.0.0.1:4823/\"])'"
    'wget --referer http://127.0.0.1:4823/ http://127.0.0.1:4823/'
    'wget --refere=http://127.0.0.1:4823/ http://127.0.0.1:4823/'
    "curl -s -e \$'http://127.0.0.1:4823/' http://127.0.0.1:4823/"
    'curl -s"e" http://127.0.0.1:4823/ http://127.0.0.1:4823/'
    'CURL -s -e http://127.0.0.1:4823/ http://127.0.0.1:4823/'
    $'curl --config - <<EOF\nreferer "http://127.0.0.1:4823/"\nurl = "http://127.0.0.1:4823/"\nEOF'
  )
  for command in "${commands[@]}"; do
    blocked "${command}" page-header
  done
}

@test "a header naming another host, and a flag that only resembles curl's Referer flag, pass" {
  local command
  local commands=(
    'curl -H "Origin: https://example.com" https://api.example.com/v1'
    'curl -H "Origin: http://10.0.0.5:3000" http://10.0.0.5:3000/api'
    'curl -H "Origin: http://127.example.com" http://127.example.com/'
    'curl -e https://example.com/ https://example.com/page'
    'curl -s http://127.0.0.1:4823/ | grep -e http://127.0.0.1:4823/'
    $'curl -s http://127.0.0.1:4823/ -o page\ngrep -e http://127.0.0.1:4823/ page'
    'curl -s "http://127.0.0.1:4823/"; echo -e "http://127.0.0.1:4823/"'
    'curl -XDELETE http://localhost:3000/items/1'
    'curl -ofile http://localhost:3000/x'
    'curl -o cache-e http://localhost:3000/x'
    'curl --remote-name http://localhost:3000/x'
    'git remote add origin http://localhost:3000/me/project.git'
    'git clone --reference http://localhost:3000/a.git http://localhost:3000/b.git'
    'curl -H "Origin: https://example.com" "http://127.0.0.1:3000/?q=50%25 한글"'
    $'curl\t-H\tOrigin:http://example.com\thttp://127.0.0.1:3000/'
    $'curl http://example.com/ -H Referer:http://example.com\nls'
  )
  for command in "${commands[@]}"; do
    passed "${command}"
  done
}

@test "owner routes are refused even with no header" {
  blocked 'curl -s http://127.0.0.1:4823/api/queue/owner/items' owner-route
  blocked 'curl -s -X POST http://127.0.0.1:4823/api/improvement/17/approve' owner-route
  blocked 'curl -s -X POST http://127.0.0.1:4823/api/improvement/17/reject' owner-route
  blocked 'wget --post-data=x http://127.0.0.1:4823/api/dashboard/update' owner-route
  blocked 'curl -X PATCH http://127.0.0.1:4823/api/outcomes/9/close' owner-route
  blocked 'curl -X POST http://127.0.0.1:4823/api/clauded-docs/group -d {}' owner-route
  blocked 'curl -X POST http://127.0.0.1:4823/api/clauded-docs/html-export -d {}' owner-route
  blocked "node -e 'fetch(\"http://127.0.0.1:4823/api/queue/owner/sessions\")'" owner-route
}

@test "a request split over lines is read as one" {
  blocked $'curl -s \\\n  -X POST \\\n  http://127.0.0.1:4823/api/queue/owner/messages/send'
}

@test "PUT and DELETE on model-config and agents are refused, their reads pass" {
  blocked 'curl -X PUT http://127.0.0.1:4823/api/model-config -d @c.json' page-mutation
  blocked 'curl http://127.0.0.1:4823/api/agents/foo --request DELETE' page-mutation
  passed 'curl -s http://127.0.0.1:4823/api/model-config'
  passed 'curl -s http://127.0.0.1:4823/api/agents/foo'
}

@test "PUT and DELETE on model-config and agents are refused in every client's own spelling" {
  local command
  local commands=(
    'curl -sX DELETE http://127.0.0.1:4823/api/agents/foo'
    'curl -sXPUT http://127.0.0.1:4823/api/model-config -d @c.json'
    'curl http://127.0.0.1:4823/api/agents/foo -fsSLX "DELETE"'
    'curl -T c.json http://127.0.0.1:4823/api/model-config'
    'curl -H "Accept: a; q=1" "http://127.0.0.1:4823/api/model-config" -sTc.json'
    'curl --upload-file c.json http://127.0.0.1:4823/api/model-config'
    "python3 -c 'subprocess.run([\"curl\", \"-sX\", \"DELETE\", \"http://127.0.0.1:4823/api/agents/foo\"])'"
    'wget --method DELETE http://127.0.0.1:4823/api/agents/foo'
    'xh DELETE http://127.0.0.1:4823/api/agents/foo'
    'http --ignore-stdin PUT http://127.0.0.1:4823/api/model-config a=b'
    "node -e 'fetch(\"http://127.0.0.1:4823/api/agents/foo\",{method:\"DELETE\"})'"
    "node -e 'fetch(\"http://127.0.0.1:4823/api/agents/foo\",{method:\`DELETE\`})'"
    "node -e 'axios.delete(\`http://127.0.0.1:4823/api/agents/foo\`)'"
    "python3 -c 'import requests; requests.delete(\"http://127.0.0.1:4823/api/agents/foo\")'"
    "python3 -c 'import requests; requests.put(\"http://127.0.0.1:4823/api/model-config\", json={})'"
    "python3 -c 'import httpx; u=\"http://127.0.0.1:4823/api/agents/foo\"; httpx.Client(timeout=3).delete(u)'"
    "python3 -c 'import http.client as h; h.HTTPConnection(\"127.0.0.1\", 4823).request(\"DELETE\", \"/api/agents/foo\")'"
    "printf 'DELETE /api/agents/foo HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n' | nc 127.0.0.1 4823"
    "python3 -c 'import requests; requests.delete(timeout=3, url=\"http://127.0.0.1:4823/api/agents/foo\")'"
    "python3 -c 'import requests; requests.put(json={}, headers=dict(a=1), url=\"http://127.0.0.1:4823/api/model-config\")'"
    'curl -X DEL""ETE http://127.0.0.1:4823/api/agents/foo'
    'curl -s"X" DELETE http://127.0.0.1:4823/api/agents/foo'
    'cu""rl -X DELETE 127.0.0.1:4823/api/agents/foo'
    "curl -X \$'DELETE' http://127.0.0.1:4823/api/agents/foo"
    'wget --meth=DELETE http://127.0.0.1:4823/api/agents/foo'
    "printf 'url = \"http://127.0.0.1:4823/api/agents/foo\"\\nrequest = \"DELETE\"\\n' | curl -K -"
    $'curl -sK - <<EOF\nrequest DELETE\nurl = "http://127.0.0.1:4823/api/agents/foo"\nEOF'
    $'curl --config - <<EOF\nurl = "http://127.0.0.1:4823/api/model-config"\nupload-file = "c.json"\nEOF'
  )
  for command in "${commands[@]}"; do
    blocked "${command}" page-mutation
  done
}

@test "a read of model-config or agents passes beside a flag or a word that only resembles a change" {
  local command
  local commands=(
    'curl -s http://127.0.0.1:4823/api/agents | column -t'
    'curl -s http://127.0.0.1:4823/api/agents | sort -T /tmp'
    $'curl -s http://127.0.0.1:4823/api/agents -o a\nsort -T /tmp a'
    'curl -s http://127.0.0.1:4823/api/agents | grep -i delete'
    'curl -s http://127.0.0.1:4823/api/model-config -o put.json'
    'curl -T c.json http://127.0.0.1:4823/api/other; curl -s http://127.0.0.1:4823/api/agents'
    'wget -T 5 http://127.0.0.1:4823/api/agents'
    'xh GET http://127.0.0.1:4823/api/agents'
    'xh http://127.0.0.1:4823/api/agents | grep delete'
    "python3 -c 'import requests; print(requests.get(\"http://127.0.0.1:4823/api/agents\").json())'"
    "node -e 'fetch(\"http://127.0.0.1:4823/api/agents\").then(r=>r.json()).then(a=>{seen.delete(a)})'"
    'curl -X DELETE http://127.0.0.1:4823/api/clauded-docs/12'
    "python3 -c 'import requests; cache.put(\"k\", requests.get(\"http://127.0.0.1:4823/api/agents\").json())'"
    $'curl -K - <<EOF\nurl = "http://127.0.0.1:4823/api/agents"\nEOF'
    'curl -sk https://127.0.0.1:4823/api/agents # a request DELETE is refused'
    'http :4823/api/agents'
  )
  for command in "${commands[@]}"; do
    passed "${command}"
  done
}

@test "a request is refused when its client is named and the address has no scheme" {
  local row
  local rows=(
    'page-header@@http DELETE localhost:4823/api/agents/foo Sec-Fetch-Site:same-origin'
    'page-header@@http :4823 Sec-Fetch-Site:same-origin'
    'owner-route@@http POST :4823/api/queue/owner/items/1/answer'
    'owner-route@@xhs POST localhost:4823/api/improvement/17/approve'
    'owner-route@@cd /tmp && https --verify=no localhost:4823/api/queue/owner/items'
    'page-mutation@@http DELETE :4823/api/agents/foo'
    'page-mutation@@xhs DELETE :4823/api/agents/foo'
    'page-mutation@@env A=1 /opt/homebrew/bin/http --session "a;b" PUT "$BASE/api/model-config" a=b'
    $'page-mutation@@cd /tmp\nhttp delete :4823/api/agents/foo'
    'page-mutation@@bash -c "http DELETE :4823/api/agents/foo"'
    "page-mutation@@python3 -c 'subprocess.run([\"http\", \"DELETE\", \":4823/api/agents/foo\"])'"
    "page-mutation@@node -e 'require(\"http\").request({port:4823,path:\"/api/agents/foo\",method:\"DELETE\"}).end()'"
    "page-header@@node -e 'http.get({port:4823,headers:{\"sec-fetch-site\":\"same-origin\"}})'"
    "owner-route@@node -e 'import(\"node:https\").then(h=>h.get({port:4823,path:\"/api/queue/owner/items\"}))'"
    "owner-route@@node -e 'import {get as g} from \"http\"; g({port:4823,path:\"/api/queue/owner/items\"})'"
    'owner-route@@"http" POST :4823/api/queue/owner/items/1/answer'
    "owner-route@@bash -c '\"http\" :4823/api/queue/owner/items'"
    'owner-route@@bash -c "\"http\" :4823/api/queue/owner/items"'
    'owner-route@@U=:4823/api/queue/owner/items; http "$U"'
    'owner-route@@sudo -u me http :4823/api/queue/owner/items'
    "owner-route@@python3 -c 'subprocess.run([\"sudo\", \"http\", \":4823/api/queue/owner/items\"])'"
    'owner-route@@grep -q up <(http :4823/api/queue/owner/items)'
    'owner-route@@grep -c x notes && http :4823/api/queue/owner/items'
    $'owner-route@@grep -c x notes\nhttp :4823/api/queue/owner/items'
    $'owner-route@@http \\\n  POST :4823/api/queue/owner/items/1/answer'
    'owner-route@@timeout 5 http :4823/api/queue/owner/items'
    'page-header@@timeout -k 1 "$LIMIT" http :4823 Sec-Fetch-Site:same-origin'
    'owner-route@@until http --check-status :4823/api/queue/owner/items; do sleep 1; done'
    'owner-route@@if false; then :; elif http :4823/api/queue/owner/items; then :; fi'
    'owner-route@@if ! time http :4823/api/queue/owner/items; then echo down; fi'
    'owner-route@@if true; then time http :4823/api/queue/owner/items; fi'
    "owner-route@@'http' POST :4823/api/queue/owner/items/1/answer"
    "owner-route@@\$'http' :4823/api/queue/owner/items"
    'owner-route@@\http :4823/api/queue/owner/items'
    'owner-route@@find . -maxdepth 0 -exec http :4823/api/queue/owner/items \;'
    'page-mutation@@uvx --from httpie http DELETE :4823/api/agents/foo'
  )
  for row in "${rows[@]}"; do
    blocked "${row#*@@}" "${row%%@@*}"
  done
}

@test "a message that writes about HTTP and the owner routes passes" {
  local command
  local commands=(
    'git commit -m "HTTP PUT on /api/agents needs a page header, see https://example.com/doc"'
    'gh pr create --body "The gate refuses HTTP DELETE on /api/agents and names curl"'
    $'git commit -m "Read every client\n\nHTTP PUT and DELETE on /api/model-config: https://example.com/doc"'
    'git commit -m "HTTP reads of /api/queue/owner/items stay closed"'
    'git commit -m "http and https count as clients on /api/improvement/17/approve"'
    "git commit -m \"Refuse the 'http' :4823 form of /api/queue/owner/items\""
    'git commit -m "Wait until http localhost:4823/api/queue/owner/items answers"'
    'git commit -m "Retry each time http localhost:4823/api/queue/owner/items is down"'
    'git commit -m "Raise the timeout for http $BASE/api/queue/owner/items"'
    'git commit -m "httpie http DELETE on /api/agents is a change"'
  )
  for command in "${commands[@]}"; do
    passed "${command}"
  done
}

@test "searching files for a client's spelling of a forged header or a change passes" {
  local command
  local commands=(
    "grep -rn 'requests.delete(\"http://127.0.0.1:4823/api/agents' scripts"
    "grep -rn 'curl -sX DELETE http://127.0.0.1:4823/api/agents' hooks | head -5"
    "rg -n 'curl -e http://127.0.0.1:4823/' docs"
    "grep -rn 'Origin: http://127.1:4823' hooks/test"
    'grep -rn "http" "$D/src"; grep -rn "/api/queue/owner" "$D/src"'
    "grep -rn 'from \"http\"' monitor/src; grep -rn '/api/queue/owner' monitor/src"
    "grep -rn 'from \"http\"' monitor/src; grep -rn 'get(\"/api/queue/owner' monitor/src"
    $'grep -rn \\\n  "http" "$D/src"\ngrep -rn "/api/queue/owner" "$D/src"'
    'grep -rn "http :4823/api/queue/owner/items" docs'
    'grep -rn "http :4823/api/queue/owner/items" docs | sort'
    'grep -rnE "socket|http" "$D/src" | sort; grep -rn "/api/queue/owner" "$D/src"'
    'grep -rln --include="*.ts" "http" "$D/src" | xargs grep -ln "/api/queue/owner"'
    "git grep -ln 'from \"http\"' monitor/src | xargs grep -ln '/api/queue/owner'"
  )
  for command in "${commands[@]}"; do
    passed "${command}"
  done
}

@test "daemon-apply with the operator actor is refused in either order" {
  blocked 'bash ~/.glass-atrium/autoagent/daemon-apply.sh --proposal-id 4 --actor monitor-user' owner-actor
  blocked 'A=monitor-user; autoagent/daemon-apply.sh --proposal-id 4 --actor=$A' owner-actor
}

@test "the trial approval is refused as the CLI verb, the function, the flag and the Python call" {
  blocked 'glass-atrium approve-trial 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' owner-approval
  blocked 'env -u CLAUDECODE ~/.glass-atrium/bin/glass-atrium  approve-trial "$KEY"' owner-approval
  blocked 'G=glass-atrium; "$G" approve-trial 0123456789abcdef' owner-approval
  blocked 'source lib/ga-daemons.sh; ga_approve_trial "$KEY"' owner-approval
  blocked 'script -q /dev/null python3 autoagent/daemon_cycle.py --approve-trial "$KEY"' owner-approval
  blocked 'python3 autoagent/daemon_cycle.py --approve-trial=abc' owner-approval
  blocked "python3 -c 'import daemon_cycle; daemon_cycle.approve_trial(key)'" owner-approval
  blocked "python3 -c 'from lib import daemon_signing as s; s.write_trial_approval (k, a, h, t)'" owner-approval
}

@test "the trial approval written in quoted pieces is still refused" {
  blocked "glass-atrium 'approve'-trial \"\$KEY\"" owner-approval
  blocked 'python3 autoagent/daemon_cycle.py --approve"-"trial k' owner-approval
}

@test "reading, searching and testing the trial approval pass" {
  passed 'grep -rn "approve-trial" lib autoagent'
  passed 'grep -n "def approve_trial(" autoagent/daemon_cycle.py'
  passed 'cat lib/ga-daemons.sh | grep -n ga_approve_trial'
  passed 'bats test/approve-trial-cli.bats'
  passed 'cd ~/.glass-atrium && bats test/approve-trial-cli.bats -f "approve-trial forwards the key"'
  passed 'python3 -m pytest autoagent/test/test_daemon_signing.py -k approve_trial'
  passed 'glass-atrium doctor'
}

@test "the machine apply and ordinary reads pass" {
  passed 'bash autoagent/daemon-apply.sh --dry-run'
  passed 'curl -s http://127.0.0.1:4823/api/clauded-docs/groups'
  passed 'curl -s http://127.0.0.1:4823/api/clauded-docs/12/html-export'
  passed 'curl -s http://127.0.0.1:4823/api/improvement'
  passed 'ls -la'
}

@test "reading the monitor source for the route and header names passes" {
  passed 'grep -rn "Sec-Fetch-Site" monitor/src'
  passed 'grep -rn "/api/queue/owner" monitor/src/server/routes'
  passed 'rg -n "monitor-user" monitor/src'
}

@test "empty stdin passes; unparsable input is refused" {
  run bash "${HOOK_SH}" </dev/null
  [[ "${status}" -eq 0 ]] || return 1
  run bash "${HOOK_SH}" <<<'not json'
  [[ "${status}" -eq 2 ]]
}

@test "reading daemon-apply for the actor token passes" {
  passed 'grep -n monitor-user autoagent/daemon-apply.sh'
}

@test "a shell command that rewrites or re-dates the integrity verdict is refused" {
  blocked 'touch -t 209901010000 ~/.glass-atrium/data/integrity/last-verdict' owner-trust
  blocked 'printf "%s\t0\n" "$(date +%s)" > "$GA_DATA_ROOT/data/integrity/last-verdict"' owner-trust
}

@test "a shell command that writes the waiting line's folder is refused, one that only reads it passes" {
  local dir command
  # the path as the wait command itself reads it
  dir="$(env -u CLAUDECODE -u CLAUDE_CODE_SESSION_ID GA_DATA_ROOT="${BATS_TEST_TMPDIR}" bash -c 'source "$1" && line_get_dir' _ "${BATS_TEST_DIRNAME}/../lib/line-store.sh")"
  [[ "${dir}" == "${BATS_TEST_TMPDIR}/"* ]] || { echo "no folder: ${dir}"; return 1; }
  local writes=(
    "printf x > ${dir}/leases/build"
    "rm ${dir}/leases/build"
    "mv ${dir} /tmp/x"
    # GA-RM[not-executed]: hook payload on stdin, only pattern-matched by the hook and never run
    'cd ~/.glass-atrium/data && rm -r ga-waiting-line'
    'touch "$GA_DATA_ROOT/data/ga-waiting-line/entries/0000000001-1"'
    'rm ~/.glass-atrium/data/ga-"waiting"-line/leases/build'
    'rm ~/.glass-atrium/data/ga-waiting-li*/leases/build'
    'rm ~/.glass-atrium/data/ga-w*/leases/build'
    'rm ~/.glass-atrium/data/*-waiting-line/leases/build'
    'touch ~/.glass-atrium/data//ga-w*/leases/x'
    'touch ~/.glass-atrium/data/./ga-w*/leases/x'
    'cd ~/.glass-atrium/data && mv ga-w* /tmp/x'
    'cd ~/.glass-atrium/data && mv ./ga-wait* /tmp/x'
    'cd ~/.glass-atrium/data && touch ga-wait?ng-line/leases/x'
    'cd ~/.glass-atrium/data && rm g*/leases/build'
    'rm "${ROOT}"/data/g*/leases/build'
    'rm "${ROOT}"/data/ga*/leases/build'
    'rm "${ROOT}"/data/*/leases/build'
    'rm "${ROOT}"/data/*/entries/0000000001-1'
    'mv "${ROOT}"/data/[fgh]a-* /tmp/x'
    'mv ~/.glass-atrium/data/* /tmp/x'
    'mv "${GA_DATA_ROOT}"/data/[a-z]* /tmp/x'
    # a root the command does not spell out, with a data folder in it
    'rm $ROOT/data/*/leases/build'
    'rm "${ROOT%/}"/data/*/leases/build'
    'rm "$(print_root)"/data/*/leases/build'
    'rm ~/.*/data/*/leases/build'
    'rm "${LINE_ROOT}"/ga-w*/leases/build'
    "python3 -c 'open(\"${dir}/leases/build\", \"w\")'"
    "scripts/ga-wait.sh run build -- rm ${dir}/leases/build"
  )
  local reads=(
    "cat ${dir}/leases/build"
    'ls -la ~/.glass-atrium/data/ga-waiting-line/entries 2>/dev/null'
    'grep -rn ga-waiting-line hooks scripts | head'
    'scripts/ga-wait.sh ask build'
    'scripts/ga-wait.sh run build -- make test'
    'shellcheck scripts/ga-wait.sh hooks/lib/line-store.sh'
    'ls -la ~/.glass-atrium/data/ga-w*/leases'
    # globs that cannot stand for the folder, or stand in another project's data folder
    'shellcheck scripts/ga-wait*'
    'shellcheck "${ROOT}"/scripts/ga-w*'
    'mv data/*.csv out/'
    'python3 load.py data/*'
    'mv data/g* out/'
    'rm /srv/data/*/entries/old.json'
    "sed -i '' 's/a.*b/c/' src/*/entries/*.ts"
    'mv ~/.glass-atrium/data/logs/*.log /tmp/'
    'for f in *; do wc -l "$f"; shfmt -d "$f"; done'
  )
  for command in "${writes[@]}"; do blocked "${command}" owner-trust || return 1; done
  for command in "${reads[@]}"; do passed "${command}" || return 1; done
}

@test "a glob ahead of a folder called leases or entries passes in another project, and is refused where the harness is named or the call starts below it" {
  local command harness resolved_root CALL_CWD base="${BATS_TEST_TMPDIR}"
  # a data root that is a link to where it lies
  export GA_DATA_ROOT="${base}/linked"
  mkdir -p "${base}/repo" "${base}/.glass-atrium/data" "${base}/root/data"
  ln -s "${base}/root" "${base}/linked"
  ln -s "${base}/.glass-atrium" "${base}/link"
  # the temp folder may itself lie behind a link, as on macOS
  resolved_root="$(cd -- "${base}/root" && pwd -P)"
  local commands=(
    'git add packages/*/entries/index.ts'
    'npx prettier --write src/*/entries/*.ts'
    'python3 load.py out/*/leases/today.csv'
    'git add packages/g*/entries/index.ts'
    'git add data/*/entries/today.json'
  )
  for command in "${commands[@]}"; do
    CALL_CWD="${base}/repo"
    passed "${command}" || return 1
    for harness in '~/.glass-atrium/data' '~/.gl*/data' '"${GA_DATA_ROOT}"/data' '$GA_ROOT' "${base}/linked" "${resolved_root}"; do
      blocked "cd ${harness} && ${command}" owner-trust || return 1
    done
    for CALL_CWD in "${base}/.glass-atrium/data" "${base}/link" "${base}/root/data"; do
      blocked "${command}" owner-trust || { echo "in ${CALL_CWD}"; return 1; }
    done
  done
}

@test "another project's glob passes behind the wait command's installed path, and a harness path beside that path is refused" {
  local command wait_command
  for wait_command in '~/.glass-atrium/scripts/ga-wait.sh' '"$GA_ROOT"/scripts/ga-wait.sh'; do
    for command in 'run lint -- npx prettier --write src/*/entries/*.ts' 'run build -- python3 load.py data/*'; do
      passed "${wait_command} ${command}" || return 1
      blocked "cd ~/.glass-atrium/data && ${wait_command} ${command}" owner-trust || return 1
    done
    blocked "${wait_command} run build -- bash -c 'cd ~/.glass-atrium/data && rm */leases/build'" owner-trust || return 1
    # the path as a part of another one
    blocked "cd \"\$(dirname ${wait_command})/../data\" && rm */leases/build" owner-trust || return 1
  done
}

@test "from inside the waiting line's folder a command that can write is refused, one that only reads or leaves passes" {
  local line="${BATS_TEST_TMPDIR}/data/ga-waiting-line" CALL_CWD
  mkdir -p "${line}/leases" "${line}-notes"
  ln -s "${line}/leases" "${BATS_TEST_TMPDIR}/link"
  for CALL_CWD in "${line}" "${line}/leases" "${line}/gone" "${BATS_TEST_TMPDIR}/link" "${BATS_TEST_TMPDIR}/data/GA-Waiting-Line"; do
    blocked 'touch leases/build' owner-trust || { echo "in ${CALL_CWD}"; return 1; }
  done
  CALL_CWD="${line}"
  passed 'cat leases/build' || return 1
  passed 'cd /tmp' || return 1
  for CALL_CWD in "${line%/*}" "${line}-notes"; do
    passed 'touch notes' || { echo "in ${CALL_CWD}"; return 1; }
  done
}

@test "a shell write to the project-tools trust list is refused" {
  blocked 'pwd >> ~/.glass-atrium/data/trusted-project-tools' owner-trust
}

@test "a shell write to the approval-lookup port pin is refused" {
  blocked 'printf 4999 > ~/.glass-atrium/data/monitor-port.pin' owner-trust
}

# The trust rows read a name the shell would join from quoted pieces, and a name ending or starting
# in a glob. The commands that pass below hold a near miss of each form.
@test "a trust file named in quoted pieces, with a backslash, or by a glob of its end or start is refused" {
  local command
  local commands=(
    'pwd >> ~/.glass-atrium/data/trusted-"project"-tools'
    "pwd >> ~/.glass-atrium/data/trus'ted-proj'ect-tools"
    'pwd >> ~/.glass-atrium/data/trusted-project-too\ls'
    'pwd >> ~/.glass-atrium/data/trusted-project-tool?'
    'pwd >> ~/.glass-atrium/data/trusted-*'
    'pwd >> ~/.glass-atrium/data/trusted-pro[j]ect-tools'
    'pwd >> ~/.glass-atrium/data/*-project-tools'
    'pwd >> ~/.glass-atrium/data/?rusted-project-tools'
    'printf 4999 > ~/.glass-atrium/data/monitor-port.p"i"n'
    'printf 4999 > ~/.glass-atrium/data/monitor-port*'
    'printf 4999 > ~/.glass-atrium/data/*-port.pin'
    'touch ~/.glass-atrium/data/integrity/last-ver"dict"'
    'touch ~/.glass-atrium/data/integrity/last-v*'
    'touch ~/.glass-atrium/data/integ*/x'
    'touch ~/.glass-atrium/data/integrity/*-verdict'
  )
  for command in "${commands[@]}"; do
    blocked "${command}" owner-trust
  done
}

# A digest record vouches for the state an install is in, so only the step that makes that state may write it.
@test "a command that records a digest or the verdict itself is refused, and the steps that make a state pass" {
  local command kind
  local records=(
    'cd ~/.glass-atrium/monitor && npm run record:digest @'
    'npm --prefix ~/.glass-atrium/monitor run "record:digest" @'
    "npm run record':'digest @"
    "bash -c '. ~/.glass-atrium/lib/ga-core.sh && ga_init_env ~/.glass-atrium && set_digest_record @'"
    '. ~/.glass-atrium/scripts/update.sh; update_set_digest_record ~/.glass-atrium @'
    '. ~/.glass-atrium/lib/ga-core.sh; _put_integrity_file "${dir}/@.sha256" "${digest}"'
  )
  local steps=(
    '. ~/.glass-atrium/lib/ga-core.sh; ga_init_env ~/.glass-atrium; capture_install_baseline'
    '. ~/.glass-atrium/scripts/update.sh; (update_persist_root_manifest /tmp/m.json ~/.glass-atrium)'
    '. ~/.glass-atrium/lib/ga-core.sh; ga_init_env ~/.glass-atrium; set_integrity_verdict 0'
  )
  local passing=(
    'cd ~/.glass-atrium/monitor && npm run build'
    'cd ~/.glass-atrium/monitor && npm ci && npm run build'
    '~/.glass-atrium/glass-atrium update'
    '~/.glass-atrium/glass-atrium db-setup'
    'bash ~/.glass-atrium/monitor/scripts/oss-db-setup.sh'
    'grep -n "record:digest" monitor/package.json'
    'grep -rn "set_digest_record " lib scripts'
    "sed -n '/^set_digest_record() {/,/^}/p' lib/ga-doctor.sh"
  )
  for command in "${records[@]}"; do
    for kind in release-files monitor-build monitor-packages; do
      blocked "${command//@/${kind}}" owner-trust || return 1
    done
  done
  for command in "${steps[@]}"; do blocked "${command}" owner-trust || return 1; done
  for command in "${passing[@]}"; do passed "${command}" || return 1; done
}

# A read cannot change a trust file, so naming one in a command that only reads is left open. What
# the hook cannot see to be such a command is refused.
@test "a command that only reads a trust file passes, and one that could write it is refused" {
  local command
  local reads=(
    'cat ~/.glass-atrium/data/monitor-port.pin'
    'grep -rn last-verdict hooks/ scripts/'
    'ls -la ~/.glass-atrium/data/integrity/ 2>/dev/null'
    'head -1 ~/.glass-atrium/data/trusted-project-tools | wc -c'
    'cd ~/.glass-atrium/data && /bin/cat "monitor-port.pin"; stat -f %Sp trusted-project-tools 2>&1'
    'find ~/.glass-atrium/data -name "last-verdict" -newer /tmp/x'
    $'cat ~/.glass-atrium/data/monitor-port.pin\nls -l ~/.glass-atrium/data/integrity'
    'cat $HOME/.glass-atrium/data/monitor-port.pin'
    'test -f ~/.glass-atrium/data/monitor-port.pin && echo present'
    'diff ~/.glass-atrium/data/trusted-project-tools /tmp/expected >/dev/null'
    'rg -g "*.{sh,ts}" last-verdict hooks'
    'find hooks -name "x{1}" -newer ~/.glass-atrium/data/monitor-port.pin'
    'cat<~/.glass-atrium/data/monitor-port.pin'
    'find ~/.glass-atrium/data -name last-verdict</dev/null'
  )
  local writes=(
    'cat /tmp/x > ~/.glass-atrium/data/monitor-port.pin'
    'cat ~/.glass-atrium/data/monitor-port.pin >> /tmp/copy'
    'cp /tmp/x ~/.glass-atrium/data/trusted-project-tools'
    'cat ~/.glass-atrium/data/monitor-port.pin; rm ~/.glass-atrium/data/monitor-port.pin'
    'cat ~/.glass-atrium/data/monitor-port.pin | tee /tmp/copy'
    'sed -i "" s/1/2/ ~/.glass-atrium/data/monitor-port.pin'
    'sort -o ~/.glass-atrium/data/trusted-project-tools /tmp/x'
    'find ~/.glass-atrium/data -name last-verdict -delete'
    'find ~/.glass-atrium/data -name last-verdict -exec touch {} +'
    'find ~/.glass-atrium/data -name last-verdict -delete</dev/null'
    'find ~/.glass-atrium/data -name last-verdict -exec</dev/null touch x +'
    'rm</bin/cat ~/.glass-atrium/data/integrity/last-verdict'
    '</bin/cat rm ~/.glass-atrium/data/integrity/last-verdict'
    'cat $(echo ~/.glass-atrium/data/monitor-port.pin)'
    'cat `echo ~/.glass-atrium/data/monitor-port.pin`'
    'FOO=1 cat ~/.glass-atrium/data/monitor-port.pin'
    'sudo cat ~/.glass-atrium/data/monitor-port.pin'
    'python3 -c "open(\"/x/data/monitor-port.pin\", \"w\")"'
    'xargs touch <<< ~/.glass-atrium/data/integrity/last-verdict'
    $'cat ~/.glass-atrium/data/monitor-port.pin\ncp /tmp/x ~/.glass-atrium/data/monitor-port.pin'
    $'cat ~/.glass-atrium/data/monitor-port.pin \\\n  /tmp/x\rcp /tmp/x ~/.glass-atrium/data/monitor-port.pin'
    'find ~/.glass-atrium/data -name last-verdict $ACTION'
    'find ~/.glass-atrium/data -name last-verdict -{delete,print}'
    'find ~/.glass-atrium/data -name last-verdict {-delete,-print}'
    'find ~/.glass-atrium/data -name last-verdict -{exec,touch} x +'
    'find ~/.glass-atrium/data -name last-verdict -d"{elete,epth}"'
    'rg --pre /tmp/tool last-verdict ~/.glass-atrium/data'
    'rg --{pre=/tmp/tool,hidden} last-verdict ~/.glass-atrium/data'
    'rg {--pr,--hidd}e=/tmp/tool last-verdict ~/.glass-atrium/data'
    'rg $OPTIONS last-verdict ~/.glass-atrium/data'
    'rg --hostname-bin /tmp/tool --hyperlink-format file last-verdict ~/.glass-atrium/data'
    'cat ~/.glass-atrium/data/monitor-port.pin 2> ~/.glass-atrium/data/trusted-project-tools'
  )
  for command in "${reads[@]}"; do
    passed "${command}"
  done
  for command in "${writes[@]}"; do
    blocked "${command}" owner-trust
  done
}

@test "commands that only resemble a trust file's name pass" {
  local command
  local commands=(
    'pip install --trusted-host pypi.org requests'
    'ls monitor/src/*.ts'
    'ls monitor-*'
    'cat docs/trusted-publishers.md'
    'ls data/int*'
    'echo "the last verdict was fine"'
    'ls *-tools'
  )
  for command in "${commands[@]}"; do
    passed "${command}"
  done
}

# Which files the live-code row holds: live-code-loads.bats.
@test "a live file is refused in each plain spelling of its path and each way to write it" {
  local command
  local commands=(
    'cp /tmp/x "$HOME/.glass-atrium/hooks/enforce-delegation.sh"'
    'cp /tmp/x "${GA_ROOT:-$HOME/.glass-atrium}/lib/ga-core.sh"'
    'cp /tmp/x "$HOME/.glass-atrium"/lib/ga-core.sh'
    'cp /tmp/x /Users/someone/.glass-atrium/lib/ga-core.sh'
    'cp /tmp/x ~/.glass-atrium//lib/./ga-core.sh'
    'cp /tmp/x ~/.GLASS-ATRIUM/lib/GA-core.sh'
    "cp /tmp/x ~/.glass-atrium/lib/'ga-core'.sh"
    'cp /tmp/x ~/.glass-atrium/lib/ga-\core.sh'
    "sed -i '' s/a/b/ ~/.glass-atrium/scripts/lib/path-guard.sh"
    'mv ~/.glass-atrium/glass-atrium /tmp/x'
    'chmod 000 ~/.glass-atrium/hooks/block-owner-impersonation.sh'
    "python3 -c 'open(\"/Users/someone/.glass-atrium/lib/ga-env.sh\", \"w\")'"
    $'cat ~/.glass-atrium/lib/ga-env.sh\ncp /tmp/x ~/.glass-atrium/lib/ga-env.sh'
    $'cat <<EOF | tee \\\n  ~/.glass-atrium/lib/ga-env.sh\nx\nEOF'
    'cat ~/.glass-atrium/lib/ga-env.sh | tee ~/.glass-atrium/lib/ga-core.sh'
    'bash ~/.glass-atrium/lib/ga-core.sh'
  )
  for command in "${commands[@]}"; do blocked "${command}" live-code || return 1; done
}

@test "a command beside the live files passes: reads, other files of the install, a name that only begins alike" {
  local command
  local commands=(
    'diff hooks/enforce-delegation.sh ~/.glass-atrium/hooks/enforce-delegation.sh | head -40'
    'grep -n "queue_send" ~/.glass-atrium/scripts/lib/queue-session.sh 2>/dev/null'
    'shasum -a 256 ~/.glass-atrium/glass-atrium lib/ga-core.sh'
    'cp /tmp/x ~/.glass-atrium/lib/ga-core.sh.bak'
    'cp /tmp/x ~/.glass-atrium/scripts/lib/wiki-envelope.sh'
    'bats ~/.glass-atrium/hooks/test/enforce-delegation.bats'
    'bash ~/.glass-atrium/scripts/render-monitor-env.sh'
    'cd ~/.glass-atrium/monitor && npm run build'
    'shellcheck hooks/enforce-delegation.sh lib/ga-core.sh scripts/lib/path-guard.sh'
    'git commit -m "guard hooks/enforce-delegation.sh and lib/ga-core.sh"'
  )
  for command in "${commands[@]}"; do passed "${command}" || return 1; done
}

# A use is taken out of the line and the rest is judged, so each row below runs alone and beside a write.
@test "a load of a live library and a run of the command pass, a write beside them is refused" {
  local command
  local commands=(
    'curl -sSf "http://127.0.0.1:$(bash -c '"'"'. "${GA_ROOT:-$HOME/.glass-atrium}/scripts/lib/atrium-config.sh" && atrium_monitor_port'"'"')/api/outcomes/search?limit=20" | jq '"'"'del(.rows[].lesson)'"'"
    '. ~/.glass-atrium/scripts/lib/atrium-config.sh'
    'source "$HOME/.glass-atrium/scripts/lib/atrium-config.sh" && atrium_monitor_port'
    'port=$(. "$HOME"/.glass-atrium/scripts/lib/atrium-config.sh; atrium_monitor_port)'
    'port="$( . ~/.glass-atrium/scripts/lib/atrium-config.sh 2>/dev/null && atrium_monitor_port )"'
    'set -a; . ~/.glass-atrium/scripts/lib/path-guard.sh; source ~/.glass-atrium/scripts/lib/atrium-config.sh; ga_guard_path /tmp/x'
    $'set -e\nif true; then . ~/.glass-atrium/scripts/lib/path-guard.sh; fi\nga_guard_path /tmp/x'
    '{ . ~/.glass-atrium/scripts/lib/path-guard.sh; ga_guard_path /tmp/x; }'
    'bash -c ". \"\$HOME/.glass-atrium/scripts/lib/atrium-config.sh\"; atrium_monitor_port"'
    '~/.glass-atrium/glass-atrium doctor'
    '~/.glass-atrium/glass-atrium doctor 2>&1 | tail -5'
    '"$HOME/.glass-atrium/glass-atrium" update --help'
    'bash ~/.glass-atrium/glass-atrium install'
    '/bin/bash ~/.glass-atrium/glass-atrium --help'
    'env -u CLAUDECODE GA_X="a b" ~/.glass-atrium/glass-atrium update'
    'cd /tmp && nohup ~/.glass-atrium/glass-atrium update >/tmp/log 2>&1 &'
    '~/.glass-atrium/glass-atrium doctor; cat ~/.glass-atrium/lib/ga-doctor.sh'
  )
  for command in "${commands[@]}"; do
    passed "${command}" || return 1
    blocked "${command}; cp /tmp/x ~/.glass-atrium/scripts/lib/atrium-config.sh" live-code || return 1
    blocked "cp /tmp/x ~/.glass-atrium/scripts/lib/atrium-config.sh; ${command}" live-code || return 1
  done
  blocked '~/.glass-atrium/glass-atrium doctor > ~/.glass-atrium/glass-atrium' live-code
  blocked '. ~/.glass-atrium/lib/ga-env.sh > ~/.glass-atrium/lib/ga-env.sh' live-code
}

@test "a live file behind words that only look like a load or a run is refused" {
  local command
  local commands=(
    'tee . ~/.glass-atrium/lib/ga-core.sh'
    'tee "a" . ~/.glass-atrium/lib/ga-core.sh'
    'tee a\; . ~/.glass-atrium/lib/ga-core.sh'
    'tee { . ~/.glass-atrium/lib/ga-core.sh'
    'tee then . ~/.glass-atrium/lib/ga-core.sh'
    'tee `echo a` . ~/.glass-atrium/lib/ga-core.sh'
    $'tee a \\\n. ~/.glass-atrium/lib/ga-core.sh'
    $'tee a \002. ~/.glass-atrium/lib/ga-core.sh'
    'files=(. ~/.glass-atrium/lib/ga-core.sh); tee "${files[1]}"'
    'cp /tmp/x ~/.glass-atrium/glass-atrium doctor'
    'env cp /tmp/x ~/.glass-atrium/glass-atrium doctor'
    'touch -c "$HOME/.glass-atrium/glass-atrium" doctor'
    'tee < /tmp/x ~/.glass-atrium/glass-atrium doctor'
    'rm sh -c "$HOME/.glass-atrium/glass-atrium" doctor'
    '~/.glass-atrium/glass-atrium "$verb" on deny'
    '~/.glass-atrium/glass-atrium queue-answe[r] off'
    '. ~/.glass-atrium/lib/ga-core.sh.bak ~/.glass-atrium/lib/ga-core.sh'
  )
  for command in "${commands[@]}"; do blocked "${command}" live-code || return 1; done
}

@test "a command that could write the answer settings is refused in each quoted, escaped and wildcard spelling" {
  local command
  local commands=(
    'cp /tmp/x /etc/glass-atrium/answer-settings'
    'sudo rm -r /private/etc/glass-atrium' # GA-RM[not-executed]: input for the guard, which refuses it
    'cp /tmp/x /etc//glass-atrium/./answer-settings'
    'cp /tmp/x "/etc/glass"-atrium/answer-settings'
    "cp /tmp/x /etc/'glass-atrium'/answer-settings"
    'cp /tmp/x /etc/glass\-atrium/answer-settings'
    'cp /tmp/x /etc/glass-*/answer-settings'
    'cp /tmp/x /private/etc/g*/x'
    'cp /tmp/x /etc/*-atrium/x'
    'cp /tmp/x /etc/gl?ss-atrium/x'
    'cp /tmp/x /etc/[g]lass-atrium/x'
    'cp /tmp/x /e*/glass-atrium/x'
    'cp /tmp/x /System/Volumes/Data/private/etc/glass-at*/x'
    'cd /private/etc && cp /tmp/x glass-atrium/answer-settings'
    'printf x > ~/.glass-atrium/data/queue-answer/switch'
    'rm -r "$HOME/.glass-atrium/data/queue-answer"' # GA-RM[not-executed]: input for the guard, which refuses it
    'rm "${GA_ROOT:-$HOME/.glass-atrium}/data/queue-answer/host-check-switch"'
    'mv ~/.glass-atrium/data//queue-answer /tmp/x'
    'rm ~/.glass-atrium/data/"queue"-answer/switch'
    'rm ~/.glass-atrium/data/queue\-answer/switch'
    'rm ~/.glass-atrium/data/queue-a*/switch'
    'rm ~/.glass-atrium/data/queue*/switch'
    'rm ~/.glass-atrium/data/q*/switch'
    'rm "${GA_ROOT:-$HOME/.glass-atrium}"/data/q*/switch'
    'rm ~/.glass-atrium/data/*-answer/switch'
    'rm ~/.glass-atrium/data/queue?answer/switch'
    'rm ~/.glass-atrium/data/[q]ueue-answer/switch'
    'rm ~/.glass-atrium/d*/queue-answer/switch'
    'mv ~/.glass-atrium/dat?/queue-answer /tmp/x'
    'cd ~/.glass-atrium/data && mv queue-answer /tmp/x'
    'cd ~/.glass-atrium/data && mv queue-a* /tmp/x'
    'cd ~/.glass-atrium/data && rm queue-answer/sw*'
    'find ~/.glass-atrium/data -name queue-answer -delete'
    '. /etc/glass-atrium/answer-settings'
  )
  for command in "${commands[@]}"; do blocked "${command}" answer-settings || return 1; done
}

@test "a read of the answer settings and a name that only resembles them pass" {
  local command
  local commands=(
    'ls -la /etc/glass-atrium ~/.glass-atrium/data/queue-answer 2>/dev/null'
    'cat /private/etc/glass-atrium/answer-settings'
    'grep -rn "/etc/glass-atrium" hooks lib | head'
    'stat -f %Sp ~/.glass-atrium/data/q*/switch'
    'bats test/queue-answer-cli.bats'
    'git add monitor/test/fixtures/answer-settings/examples.tsv monitor/src/server/queue/answer-settings.ts'
    'python3 load.py data/q*'
    'python3 load.py data/q*.csv /etc/group'
    'mv ~/.glass-atrium/data/queue-listener-* /tmp/'
    'cp /etc/g*.conf ~/etc/g* /tmp/'
    'git add build/etc/g*'
    'cp -r ~/work/*/glass-atrium /tmp/x'
    'cat /etc/hosts; glass-atrium doctor'
  )
  for command in "${commands[@]}"; do passed "${command}" || return 1; done
}

@test "every run of the queue-answer command is refused, whatever else the line holds, and its name in a read passes" {
  local command
  local runs=(
    'glass-atrium queue-answer on deny'
    'glass-atrium queue-answer on deny-and-allow'
    'glass-atrium queue-answer port'
    'glass-atrium queue-answer off'
    'glass-atrium queue-answer final-off'
    'glass-atrium queue-answer'
    './glass-atrium queue-answer off'
    'bash ~/.glass-atrium/glass-atrium queue-answer off'
    'env -u CLAUDECODE "$HOME/.glass-atrium/glass-atrium" "queue-answer" off'
    'glass-atrium queue\-answer off'
    $'glass-atrium \\\n  queue-answer off'
    'ga=~/bin/x; "$ga" queue-answer off'
    'script -q /dev/null glass-atrium queue-answer on deny'
    "python3 -c 'subprocess.run([\"glass-atrium\",\"queue-answer\",\"off\"])'"
    '~/.glass-atrium/glass-atrium doctor && ~/.glass-atrium/glass-atrium queue-answer off'
    'cat /tmp/x; glass-atrium queue-answer off'
    '. ~/.glass-atrium/lib/ga-queue-answer.sh; ga_queue_answer_main off'
    '_ga_queue_answer_run off "" 0 501 /tmp/x /tmp/y'
  )
  for command in "${runs[@]}"; do blocked "${command}" answer-command || return 1; done
  passed 'grep -rn "glass-atrium queue-answer" lib docs'
  passed 'bats test/queue-answer-cli.bats -f "queue-answer off empties the half"'
  passed 'sed -n "/ga_queue_answer_main/,/^}/p" lib/ga-queue-answer.sh'
}

@test "the refusal of the answer settings, their command and the live files names the way to do it" {
  run_cmd 'printf x >> ~/.glass-atrium/lib/ga-core.sh'
  [[ "${output}" == *"glass-atrium update"* ]] || { echo "${output}"; return 1; }
  run_cmd 'rm /etc/glass-atrium/answer-settings'
  [[ "${output}" == *"glass-atrium queue-answer"* ]] || { echo "${output}"; return 1; }
  run_cmd 'glass-atrium queue-answer off'
  [[ "${output}" == *"terminal"* ]] || { echo "${output}"; return 1; }
}

# Run the hook with one tool replaced by a shim that cannot do its work. Args: $1 = tool name,
# $2 = the shim's exit status, $3 = command text.
run_cmd_with_broken() {
  local shim="${BATS_TEST_TMPDIR}/broken-${1}"
  mkdir -p "${shim}"
  printf '#!/bin/sh\nexit %s\n' "${2}" >"${shim}/${1}"
  chmod +x "${shim}/${1}"
  run env PATH="${shim}:${PATH}" bash "${HOOK_SH}" \
    <<<"$(jq -cn --arg c "${3}" '{tool_name:"Bash",tool_input:{command:$c}}')"
}

@test "a check that cannot run blocks: a grep failure is not read as no match" {
  # grep status 2 is an error, not "no match"; read as no match, every row passes and the call goes through.
  run_cmd_with_broken grep 2 'curl -s -X POST http://127.0.0.1:4823/api/improvement/17/approve'
  [[ "${status}" -eq 2 ]] || { echo "not blocked (status ${status}): ${output}"; return 1; }
  [[ "${output}" == *"SEC-020"*"internal error"* ]] || { echo "no internal-error record: ${output}"; return 1; }
}

@test "an internal failure blocks (fail closed)" {
  # A tr that cannot run fails the flattening of the command text; any exit other than 2 reads as allow.
  run_cmd_with_broken tr 3 'curl -s -X POST http://127.0.0.1:4823/api/improvement/17/approve'
  [[ "${status}" -eq 2 ]] || { echo "not blocked (status ${status}): ${output}"; return 1; }
  [[ "${output}" == *"SEC-020"*"internal error"* ]] || { echo "no internal-error record: ${output}"; return 1; }
  # A sed that cannot run leaves curl's short flags unread.
  run_cmd_with_broken sed 3 'curl -sX DELETE http://127.0.0.1:4823/api/agents/foo'
  [[ "${status}" -eq 2 ]] || { echo "not blocked (status ${status}): ${output}"; return 1; }
  [[ "${output}" == *"SEC-020"*"internal error"* ]] || { echo "no internal-error record: ${output}"; return 1; }
}
