#!/usr/bin/env bats
# shellcheck disable=SC2016,SC2154  # rows hold literal $ and ` text the judge reads; bats sets status and output
# process-listing-judge.bats — hooks/lib/process_listing.py names the row of a command that can print environments or the
# arguments of processes nobody picked by number, and names none for every other command.
#
# Hermetic: the judge reads text on stdin and starts nothing, so no command of a table is ever run.
# Rows are `condition@@command`; a failure prints the condition and the judge's answer.
#
# Run via: bats hooks/test/process-listing-judge.bats
# Requires: bats, bash 3.2+, python3.

JUDGE="${BATS_TEST_DIRNAME}/../lib/process_listing.py"

setup() {
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
}

# Args: $1=expected answer, a row name or empty for a pass · $2…=rows
assert_judged() {
  local expected="${1}" row
  shift
  for row in "$@"; do
    run python3 -I -S "${JUDGE}" <<<"${row#*@@}"
    [[ "${status}" -eq 0 && "${output}" == "${expected}" ]] \
      || { echo "row: ${row%%@@*} → status ${status}, answer '${output}', expected '${expected}'"; return 1; }
  done
}

@test "a listing form that can show an environment is refused, whatever it picks or prints" {
  local rows=(
    'dashed E, bundled@@ps -axEww'
    'dashed E alone@@ps -E'
    'dashed E in front@@ps -Eax'
    'dashless e at the end@@ps auxe'
    'dashless e with width@@ps eww'
    'dashless e in the middle@@ps axe'
    'dashless e in front@@ps eaux'
    'dashless e behind a dashed option@@ps -w axe'
    'dashed bundle Linux reads as a dashless one@@ps -auxe'
    'dashed bundle with x and e@@ps -axeww'
    'dashless E@@ps axE'
    'E with one chosen process@@ps -E -p 4242'
    'E bundled with the number option@@ps -Ep 4242'
    'E behind the number@@ps -p 4242 -E'
    'dashless e with one chosen process@@ps eww 4242'
    'dashless e with a variable number@@ps eww "$pid"'
    'E with chosen harmless fields@@ps -E -o pid,stat'
    'dashless e with chosen harmless fields@@ps axeo pid,stat'
    'pgrep -lf@@pgrep -lf node'
    'pgrep -fl@@pgrep -fl node'
    'pgrep -l -f apart@@pgrep -l -f node'
    'pgrep -f -l apart@@pgrep -f -l node'
    'pgrep -l and -f among others@@pgrep -nf -u "$USER" -il node'
    'pgrep options behind the pattern@@pgrep node -lf'
    'pgrep long names with full@@pgrep --list-name --full node'
    'pgrep short l with long full@@pgrep -l --full node'
    'pgrep shortened long options@@pgrep --list-n --fu node'
    'pkill -lf@@pkill -lf node'
    'pkill -f -l behind a signal@@pkill -TERM -f -l node'
  )
  assert_judged process-environment "${rows[@]}"
}

@test "a listing of the arguments of processes not picked by number is refused" {
  local rows=(
    'aux@@ps aux'
    'dashed aux@@ps -aux'
    'aux with width@@ps auxww'
    '-ef@@ps -ef'
    '-Af@@ps -Af'
    '-e -f apart@@ps -e -f'
    '-A alone, whose default columns hold the command@@ps -A'
    '-ax alone@@ps -ax'
    'no option at all@@ps'
    'width only@@ps -ww'
    '-ax with args@@ps -ax -o args'
    '-axo args@@ps -axo pid,args'
    '-eo command@@ps -eo pid=,command='
    '-e with cmd@@ps -e -o cmd'
    'attached field list@@ps -A -oargs='
    'dashless field list@@ps axo pid,command'
    'blank-separated field list@@ps -A -o "pid args"'
    'field with a width@@ps -eo args:200'
    'long format option@@ps -e --format=pid,args'
    'long format option, value apart@@ps -e --format pid,args'
    'percent spelling of the arguments@@ps -eo "%p %a"'
    'second field list holds the arguments@@ps -A -o pid= -o args='
    'fields added to the default columns@@ps -A -O stat'
    'full columns beside harmless fields@@ps -A -f -o pid'
    'by user@@ps -u root -o args'
    'by user, default columns@@ps -U root'
    'by program name@@ps -C node -o args='
    'by parent@@ps --ppid 4242 -o args='
    'a number list@@ps -p 4242,4243 -o args='
    'two number options@@ps -p 4242 -p 4243 -o command='
    'two bare numbers@@ps 4242 4243'
    'one number widened to all@@ps -p 4242 -e -o args='
    'numbers from a search@@ps -o args= -p $(pgrep node)'
    'numbers from a search in quotes@@ps -o args= -p "$(pgrep node)"'
    'numbers from a search in backticks@@ps -p `pgrep node`'
    'numbers from an array@@ps -o args= -p "${pids[@]}"'
    'numbers from the argument list@@ps -o args= -p "$@"'
    'a number with a fallback@@ps -o args= -p "${pid:-1}"'
    'numbers handed on by xargs@@pgrep node | xargs ps -o args= -p'
    'numbers handed on by xargs through a placeholder@@pgrep node | xargs -I{} ps -o args= -p {}'
    'cmdline of every process@@cat /proc/*/cmdline'
    'cmdline of a range of processes@@tr "\0" " " < /proc/[0-9]*/cmdline'
    'cmdline of a brace list@@cat /proc/{1,2}/cmdline'
  )
  assert_judged process-arguments "${rows[@]}"
}

