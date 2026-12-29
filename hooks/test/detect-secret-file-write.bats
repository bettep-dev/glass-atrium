#!/usr/bin/env bats
# detect-secret-file-write.sh — envelope-driven smoke (plan clauded-docs/284 T5).
#
# PostToolUse(Bash) credential-content TRIPWIRE — the one security-six hook with
# NO block channel: PostToolUse runs AFTER the write, so the hook ALWAYS exits 0
# and the violating outcome is the SEC-017 stderr ALERT (path + pattern-type
# label, NEVER the value), not an exit-2 block. The plan AC's "blocking outcome"
# therefore realizes here as the deny-decision ALERT emission; the benign AC is
# silence within the same always-0 exit contract.
#
# Run via: bats hooks/test/detect-secret-file-write.bats
# Requires: bats (brew install bats-core), bash 3.2+, python3 (hook input parsing).
#
# Hermetic strategy: the content scan reads only files named on the command
# string — every path points into a mktemp sandbox pre-seeded to simulate the
# post-write state. The credential fixture is SYNTHETIC and RUNTIME-ASSEMBLED
# so no secret-shaped literal sits in this file (it would trip the PreToolUse
# secret gate on the test file's own write).

HOOK_SH="${BATS_TEST_DIRNAME}/../detect-secret-file-write.sh"
# shellcheck source-path=SCRIPTDIR source=../../scripts/lib/path-guard.sh
source "${BATS_TEST_DIRNAME}/../../scripts/lib/path-guard.sh"

setup() {
  [[ -f "${HOOK_SH}" ]] || skip "hook not found: ${HOOK_SH}"
  command -v python3 >/dev/null 2>&1 || skip "python3 required"
  SANDBOX="$(mktemp -d -t ga-secdetect-bats.XXXXXX)"
  AWS_FIXTURE="AKIA""ABCDEFGHIJKLMNOP"
  mkdir -p "${SANDBOX}/home" "${SANDBOX}/other" "${SANDBOX}/proj/app/conf" "${SANDBOX}/proj/conf" \
    "${SANDBOX}/proj/docs" "${SANDBOX}/proj/src" "${SANDBOX}/proj/pkg/"{1..40}/src
}

teardown() {
  if ga_guard_path "${SANDBOX:-}"; then rm -rf -- "${SANDBOX:?}"; fi
}

# Run the hook with an envelope on stdin. Args: $1=input JSON.
run_hook() {
  run bash "${HOOK_SH}" <<<"${1}"
}

@test "violating: credential content behind a .env write channel → SEC-017 alert, exit 0" {
  printf '%s\n' "${AWS_FIXTURE}" >"${SANDBOX}/leak.env"
  run_hook "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"echo x > ${SANDBOX}/leak.env\"}}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ "${output}" == *"SEC-017"* ]] || return 1
  # SECURITY invariant: the alert names path + pattern TYPE only — never the value.
  [[ "${output}" != *"${AWS_FIXTURE}"* ]] || return 1
}

# ~160 KiB of JSON-escaped lines → a multi-write writer, which races a reader that stops at a line-1
# match at any size; a writer left with a write dies of SIGPIPE, which pipefail reports as "no match".
pipe_overflow_padding() {
  seq -f 'padding line %05g of an ordinary build log' 1 4000 | awk '{ printf "%s\\n", $0 }'
}

@test "violating: a .env write on line 1 of a command larger than the pipe buffer still raises the credential-content alert" {
  local padding
  padding="$(pipe_overflow_padding)"
  printf '%s\n' "${AWS_FIXTURE}" >"${SANDBOX}/leak.env"
  run_hook "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"echo x > ${SANDBOX}/leak.env\\n${padding}\"}}"
  [[ "${status}" -eq 0 ]] || { echo "${output}"; return 1; }
  [[ "${output}" == *"SEC-017"* ]] || { echo "${output}"; return 1; }
}