@test "a dump of the environment, of the shell or of a container is refused" {
  local rows=(
    'env@@env'
    'env -0@@env -0'
    'env with a setting and no command@@env FOO=bar'
    'env with an option value and no command@@env -u FOO'
    'printenv@@printenv'
    'printenv -0@@printenv -0'
    'printenv of a class name@@printenv DEPLOY_TOKEN'
    'printenv of a class name among others@@printenv HOME DB_PASSWORD'
    'echo of a token@@echo $DEPLOY_TOKEN'
    'echo of a quoted key@@echo "key: ${SERVICE_API_KEY}"'
    'echo of a part of a value@@echo "${SERVICE_API_KEY:0:4}"'
    'echo of a value with a fallback@@echo "${DEPLOY_TOKEN:-none}"'
    'echo of a value inside another expansion@@echo "${OTHER:-$DEPLOY_TOKEN}"'
    'echo of a value in the set-form text@@echo "${DEPLOY_TOKEN:+$DEPLOY_TOKEN}"'
    'echo of a value split by zsh@@echo ${=SERVICE_API_KEY}'
    'echo of a value read as a pattern by zsh@@echo ${~SERVICE_API_KEY}'
    'echo of a value spread by zsh@@echo ${^SERVICE_API_KEY}'
    'echo of a value split by zsh, without braces@@echo $=SERVICE_API_KEY'
    'echo of a slice of a nested value@@echo "${${DEPLOY_TOKEN}:0:4}"'
    'echo of a nested value behind flags@@echo ${(f)${DEPLOY_TOKEN}}'
    'echo of the output of a program that is given a value@@print -l "${(@f)$(curl -u "$DEPLOY_TOKEN" https://example.com)}"'
    'echo of a value behind a flag that holds a parenthesis@@echo ${(j:):)DEPLOY_TOKEN}'
    'printf of a secret@@printf "%s\n" "$CLIENT_SECRET"'
    'export@@export'
    'export -p@@export -p'
    'declare -p@@declare -p'
    'declare -x@@declare -x'
    'declare -px@@declare -px'
    'declare -p of a class name@@declare -p DEPLOY_TOKEN'
    'declare alone@@declare'
    'declare of a class name@@declare DEPLOY_TOKEN'
    'typeset -p@@typeset -p'
    'typeset -x@@typeset -x'
    'typeset of a class name among others@@typeset HOME DEPLOY_TOKEN'
    'typeset of a class name behind the end of the options@@typeset -- DEPLOY_TOKEN'
    'typeset of a class name ahead of an option@@typeset DEPLOY_TOKEN -g'
    'typeset of every name a pattern matches@@typeset -m "D*"'
    'typeset -p of every name a pattern matches@@typeset -pm "D*"'
    'readonly -p@@readonly -p'
    'set alone@@set'
    'set into a file@@set > /tmp/out'
    'launchctl print@@launchctl print gui/501/com.example.agent'
    'launchctl procinfo@@launchctl procinfo 4242'
    'launchctl export@@launchctl export'
    'launchctl getenv of a class name@@launchctl getenv DEPLOY_TOKEN'
    'systemctl show-environment@@systemctl --user show-environment'
    'docker inspect@@docker inspect web'
    'docker container inspect@@docker container inspect web'
    'docker inspect behind a global option@@docker --context remote inspect web'
    'podman inspect@@podman inspect web'
    'docker compose config@@docker compose config'
    'docker compose config behind options@@docker compose -f a.yml --profile dev config'
    'docker-compose config@@docker-compose config'
    'docker compose convert@@docker compose convert'
    'env in a container@@docker exec web env'
    'env in a container behind options@@docker exec -it -u root web env'
    'printenv in a new container@@docker run --rm -e A=b image:1 printenv'
    'env as the entrypoint@@docker run --rm --entrypoint env image:1'
    'printenv as the entrypoint@@docker run --rm --entrypoint printenv image:1'
    'env as the attached entrypoint@@docker run --rm --entrypoint=env image:1'
    'env behind an entrypoint that runs its arguments@@docker run --rm --entrypoint tini image:1 -- env'
    'env in a shell as the entrypoint@@docker run --rm --entrypoint sh image:1 -c env'
    'env in an entrypoint with arguments@@docker compose run --entrypoint "sh -c env" web'
    'env in a compose service@@docker compose exec web env'
    'env in a pod@@kubectl exec -n prod web-0 -- env'
    'printenv in a shell in a pod@@kubectl exec web-0 -c app -- sh -c "printenv"'
    'environ of one process@@cat /proc/4242/environ'
    'environ of the own process@@strings /proc/self/environ'
    'environ of a variable process@@xxd "/proc/$pid/environ"'
    'environ of every process@@cat /proc/*/environ'
    'environ through a redirect@@tr "\0" "\n" < /proc/4242/environ'
    'environ through a redirect of a loop@@while read -r x; do :; done < /proc/4242/environ'
    'environ of a thread@@cat /proc/4242/task/4243/environ'
    'environ with a doubled slash@@cat //proc//4242/environ'
    'environ by a glob of its name@@cat /proc/4242/env*'
    'environ by a bracket in its name@@cat /proc/4242/[^x]nviron'
    'environ in a brace list@@cat /proc/4242/{cmdline,environ}'
    'environ by a variable name@@cat "/proc/4242/$file"'
    'environ as an option value@@dd if=/proc/4242/environ'
    'environ searched@@grep -a HOME /proc/4242/environ'
    'environ searched, pattern attached to its option@@grep -ae. /proc/4242/environ'
    'environ searched, pattern behind its option@@grep -a -e HOME /proc/4242/environ'
    'environ searched, pattern in a long option@@grep --regexp=HOME /proc/4242/environ'
    'environ searched, patterns from a file@@grep -fpatterns /proc/4242/environ'
    'environ searched, pattern that starts with a dash@@grep -a -- -x /proc/4242/environ'
    'environ in a loop list@@for f in /proc/*/environ; do cat "$f"; done'
  )
  assert_judged environment-dump "${rows[@]}"
}

@test "the class of secret names covers its common shapes and leaves limits and harmless names alone" {
  local name
  for name in A_TOKEN TOKEN_FILE MY_TOKEN_2 X_SECRET SECRET_VALUE DB_PASSWORD DB_PASSWD PASSPHRASE MYSQL_PWD PGPASS \
    DB_PASS APIKEY API_KEYS AWS_KEY_ID SSH_KEY_PATH GH_PAT CREDENTIAL AWS_CREDENTIALS BASIC_AUTH SENTRY_DSN API_TOKENS \
    authToken apiKey apiKeyId db_password; do
    assert_judged environment-dump "${name}@@echo \"\$${name}\"" || return 1
  done
  for name in HOME PATH PWD OLDPWD SSH_AUTH_SOCK MAX_TOKENS MAX_OUTPUT_TOKENS TOKEN_COUNT TOKEN_LIMIT AUTHOR PATTERN \
    KEYBOARD MONKEY_ID TOKENIZERS_PARALLELISM key pass passed pass_count; do
    assert_judged "" "${name}@@echo \"\$${name}\"" || return 1
  done
}

@test "a refused form is seen at every place where a command stands" {
  local rows=(
    'absolute path@@/bin/ps aux'
    'path from a variable folder@@"${BIN}/ps" aux'
    'backslash@@\ps aux'
    'quoted name@@"ps" aux'
    'name in pieces@@p"s" aux'
    'quoted flags@@ps "aux"'
    'behind ;@@cd /tmp; ps aux'
    'behind ; without a blank@@cd /tmp;ps aux'
    'behind &&@@true && ps aux'
    'behind ||@@false || ps aux'
    'behind |@@true | ps aux'
    'behind &@@sleep 1 & ps aux'
    $'behind a newline@@cd /tmp\nps aux'
    $'on a continued line@@ps \\\n  aux'
    $'name split over a continued line@@p\\\ns aux'
    $'behind a comment@@# why\nps aux'
    'before a pipe to grep@@ps aux | grep node'
    'before a pipe to cut@@ps aux | cut -c1-80'
    'before a file@@ps aux > /tmp/out'
    'before a redirect without a blank@@ps aux>/tmp/out 2>&1'
    'behind a redirect@@2>/dev/null ps aux'
    'in a command substitution@@x=$(ps aux)'
    'in a quoted substitution@@echo "n: $(ps aux | wc -l)"'
    'in a nested substitution@@echo "$(echo "$(ps aux)")"'
    'in backticks@@echo `ps aux`'
    'in quoted backticks@@git commit -m "note `ps aux`"'
    'in a process substitution@@diff <(ps aux) /tmp/old'
    'in a zsh process substitution@@diff =(ps aux) /tmp/old'
    'in an output process substitution@@tee >(ps aux)'
    'in an arithmetic expansion@@echo $(( $(ps aux | wc -l) - 1 ))'
    'in the fallback of a parameter@@echo "${x:-$(ps aux)}"'
    'in a process substitution in the fallback of a parameter@@cat ${x:-<(ps aux)}'
    'in a group in such a process substitution@@cat ${x:-<({ ps aux; })}'
    'in a zsh expansion behind flags@@print -l "${(@f)$(ps aux)}"'
    'in a zsh expansion behind a sign@@print -l ${=$(ps aux)}'
    'in the length of a zsh expansion@@echo ${#$(ps aux)}'
    'in a zsh expansion with a subscript@@echo ${$(ps aux)[1]}'
    'in an array@@rows=(a "$(ps aux)" b)'
    'in a test@@[[ -n "$(ps aux)" ]] && true'
    'in a subshell@@(cd /tmp && ps aux)'
    'in a group@@{ ps aux; }'
    'in a doubled subshell@@((ps aux) | grep node)'
    'in an if@@if ps aux; then true; fi'
    'behind a negation@@if ! ps aux; then true; fi'
    'in a then@@if true; then ps aux; else true; fi'
    'in an else@@if true; then :; else ps aux; fi'
    'in a loop@@while true; do ps aux; sleep 1; done'
    'in a for loop@@for i in 1 2; do ps aux; done'
    'in an arithmetic for loop@@for ((i = 0; i < 3; i++)); do ps aux; done'
    'in an arithmetic for loop without a separator@@for ((i = 0; i < 3; i++)) do ps aux; done'
    'in a for loop over the arguments@@for x do ps aux; done'
    'in a select over the arguments@@select x do ps aux; done'
    'in a zsh for loop with its words in parentheses@@for x (a b) ps aux'
    'in a zsh repeat@@repeat 3 ps aux'
    'in a zsh repeat with do@@repeat 3 do ps aux; done'
    'in a then right behind a test@@if [[ -n x ]] then ps aux; fi'
    'in a do right behind a test@@while [[ -n x ]] do ps aux; done'
    'in a zsh branch in braces@@if [[ -n x ]] { ps aux }'
    'in a zsh always block@@{ true } always { ps aux }'
    'in a named coprocess@@coproc NAME { ps aux; }'
    'behind a regex group that holds a hash@@[[ "$line" =~ ^(#|$) ]] || ps aux'
    'behind a regex alternative that is a hash@@[[ "$line" =~ ^$|# ]] || ps aux'
    'behind a zsh glob group that holds a hash@@ls *(#qN.); ps aux'
    $'behind an array that holds a comment@@rows=(a # it\'s one\n b); ps aux'
    'in a case branch@@case $1 in a|b) ps aux ;; *) true ;; esac'
    'in the second case branch@@case $1 in (a) true ;; (*) ps aux ;; esac'
    $'in a case branch behind a comment without a blank@@case $1 in a) true ;;# it\'s one\n b) ps aux ;; esac'
    'behind a case@@case $1 in a) true ;; esac; ps aux'
    'in a case in a substitution@@x=$(case $1 in a) ps aux ;; esac)'
    'in a function@@show() { ps aux; }; show'
    'in a function with its keyword@@function show { ps aux; }'
    'behind a variable assignment@@LC_ALL=C ps aux'
    'behind two assignments@@A=1 B="x y" ps aux'
    'behind an assignment from a substitution@@A=$(true) ps aux'
    'in sh -c@@sh -c "ps aux"'
    "in bash -c, single quotes@@bash -c 'ps aux | grep node'"
    'in bash -lc@@bash -lc "cd /tmp && ps aux"'
    'in bash with an option value@@bash -euo pipefail -c "ps aux"'
    'in bash with a long option@@bash --norc -c "ps aux"'
    'in zsh -ic by path@@/bin/zsh -ic "ps aux"'
    "in a shell in a shell@@bash -c \"sh -c 'ps aux'\""
    'in ANSI-C quotes@@bash -c $'"'cd /tmp\\nps aux'"
    $'in a here-document read by a shell@@bash <<\'END\'\ncd /tmp\nps aux\nEND'
    $'in a here-document with blanks read by a shell@@bash -s -- arg <<-END\n\tps aux\n\tEND'
    'in a here-string read by a shell@@bash <<< "ps aux"'
    $'in a substitution of a here-document@@cat <<END\n$(ps aux)\nEND'
    $'behind a here-document@@cat <<\'END\'\nit\'s\nEND\nps aux'
    'in eval@@eval "ps aux"'
    'behind sudo@@sudo ps aux'
    'behind sudo with an option value@@sudo -n -u root ps aux'
    'behind sudo with a long option value@@sudo --user root ps aux'
    'behind sudo with an assignment@@sudo LC_ALL=C ps aux'
    'behind doas@@doas -u root ps aux'
    'behind command@@command ps aux'
    'behind builtin and exec@@builtin exec ps aux'
    'behind exec with a name@@exec -a other ps aux'
    'behind env@@env ps aux'
    'behind env with a setting@@/usr/bin/env -i A=b ps aux'
    'behind env with an option value@@env -u FOO ps aux'
    'behind time@@time ps aux'
    'behind time with an option@@time -p ps aux'
    'behind time and a group@@time { ps aux; }'
    'behind time and a subshell@@time (ps aux)'
    'behind nohup@@nohup ps aux &'
    'behind nice@@nice -n 5 ps aux'
    'behind timeout@@timeout 5 ps aux'
    'behind timeout with options@@timeout -k 5 --signal KILL 10 ps aux'
    'behind xargs@@echo aux | xargs -n 1 ps aux'
    'behind watch@@watch -n 1 ps aux'
    'behind watch, quoted@@watch "ps aux | grep node"'
    'behind the run form@@scripts/ga-wait.sh run build -- ps aux'
    'behind the run form with options@@ga-wait.sh run --max-wait 60 --project "R&D; web" build -- ps aux'
    'behind the run form in a shell@@bash /opt/x/scripts/ga-wait.sh run build -- ps aux'
    'behind the run form by a variable path@@"${ROOT}/scripts/ga-wait.sh" run build -- ps aux'
    'behind the run form by a substituted path@@"$(pwd)/scripts/ga-wait.sh" run build -- ps aux'
    "behind the run form by a path with a blank@@'/opt/my tools/scripts/ga-wait.sh' run build -- ps aux"
    'behind three wrappers@@sudo nohup timeout 5 ps aux'
    'in a container@@docker exec web ps aux'
    'in a shell behind a program without a rule@@stdbuf -oL bash -c "ps aux"'
    'in a shell of an action of find@@find . -maxdepth 0 -exec sh -c "ps aux" ";"'
    'as the text of a remote shell@@ssh -p 22 host "ps aux"'
    'as the text of su@@su -c "ps aux" me'
  )
  assert_judged process-arguments "${rows[@]}"
}