@test "benign content: credential-free .env write → silent, exit 0" {
  printf 'FOO=bar\n' >"${SANDBOX}/clean.env"
  run_hook "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"echo x > ${SANDBOX}/clean.env\"}}"
  [[ "${status}" -eq 0 ]] || return 1
  [[ -z "${output}" ]] || return 1
}

# Run the hook on command $1 as a call made in ${SANDBOX}/proj, with ${SANDBOX}/home as the home folder.
# Args: $1 = command, $2 = error output of the command, $3 = the hook's own folder below the sandbox
run_hook_in_proj() {
  local envelope
  envelope="$(python3 -Ic 'import json, sys
print(json.dumps({"tool_name": "Bash", "cwd": sys.argv[1], "tool_input": {"command": sys.stdin.read()},
    "tool_response": {"stdout": "", "stderr": sys.argv[2]}}))' \
    "${SANDBOX}/proj" "${2:-}" <<<"${1}")"
  run env HOME="${SANDBOX}/home" GA_DATA_ROOT="${SANDBOX}/home/.glass-atrium" \
    bash -c 'cd -- "$1" && exec bash "$2"' _ "${SANDBOX}/${3:-proj}" "${HOOK_SH}" <<<"${envelope}"
}

# The same run while a credential stands in one file and a newer harmless file elsewhere has its name.
# Args: $1 = file with the credential, $2 = harmless file, both below the sandbox, then those of run_hook_in_proj
run_hook_beside_namesake() {
  printf '%s\n' "${AWS_FIXTURE}" >"${SANDBOX}/${1}"
  touch -t 202001010000 "${SANDBOX}/${1}"
  printf 'FOO=bar\n' >"${SANDBOX}/${2}"
  run_hook_in_proj "${@:3}"
  mv -- "${SANDBOX}/${1}" "${SANDBOX}/found"
  mv -- "${SANDBOX}/${2}" "${SANDBOX}/found"
}