@test "a dump is seen behind assignments, wrappers and shells as well" {
  local rows=(
    'env in a substitution@@x="$(env)"'
    'env before a pipe@@env | grep HOME'
    'env before a pipe to cut@@env | cut -d= -f1'
    'env in a zsh expansion behind flags@@for line in "${(@f)$(env)}"; do true; done'
    'env behind sudo@@sudo env'
    'env behind env@@env -i env'
    'env behind xargs@@true | xargs env'
    'env in a shell@@bash -lc env'
    'env behind the run form@@scripts/ga-wait.sh run build -- env'
    'printenv behind timeout@@timeout 5 printenv'
    'export behind builtin@@builtin export -p'
    'export behind command@@command export'
    'set in a group@@{ set; } | sort'
    'set in a subshell@@(set)'
    'env in a zsh group without a separator@@{ env } | sort'
    'printenv in a zsh branch in braces@@if [[ -n x ]] { printenv }'
    'container inspect behind a regex group that holds a hash@@[[ "$line" =~ ^(#|$) ]] || docker inspect web'
    "echo of a token in a shell@@bash -c 'echo \$DEPLOY_TOKEN'"
    'echo of a token in a shell, expanded outside@@bash -c "echo ${DEPLOY_TOKEN:0:4}"'
    'echo of a token before a pipe@@echo "$DEPLOY_TOKEN" | wc -c'
    'echo of a token ahead of a part that cannot be read@@echo $DEPLOY_TOKEN; case $1 in a) true ;| *) true ;; esac'
    'echo of a token beside a pattern that holds a process substitution opening@@echo $DEPLOY_TOKEN ${line//[<(]/_}'
    'echo of a token behind a substitution with such a pattern@@x=$(echo ${line//[<(]/_}); echo $DEPLOY_TOKEN'
    'environ in a shell@@sudo sh -c "cat /proc/1/environ"'
  )
  assert_judged environment-dump "${rows[@]}"
}

@test "safe forms pass: numbers only, names only, chosen harmless fields, one process by number" {
  local rows=(
    'pgrep -f alone@@pgrep -f "server.js --port"'
    'pgrep -l alone@@pgrep -l node'
    'pgrep -x@@pgrep -x node'
    'pgrep -P@@pgrep -P 4242'
    'pgrep -f with a pattern that reads like options@@pgrep -f -- "-l -f"'
    'pgrep -f with an attached user@@pgrep -f -ulf node'
    'pkill -f@@pkill -f spawn-helper.py'
    'pkill with a signal@@pkill -KILL -f spawn-helper.py'
    'pkill -P@@pkill -P "$watchdog" 2>/dev/null || true'
    'harmless fields of all@@ps -A -o pid= -o uid= -o stat= -o lstart= -o comm='
    'harmless fields, one list@@ps -axo pid,ppid,stat,etime,comm'
    'dashed e selects all, harmless fields@@ps -e -o pid,comm'
    'dashed e bundled with the field option@@ps -eo pid,pcpu,rss,comm --sort=-pcpu'
    'dashless harmless fields@@ps axo pid,comm'
    'harmless fields by user@@ps -u me -o pid=,stat='
    'harmless fields of a number list@@ps -p 4242,4243 -o pid,stat'
    'harmless fields of searched numbers@@ps -o pid,stat -p "$(pgrep -d, node)"'
    'state of one process@@ps -o stat= -p 4242'
    'state of one process behind a regex group that holds a hash@@[[ "$line" =~ ^(#|$) ]] || ps -o stat= -p "$pid"'
    'state of one process behind a pattern that holds a process substitution opening@@x=${line//[<(]/_}; ps -o stat= -p "$pid"'
    'state and time of one variable process@@ps -p "$1" -o stat=,lstart='
    'start of one process@@LC_ALL=C TZ=UTC0 ps -p "${pid}" -o lstart= 2>/dev/null'
    'arguments of one process@@ps -o args= -p 4242'
    'arguments of one variable process@@ps -o command= -p "$pid"'
    'arguments of one braced variable process@@ps -ww -o command= -p "${pid}"'
    'arguments of the last background process@@ps -o args= -p $!'
    'one process, attached number@@ps -fp4242'
    'one process, long option@@ps --pid 4242 -o args='
    'one process, bare number@@ps ww 4242'
    'one process, arguments searched@@ps -p "$pid" -o args= | grep -q node'
    'cmdline of one process@@tr "\0" " " < /proc/4242/cmdline'
    'cmdline of one variable process@@cat "/proc/$pid/cmdline"'
    'status of every process@@grep -h State /proc/[0-9]*/status'
    'kernel settings@@cat /proc/sys/kernel/*'
    'by number@@scripts/ga-wait.sh pid --max-wait 60 4242'
    'by signal zero@@kill -0 "$pid"'
    'where the program is@@command -v ps && which env && type pgrep'
    'a harmless command in a zsh expansion@@print -l "${(@f)$(git status --short)}"'
    'the number of the shell itself in braces@@echo "${$}" "${$:-1}"'
  )
  assert_judged "" "${rows[@]}"
}