@test "violating: credential content raises the alert under every spelling of the written file's path" {
  local row name file command proj="${SANDBOX}/proj" other="${SANDBOX}/other"
  # name # written file, below the sandbox # command that writes it
  local folder_rows=() rows=(
    "redirect glued to the path#proj/leak.env#echo x >${proj}/leak.env"
    "append glued to the word before it#proj/leak.env#echo x>>${proj}/leak.env"
    "error-stream redirect#proj/leak.env#make 2>${proj}/leak.env"
    "clobbering redirect#proj/leak.env#echo x >|${proj}/leak.env"
    "quoted path#proj/leak.env#echo x > \"${proj}/leak.env\""
    "quoted path glued to its redirect#proj/leak.env#echo x >'${proj}/leak.env'"
    "first of two writes with no space between them#proj/leak.env#:>${proj}/leak.env;:>${proj}/none.env"
    "output operand#proj/leak.env#echo x | dd of=${proj}/leak.env"
    "copy destination in double quotes#proj/leak.env#cp x \"${proj}/leak.env\""
    "move destination in single quotes#proj/leak.env#mv x '${proj}/leak.env'"
    "in-place edit of a quoted path after an empty argument#proj/leak.env#sed -i \"\" s/a/b/ \"${proj}/leak.env\""
    "copy destination after a line break#proj/leak.env#cp x \\"$'\n'"  leak.env"
    "install destination after a line break#proj/leak.env#install -m 600 x \\"$'\n'"  leak.env"
    "quoted copy destination below a comment that ends in a backslash#proj/leak.env## x\\"$'\n'"cp x 'leak.env'"
    "after a cd below a comment that ends in a backslash#other/leak.env## x\\"$'\n'"cd ${other} && cp x leak.env"
    "copy source named cd#proj/leak.env#cp cd ${proj}/leak.env"
    "copy source named cd before a relative destination#proj/leak.env#cp cd leak.env"
    "inline open call#proj/leak.env#python3 -c \"open('${proj}/leak.env','w').write(k)\""
    "tilde#home/leak.env#cp x ~/leak.env"
    "tilde glued to its redirect#home/leak.env#echo x >~/leak.env"
    "file in the payload folder#proj/leak.env#echo x > leak.env"
    "file below the payload folder#proj/app/leak.env#echo x > ./app/leak.env"
  )
  folder_rows=(
    "after a cd to an absolute folder#other/leak.env#cd ${other} && echo x > leak.env"
    "after a cd to a relative folder#proj/app/leak.env#cd app && echo x > leak.env"
    "after a cd to a sibling folder#other/leak.env#cd ../other; echo x > leak.env"
    "after a cd to the home folder#home/leak.env#cd ~ && echo x > leak.env"
    "after a cd with a flag and a quoted folder#other/leak.env#cd -P \"${other}\"&&echo x >leak.env"
    "after a cd on an earlier line#other/leak.env#cd ${other}"$'\n'"echo x > leak.env"
    "after two cd steps#proj/app/conf/leak.env#cd app && cd conf && echo x > leak.env"
    "after a cd that a closed subshell took back#proj/docs/leak.env#(cd app && ls); (cd docs && echo x > leak.env)"
    "after a cd to a name that a closed subshell's folder holds too#proj/conf/leak.env#(cd app && ls); cd conf && echo x > leak.env"
    "back in an earlier folder after two closed subshells#proj/app/leak.env#cd app; (cd conf && ls); (cd ../docs && ls); echo x > leak.env"
    "after a cd to the last of forty folders#proj/pkg/40/leak.env#cd pkg; cd 1; $(printf 'cd ../%d; ' {2..40})echo x > leak.env"
    "after a cd to a name that the last of forty folders shares with the rest#proj/pkg/40/src/leak.env#cd pkg; cd 1; $(printf 'cd ../%d; ' {2..40})cd src; echo x > leak.env"
    "back in an earlier folder after forty subshells in one other#proj/app/leak.env#cd app; $(printf '(cd ../docs && ls %d); ' {1..40})echo x > leak.env"
    "back in the payload folder after forty subshells#proj/leak.env#$(printf '(cd pkg/%d && ls); ' {1..40})echo x > leak.env"
    "folder on the line after its cd#proj/app/leak.env#cd \\"$'\n'"  app && echo x > leak.env"
    "redirect of a command that can write its last word too#proj/app/leak.env#cd app && sed s/a/b/ x > leak.env"
    "copy destination after a cd and a line break#proj/app/leak.env#cd app && cp x \\"$'\n'"  leak.env"
    "install destination after a line break behind the cd#other/leak.env#cd ${other} && \\"$'\n'"  install x \\"$'\n'"  leak.env"
    "moved out of its folder by a later step#proj/leak.env#cd app && echo x > leak.env && mv leak.env .."
    "after a cd in a nested shell#other/leak.env#bash -c \"cd ${other} && echo x > leak.env\""
    "copy destination at the end of a subshell#proj/app/leak.env#(cd app && cp x leak.env)"
    "copy destination at the end of a nested shell#proj/app/leak.env#bash -c \"cd app && cp x leak.env\""
  )
  # each again behind a compound command, after which the text does not settle the folder
  for row in "${folder_rows[@]}"; do
    rows+=("${row}" "folder not settled, ${row%#*}#{ :; }; ${row##*#}")
  done
  for row in "${rows[@]}"; do
    IFS='#' read -r -d '' name file command <<<"${row}" || true
    printf '%s\n' "${AWS_FIXTURE}" >"${SANDBOX}/${file}"
    run_hook_in_proj "${command}"
    [[ "${status}" -eq 0 && "${output}" == *"SEC-017"* && "${output}" != *"${AWS_FIXTURE}"* ]] || {
      echo "${name}: status ${status}, output: ${output}"
      return 1
    }
    mv -- "${SANDBOX}/${file}" "${SANDBOX}/found"
  done
}