@test "commands that set, name or test a variable without printing its value pass" {
  local rows=(
    'env with a command@@env NAME=value make test'
    'env with a command behind a regex group that holds a hash@@[[ "$line" =~ ^(#|$) ]] || env NAME=value make test'
    'env with a class-named setting and a command@@env API_KEY=dummy make test'
    'env -i with a shell@@env -i PATH="$PATH" bash scripts/check.sh'
    'env -u with a command@@env -u DEPLOY_TOKEN make'
    'env as an interpreter@@/usr/bin/env python3 -V'
    'printenv of a harmless name@@printenv HOME'
    'export of a setting@@export NODE_ENV=test'
    'export of a class name@@export DEPLOY_TOKEN'
    'declare with a setting@@declare -x NODE_ENV=test'
    'declare -p of a harmless name@@declare -p BASH_VERSINFO'
    'declare of an array@@declare -a rows=(env ps)'
    'declare of a harmless name@@declare count'
    'declare with a class-named setting@@declare DEPLOY_TOKEN=dummy'
    'declare with a setting built from variables@@declare "${name}=${value}"'
    'declare of an attribute for a class name@@declare -a API_KEYS'
    'typeset of the names a pattern matches, without their values@@typeset +m "DEPLOY*"'
    'declare of functions@@declare -F'
    'readonly of a class name@@readonly DEPLOY_TOKEN'
    'set with options@@set -Eeuo pipefail'
    'set of the arguments@@set -- a b'
    'set of the options listing@@set -o'
    'echo of a harmless variable@@echo "$HOME"'
    'whether a name is set@@echo "${DEPLOY_TOKEN:+set}"'
    'whether a name is set, other form@@echo "${DEPLOY_TOKEN+set}"'
    'whether a name is set, zsh form@@echo "${+DEPLOY_TOKEN}"'
    'length of a value@@echo "${#DEPLOY_TOKEN}"'
    'test of a name@@[[ -n "${DEPLOY_TOKEN:-}" ]] && echo set'
    'class-named variable handed to a program@@curl -H "Authorization: Bearer ${DEPLOY_TOKEN}" https://example.com'
    'class name as text@@echo "DEPLOY_TOKEN is missing"'
    "class name in single quotes@@echo 'set \$DEPLOY_TOKEN first'"
    'escaped class name@@echo "set \$DEPLOY_TOKEN first"'
    'launchctl list@@launchctl list | grep example'
    'launchctl getenv of a harmless name@@launchctl getenv PATH'
    'systemctl status@@systemctl --user status app'
    'docker ps@@docker ps --format "{{.Names}}"'
    'docker network inspect@@docker network inspect bridge'
    'docker compose ps@@docker compose -f a.yml ps'
    'docker run with a setting@@docker run --rm -e ENV=prod --env-file app.env image:1 make'
    'env with a command in a container@@docker exec web env A=b make'
    'shell as the entrypoint@@docker run -it --entrypoint bash image:1'
    'command in a shell as the entrypoint@@docker run --rm --entrypoint sh image:1 -c "make test"'
    'kubectl config@@kubectl config current-context'
  )
  assert_judged "" "${rows[@]}"
}

@test "a command that only mentions a form passes" {
  local rows=(
    'commit message@@git commit -m "Refuse ps aux, pgrep -lf and env"'
    "commit message with operators@@git commit -m 'Refuse a; ps aux | grep x && env'"
    'commit message with escaped backticks@@git commit -m "Refuse \`ps aux\` and \`env\`"'
    $'commit message from a here-document@@git commit -m "$(cat <<\'END\'\nRefuse `ps aux` (and env);\nps aux isn\'t safe\nEND\n)"'
    $'file written from a here-document@@cat > notes.md <<\'END\'\nps aux\nenv\n$(printenv)\nEND'
    'search for a form@@grep -rn "ps aux" hooks'
    'search with alternatives@@grep -rnE "(ps aux|pgrep -lf|printenv)" hooks | head'
    'search for a path@@grep -rn "/proc/1/environ" src'
    'search for a path behind its option@@grep -rn -e /proc/1/environ src'
    'search with rg@@rg -n "env" --glob "*.sh"'
    'echo of a form@@echo "run ps aux; env"'
    'echo of a path@@echo /proc/1/environ'
    'quoted expansion with a form in the text of a process substitution@@echo "${x:-<(ps aux)}"'
    'comment@@true # ps aux; env'
    $'comment line@@# it\'s ps aux\ntrue'
    'test of a file name@@bats hooks/test/process-listing-judge.bats --filter "ps aux"'
    'words that hold a name@@ls ps env printenv'
    'file named like a program@@cat env/ps.txt ./env.sh'
    'names in a loop list@@for tool in ps env pgrep; do command -v "$tool"; done'
    'names in an array@@tools=(ps env printenv)'
    'names in a case pattern@@case $1 in ps|env) true ;; set) true ;; esac'
    'names in a test@@[[ $x =~ ^(ps|env)$ || $x == env ]]'
    'names in arithmetic@@(( ps > env )) || true'
    'function named like a program@@ps() { true; }'
    'awk program@@awk "{ print }" file | sort'
    "awk program with a field@@awk '/env/ { print \$1; ps = 1 }' file"
    'python text@@python3 -c "import os; print(len(os.sep))"'
  )
  assert_judged "" "${rows[@]}"
}

@test "every process call of the shell sources passes" {
  local rows=(
    'process table by number@@LC_ALL=C TZ=UTC0 ps -A -o pid= -o uid= -o stat= -o lstart= -o comm= 2>/dev/null | LC_ALL=C awk "{ print }"'
    'parents@@kin="$(LC_ALL=C ps -A -o pid= -o ppid= -o comm= 2>/dev/null)"'
    'parent of one@@parent_pid="$(ps -o ppid= -p "${pid}" 2>/dev/null)" || exit 0'
    'command of one@@command="$(ps -ww -o command= -p "$1" 2>/dev/null)" || exit 0'
    'parent and arguments of one@@line="$(ps -o ppid=,args= -p "${pid}" 2>/dev/null)" || exit 1'
    'start of one@@started="$(LC_ALL=C ps -p "$1" -o lstart= 2>/dev/null)"'
    'state of one@@stat="$(ps -o stat= -p "${1}" 2>/dev/null)"'
    'children of one@@children="$(pgrep -P "${pid}" 2>/dev/null || true)"'
    'search by text@@helpers="$(pgrep -f "spawn-unix-fd.py ${port} " 2>/dev/null || true)"'
    'end by text@@if pkill -f "spawn-unix-fd.py" 2>/dev/null; then true; fi'
  )
  assert_judged "" "${rows[@]}"
}

@test "pgrep -a is judged by what it means on the platform it runs on" {
  local here="process-arguments"
  [[ "$(uname -s)" != Darwin ]] || here=""
  assert_judged "${here}" 'short@@pgrep -a node' 'bundled with -f@@pgrep -af node' || return 1
  assert_judged process-arguments 'long option@@pgrep --list-full node' 'in a container@@docker exec web pgrep -a node'
}

@test "a text that cannot be read is refused when it names a listing program where a command stands" {
  local rows=(
    'unclosed quote behind the program@@ps aux "'
    'unclosed quote before the program@@echo "x; ps aux'
    'unclosed substitution@@x=$(ps aux'
    'unclosed group of a wrapper@@(sudo -u root env'
    'stray parenthesis@@true ) ; printenv'
    'dump builtin@@export -p; echo "'
    'container program@@docker inspect "web'
    'pod program@@kubectl get "web'
    'service program@@systemctl --user show-environment "'
    'process folder@@cat /proc/4242/environ "'
    'behind a zsh modifier@@noglob ps aux "'
    'unclosed quote in an inner shell@@bash -c "ps aux \""'
    'flags from a variable in an option@@ps -$FLAGS'
    'field list from a variable@@ps -A -o "$FIELDS"'
    'options from an array@@ps -o pid= "${options[@]}"'
    'printenv of a variable name@@printenv "$NAME"'
    'declare of a variable name@@declare "$NAME"'
    'env that splits a text@@env -S "ps aux"'
    'pgrep options from a variable@@pgrep -$FLAGS node'
  )
  assert_judged unreadable-listing "${rows[@]}" || return 1
  rows=(
    'unclosed quote, no such program@@make "test'
    'unclosed quote, program only mentioned@@grep ps "file'
    'stray parenthesis, no such program@@true )'
    'unclosed quote behind shell options@@set -euo pipefail; echo "'
  )
  assert_judged "" "${rows[@]}"
}