@test "violating: a home-folder word beside the written file does not hide it when HOME is unset, with or without a data root" {
  local data_root
  printf '%s\n' "${AWS_FIXTURE}" >"${SANDBOX}/leak.env"
  for data_root in "GA_DATA_ROOT=${SANDBOX}" -uGA_DATA_ROOT; do
    run env -u HOME "${data_root}" bash "${HOOK_SH}" \
      <<<"{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"cp ~/ga-secdetect-absent.env '${SANDBOX}/leak.env'\"}}"
    [[ "${status}" -eq 0 && "${output}" == *"SEC-017"* ]] || {
      echo "${data_root}: status ${status}, output: ${output}"
      return 1
    }
  done
}

@test "benign content: a credential in a file of the written name stays silent when its folder is not the one the write stands in" {
  local row name written other command
  # name # written file, harmless # file of the same name elsewhere, with a credential # command
  local rows=(
    "folder left by a cd#proj/app/leak.env#proj/leak.env#cd app && echo x > leak.env"
    "folder left by a cd to an absolute folder#other/leak.env#proj/leak.env#cd ${SANDBOX}/other; echo x > leak.env"
    "folder left by a cd on an earlier line#proj/app/leak.env#proj/leak.env#cd app"$'\n'"echo x > leak.env"
    "folder left by a cd before a line break#proj/app/leak.env#proj/leak.env#cd app && \\"$'\n'"  echo x > leak.env"
    "folder left by the second of two cd steps#proj/app/conf/leak.env#proj/app/leak.env#cd app; cd conf; echo x > leak.env"
    "folder left by a cd after another command#proj/app/leak.env#proj/leak.env#mkdir -p app && cd app && echo x > leak.env"
    "folder of a closed subshell#proj/leak.env#proj/app/leak.env#(cd app && ls); echo x > leak.env"
    "folder of a closed subshell beside another#proj/docs/leak.env#proj/app/leak.env#(cd app && ls); (cd docs && echo x > leak.env)"
    "folder entered only after the write#proj/leak.env#other/leak.env#echo x > leak.env && cd ${SANDBOX}/other"
    "folder entered only after the write, with the folder not settled#proj/leak.env#other/leak.env#{ :; }; echo x > leak.env && cd ${SANDBOX}/other"
    "folder never entered, with a cd that fits only one of the folders entered#proj/docs/leak.env#other/leak.env#{ :; }; (cd app && ls); (cd docs && echo x > leak.env)"
    "folder left by a cd below an open list#proj/app/leak.env#proj/leak.env#ls && # app"$'\n'"cd app && echo x > leak.env"
    "folder left before a clobbering redirect#proj/app/leak.env#proj/leak.env#cd app && echo x >|leak.env"
    "folder left before quoted operators#proj/app/leak.env#proj/leak.env#cd app && echo 'a; b || (c' && echo x > leak.env"
    "folder left before a quoted variable, a hidden error stream and a comment#proj/app/leak.env#proj/leak.env#cd app && printf '%s' \"K=\${V}\" 2>/dev/null > \"leak.env\" # mv x .."
  )
  for row in "${rows[@]}"; do
    IFS='#' read -r -d '' name written other command <<<"${row}" || true
    run_hook_beside_namesake "${other}" "${written}" "${command}"
    [[ "${status}" -eq 0 && -z "${output}" ]] || {
      echo "${name}: status ${status}, output: ${output}"
      return 1
    }
  done
}

@test "violating: a harmless file of the written name does not hide the written one where the text does not settle its folder" {
  local row name written other stderr command
  # name # written file, with a credential # harmless file of the same name # error output # command
  local rows=(
    "cd after ||#proj/leak.env#proj/app/leak.env##ls || cd app; echo x > leak.env"
    "write after || behind a cd#proj/leak.env#proj/app/leak.env##cd app && make || echo x > leak.env"
    "cd that ran only after another command#proj/leak.env#proj/app/leak.env##cat x && cd app; echo x > leak.env"
    "cd in a pipeline#proj/leak.env#proj/app/leak.env##cd app | cat; echo x > leak.env"
    "cd at the end of a pipeline#proj/leak.env#proj/app/leak.env##ls | cd app; echo x > leak.env"
    "cd in the background#proj/leak.env#proj/app/leak.env##cd app & echo x > leak.env"
    "cd in a background list#proj/leak.env#proj/app/leak.env##cd app && ls & echo x > leak.env"
    "cd in a nested shell#proj/leak.env#proj/app/leak.env##bash -c 'cd app'; echo x > leak.env"
    "cd in a here-document#proj/leak.env#proj/app/leak.env##bash <<EOF"$'\n'"cd app"$'\n'"EOF"$'\n'"echo x > leak.env"
    "cd in a function#proj/leak.env#proj/app/leak.env##f() { cd app; }; echo x > leak.env"
    "cd in a branch#proj/leak.env#proj/app/leak.env##if false; then"$'\n'"cd app"$'\n'"fi; echo x > leak.env"
    "cd that ran only after a command on the line above#proj/leak.env#proj/app/leak.env##cat x && # app"$'\n'"cd app; echo x > leak.env"
    "cd in a branch below an open list#proj/leak.env#proj/app/leak.env##ls && # app"$'\n'"if false; then"$'\n'"cd app"$'\n'"fi; echo x > leak.env"
    "cd in a comment#proj/leak.env#proj/app/leak.env##ls # x; cd app"$'\n'"echo x > leak.env"
    "cd in quotes inside quotes#proj/leak.env#proj/app/leak.env##echo \"\$(echo \";cd app;\")\"; echo x > leak.env"
    "cd taken back by cd -#proj/leak.env#proj/app/leak.env##cd app; cd -; echo x > leak.env"
    "cd taken back by an escaped cd#proj/leak.env#proj/app/leak.env##cd app; \\cd ..; echo x > leak.env"
    "cd taken back by popd#proj/leak.env#proj/app/leak.env##cd app; popd; echo x > leak.env"
    "cd taken back by a sourced file#proj/leak.env#proj/app/leak.env##cd app; . ./back.sh; echo x > leak.env"
    "write by a command told its folder#proj/leak.env#proj/app/leak.env##cd app; env -C .. cp x leak.env"
    "cd that failed#proj/leak.env#proj/app/leak.env#bash: line 1: cd: app: Operation not permitted#cd app; echo x > leak.env"
    "cd that failed with its message hidden#proj/leak.env#proj/app/leak.env##(cd app; echo x > leak.env) 2>/dev/null"
    "cd to a folder made only after it#proj/leak.env#proj/app/leak.env##cd app; mkdir app; echo x > leak.env"
    "cd taken back by a cd with a tab#proj/leak.env#proj/app/leak.env##cd app; cd"$'\t'"${SANDBOX}/proj; echo x > leak.env"
    "cd to a home folder set by the command#proj/leak.env#home/leak.env##HOME=${SANDBOX}/proj; cd ~; echo x > leak.env"
    "cd by a search path set by the command#proj/conf/leak.env#proj/app/conf/leak.env##cd app; CDPATH=..; cd conf; echo x > leak.env"
    "cd by a search path set by printf#proj/conf/leak.env#proj/app/conf/leak.env##cd app; printf -v CDPATH ..; cd conf; echo x > leak.env"
    "write in a function with a subshell body#proj/leak.env#proj/app/leak.env##cd app; f() (echo x > leak.env); cd ..; f"
    "write in a trap#proj/leak.env#proj/app/leak.env##cd app; trap 'echo x > leak.env' EXIT; cd .."
    "file moved out of its folder and made again#proj/leak.env#proj/app/leak.env##cd app && mv leak.env .. && cp leak.env.example leak.env"
    "file moved to a folder named first and made again#proj/leak.env#proj/app/leak.env##cd app && mv -t .. leak.env && echo x > leak.env"
    "file copied out with its folder and made again#proj/leak.env#proj/app/leak.env##cd app && cp -R . .. && echo x > leak.env"
    "file moved out by a substitution in quotes and made again#proj/leak.env#proj/app/leak.env##cd app && echo x > leak.env && echo \"\$(mv leak.env ..)\" && echo y > leak.env"
    "file moved out by a wildcard before a comment that names it#proj/.env#proj/app/.env##cd app"$'\n'"mv *.env .. # old .env"$'\n'"cp .env.example .env"
    "file moved by a wildcard to a folder named like a secrets file#proj/secrets/.env#proj/app/.env##cd secrets; cd ../app && mv *.env ../secrets && cp .env.example .env"
    "file carried out by an archive and made again#proj/.env#proj/app/.env##cd app && tar cf - . | (cd .. && tar xf -) && cp .env.example .env"
    "file moved from outside its folder and made again#proj/leak.env#proj/app/leak.env##cd app && echo x > leak.env && cd .. && mv app/leak.env . && cp x app/leak.env"
    "file moved out by a wildcard and checked out again#proj/leak.env#proj/app/leak.env##cd app && echo x > leak.env && mv leak.* .. && git checkout ."
    "payload folder entered by a link whose name one of its folders has#proj/leak.env#proj/cur/leak.env##cd cur && echo x > leak.env && echo y > cur/leak.env"
    "payload folder is the one an absolute cd below the write entered#other/leak.env#proj/leak.env##(cd ${SANDBOX}/other && ls); echo x > leak.env; cd ${SANDBOX}/proj; echo y > leak.env"
    "payload folder is the one a cd .. below the write entered#proj/app/leak.env#proj/leak.env##(cd ${SANDBOX}/proj/app && ls); echo x > leak.env; cd .."
    "payload folder is the one the cd entered#proj/leak.env#proj/proj/leak.env##cd proj && echo x > leak.env"
    "payload folder is the one a cd .. entered#proj/leak.env#leak.env##cd .. && echo x > leak.env"
  )
  local carrier
  for carrier in "mv app/leak.env ." "cp app/leak.env ." "install app/leak.env ." "rsync app/leak.env ." "git mv app/leak.env ." \
    "mv app/* ." "cp -R app/. ." "ditto app ." "ln app/leak.env .; rm app/leak.env" "./carry.sh"; do
    rows+=("file written, carried out by ${carrier} and made again#proj/leak.env#proj/app/leak.env##(cd app && echo x > leak.env) && ${carrier} && echo y > app/leak.env")
  done
  mkdir -p "${SANDBOX}/proj/"{proj,cur,secrets}
  for row in "${rows[@]}"; do
    IFS='#' read -r -d '' name written other stderr command <<<"${row}" || true
    run_hook_beside_namesake "${written}" "${other}" "${command}" "${stderr}"
    [[ "${status}" -eq 0 && "${output}" == *"SEC-017"* ]] || {
      echo "${name}: status ${status}, output: ${output}"
      return 1
    }
  done
}