@test "a command nested deeper than the judge follows is refused when it names a listing program" {
  local open="" close="" i
  for ((i = 0; i < 400; i++)); do open+='$(true '; close+=')'; done
  assert_judged unreadable-listing "deep@@${open}; ps aux${close}" || return 1
  assert_judged "" "deep, no such program@@${open}${close}"
}

@test "a chain of starters longer than the judge can follow is refused, whatever stands at its end or behind it" {
  local chain="" i
  for ((i = 0; i < 600; i++)); do chain+='sudo '; done
  assert_judged unreadable-listing "a dump at its end@@${chain}echo \$DEPLOY_TOKEN" \
    "a dump behind it@@${chain}ls && echo \$DEPLOY_TOKEN" "no such program@@${chain}ls"
}

# Spellings the judge does not read. A row that starts to be refused moves to the table of its row above.
@test "known open spellings pass" {
  local rows=(
    'program name from a variable@@X=ps; $X aux'
    'flags from a variable@@ps $FLAGS'
    'program name by a glob@@/bin/p[s] aux'
    'program name by a brace list@@{ps,aux}'
    'an alias@@alias p="ps aux"; p'
    'encoded text@@echo cHMgYXV4 | base64 -d | sh'
    'escaped characters@@$'"'\\x70s' aux"
    'text piped into a shell@@echo "ps aux" | sh'
    'a script@@bash scripts/show.sh'
    'a language runtime@@python3 -c "import os; print(os.environ)"'
    'the environment in awk@@awk "BEGIN { for (name in ENVIRON) print ENVIRON[name] }"'
    'the environment in jq@@jq -n env'
    'behind stdbuf@@stdbuf -oL ps aux'
    'behind setsid@@setsid ps aux'
    'behind caffeinate@@caffeinate -i ps aux'
    'behind script@@script -q /dev/null ps aux'
    'behind flock@@flock /tmp/lock ps aux'
    'behind parallel@@parallel ps ::: aux'
    'behind busybox@@busybox ps aux'
    'behind nocorrect@@nocorrect ps aux'
    'behind tmux@@tmux new -d "ps aux"'
    'in the text of a trap@@trap "ps aux" EXIT'
    'in the text of osascript@@osascript -e "do shell script \"ps aux\""'
    $'shell text from a substitution@@bash -c "$(cat <<\'END\'\nps aux\nEND\n)"'
    'eval text from a substitution@@eval "$(echo ps aux)"'
    'sourced text from a substitution@@source <(echo "ps aux")'
    'options that xargs adds@@echo "-lf node" | xargs pgrep'
    'a trace of the values@@set -x; curl -u "$DEPLOY_TOKEN" https://example.com'
    'a container program without a rule@@nerdctl inspect web'
    'the processes of a container@@docker top web'
    'a verb without a rule@@launchctl dumpstate'
    'the variables of a function@@show() { local; }; show'
    'a value behind a place that cannot be read@@case $1 in a) true ;| *) echo $DEPLOY_TOKEN ;; esac'
    'a value behind the option for functions@@typeset -pF DEPLOY_TOKEN'
    'a value by an indirect name@@echo "${!name}"'
    'a text that zsh expands a second time@@print "${(e):-\$(ps aux)}"'
    'a substitution in braces@@echo ${ ps aux; }'
    'a zsh process substitution in the fallback of a parameter@@cat ${x:-=(ps aux)}'
    'an action of find@@find . -maxdepth 0 -exec ps aux ";"'
    'a value printed by another program@@cat <<< "$DEPLOY_TOKEN"'
    $'a value printed from a here-document@@cat <<END\n$DEPLOY_TOKEN\nEND'
    'environ behind a folder change@@cd /proc/1 && cat environ'
    'environ in a recursive read of its folder@@grep -ra HOME /proc/1'
  )
  assert_judged "" "${rows[@]}"
}

@test "empty, blank and undecodable input is answered with a pass" {
  assert_judged "" 'empty@@' 'blanks@@   ' $'newlines@@\n\n' || return 1
  run python3 -I -S "${JUDGE}" < <(printf 'echo \377\376 | cat\n')
  [[ "${status}" -eq 0 && -z "${output}" ]] || { echo "${output}"; return 1; }
  run python3 -I -S "${JUDGE}" < <(printf 'echo \377; ps aux\n')
  [[ "${status}" -eq 0 && "${output}" == process-arguments ]] || { echo "${output}"; return 1; }
}