@test "violating: a credential elsewhere raises the alert after a cd when it is as new as the file in the current folder" {
  printf '%s\n' "${AWS_FIXTURE}" >"${SANDBOX}/proj/leak.env"
  printf 'FOO=bar\n' >"${SANDBOX}/proj/app/leak.env"
  touch -r "${SANDBOX}/proj/leak.env" "${SANDBOX}/proj/app/leak.env"
  run_hook_in_proj "cd app && echo x > leak.env"
  [[ "${status}" -eq 0 && "${output}" == *"SEC-017"* ]] || {
    echo "status ${status}, output: ${output}"
    return 1
  }
}

@test "violating: a credential written through a link raises the alert when a newer harmless file has the link's name" {
  ln -s data "${SANDBOX}/proj/leak.env"
  run_hook_beside_namesake proj/leak.env proj/app/leak.env "echo x > data; cd app && echo y > leak.env"
  [[ "${status}" -eq 0 && "${output}" == *"SEC-017"* ]] || {
    echo "status ${status}, output: ${output}"
    return 1
  }
}

@test "violating: a harmless file does not hide the written one where the payload names another folder than the hook's own" {
  local row name written other own command
  # name # written file, with a credential # harmless file of the same name # the hook's own folder # command
  local rows=(
    "written in the hook's own folder#proj/app/leak.env#app/leak.env#proj/app#cd ../app; echo x > leak.env; cd .."
    "written in the hook's own folder, with the folder not settled#proj/app/leak.env#app/leak.env#proj/app#{ :; }; cd ../app; echo x > leak.env; cd .."
    "moved to the payload folder#proj/leak.env#other/leak.env#other#cd app && echo x > leak.env && mv leak.* .."
  )
  mkdir -p "${SANDBOX}/app"
  for row in "${rows[@]}"; do
    IFS='#' read -r name written other own command <<<"${row}"
    run_hook_beside_namesake "${written}" "${other}" "${command}" "" "${own}"
    [[ "${status}" -eq 0 && "${output}" == *"SEC-017"* ]] || {
      echo "${name}: status ${status}, output: ${output}"
      return 1
    }
  done
}

@test "benign content: a credential in the payload folder stays silent after a cd when the hook's own folder is a link to it" {
  ln -s proj "${SANDBOX}/link"
  run_hook_beside_namesake proj/leak.env proj/app/leak.env "cd app && echo x > leak.env" "" link
  [[ "${status}" -eq 0 && -z "${output}" ]] || {
    echo "status ${status}, output: ${output}"
    return 1
  }
}

@test "violating: credential content behind a relative path raises the alert when awk fails" {
  mkdir -p "${SANDBOX}/bin"
  printf '#!/bin/sh\nexit 2\n' >"${SANDBOX}/bin/awk"
  chmod +x "${SANDBOX}/bin/awk"
  printf '%s\n' "${AWS_FIXTURE}" >"${SANDBOX}/proj/app/leak.env"
  PATH="${SANDBOX}/bin:${PATH}" run_hook_in_proj "cd app && echo x > 'leak.env'"
  [[ "${status}" -eq 0 && "${output}" == *"SEC-017"* ]] || {
    echo "status ${status}, output: ${output}"
    return 1
  }
}

@test "violating: a file the command names in two spellings raises one alert" {
  local alerts
  printf '%s\n' "${AWS_FIXTURE}" >"${SANDBOX}/proj/leak.env"
  run_hook_in_proj "echo x > ./leak.env; echo y >>${SANDBOX}/proj/leak.env"
  alerts="$(grep -c '"error_code":"SEC-017"' <<<"${output}" || true)"
  [[ "${status}" -eq 0 && "${alerts}" -eq 1 ]] || {
    echo "status ${status}, output: ${output}"
    return 1
  }
}

@test "scope gate: read-only mention of a credential-bearing .env → silent, exit 0" {
  # No WRITE channel on the command → stage-1 gate exits before any content scan,
  # even though the named file DOES contain a credential pattern.
  local gap
  printf '%s\n' "${AWS_FIXTURE}" >"${SANDBOX}/leak.env"
  for gap in ' ' ' \\\n  '; do
    run_hook "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"cat${gap}${SANDBOX}/leak.env\"}}"
    [[ "${status}" -eq 0 && -z "${output}" ]] || {
      echo "gap '${gap}': status ${status}, output: ${output}"
      return 1
    }
  done
}

@test "trigger gate: non-Bash tool envelope → silent, exit 0" {
  run_hook '{"tool_name":"Write","tool_input":{"file_path":"/tmp/x.env","content":"irrelevant"}}'
  [[ "${status}" -eq 0 ]] || return 1
  [[ -z "${output}" ]] || return 1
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
