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
run_hook_in_proj() {
  local envelope
  envelope="$(python3 -Ic 'import json, sys
print(json.dumps({"tool_name": "Bash", "cwd": sys.argv[1], "tool_input": {"command": sys.stdin.read()}}))' \
    "${SANDBOX}/proj" <<<"${1}")"
  run env HOME="${SANDBOX}/home" GA_DATA_ROOT="${SANDBOX}/home/.glass-atrium" bash "${HOOK_SH}" <<<"${envelope}"
}

@test "violating: credential content raises the alert under every spelling of the written file's path" {
  local row name file command operator gap proj="${SANDBOX}/proj" other="${SANDBOX}/other"
  # name # written file, below the sandbox # command that writes it
  local rows=(
    "redirect glued to the path#proj/leak.env#echo x >${proj}/leak.env"
    "append glued to the word before it#proj/leak.env#echo x>>${proj}/leak.env"
    "error-stream redirect#proj/leak.env#make 2>${proj}/leak.env"
    "clobbering redirect#proj/leak.env#echo x >|${proj}/leak.env"
    "clobbering redirect of a here-document#proj/leak.env#cat <<EOF >| leak.env"$'\n'"x"$'\n'"EOF"
    "quoted path#proj/leak.env#echo x > \"${proj}/leak.env\""
    "quoted path glued to its redirect#proj/leak.env#echo x >'${proj}/leak.env'"
    "first of two writes with no space between them#proj/leak.env#:>${proj}/leak.env;:>${proj}/none.env"
    "output operand#proj/leak.env#echo x | dd of=${proj}/leak.env"
    "copy destination in double quotes#proj/leak.env#cp x \"${proj}/leak.env\""
    "move destination in single quotes#proj/leak.env#mv x '${proj}/leak.env'"
    "in-place edit of a quoted path after an empty argument#proj/leak.env#sed -i \"\" s/a/b/ \"${proj}/leak.env\""
    "copy destination after a line break#proj/leak.env#cp x \\"$'\n'"  leak.env"
    "copy destination after a cd and a line break#proj/app/leak.env#cd app && cp x \\"$'\n'"  leak.env"
    "install destination after a line break#proj/leak.env#install -m 600 x \\"$'\n'"  leak.env"
    "install destination after a line break behind the cd#other/leak.env#cd ${other} && \\"$'\n'"  install x \\"$'\n'"  leak.env"
    "folder on the line after its cd#proj/app/leak.env#cd \\"$'\n'"  app && echo x > leak.env"
    "quoted copy destination below a comment that ends in a backslash#proj/leak.env## x\\"$'\n'"cp x 'leak.env'"
    "after a cd below a comment that ends in a backslash#other/leak.env## x\\"$'\n'"cd ${other} && cp x leak.env"
    "copy source named cd#proj/leak.env#cp cd ${proj}/leak.env"
    "inline open call#proj/leak.env#python3 -c \"open('${proj}/leak.env','w').write(k)\""
    "tilde#home/leak.env#cp x ~/leak.env"
    "tilde glued to its redirect#home/leak.env#echo x >~/leak.env"
    "tilde glued to the clobbering redirect of zsh#home/leak.env#echo x >!~/leak.env"
    "name that starts with an exclamation mark#proj/!leak.env#echo x >!leak.env"
    "file in the payload folder#proj/leak.env#echo x > leak.env"
    "file below the payload folder#proj/app/leak.env#echo x > ./app/leak.env"
    "after a cd to an absolute folder#other/leak.env#cd ${other} && echo x > leak.env"
    "after a cd to a relative folder#proj/app/leak.env#cd app && echo x > leak.env"
    "after a cd to a sibling folder#other/leak.env#cd ../other; echo x > leak.env"
    "after a cd to the home folder#home/leak.env#cd ~ && echo x > leak.env"
    "after a cd with no folder#home/leak.env#cd && echo x > leak.env"
    "after a cd with no folder that a semicolon ends#home/leak.env#cd; echo x > leak.env"
    "after a cd with a flag and no folder#home/leak.env#cd -P && echo x > leak.env"
    "after a cd with a comment and no folder#home/leak.env#cd # home"$'\n'"echo x > leak.env"
    "after a cd with a redirected stream and no folder#home/leak.env#cd 2>/dev/null; echo x > leak.env"
    "after a cd with a flag, a redirected stream and no folder#home/leak.env#cd -P 2>&1 && echo x > leak.env"
    "two folders below the home folder after a cd with no folder#home/sub/conf/leak.env#cd; cd sub && cd conf && echo x > leak.env"
    "after a cd to a folder whose quoted name reads as a comment#proj/app/leak.env#cd '#app' && echo x > leak.env"
    "after a cd with a flag and a quoted folder#other/leak.env#cd -P \"${other}\"&&echo x >leak.env"
    "after a cd on an earlier line#other/leak.env#cd ${other}"$'\n'"echo x > leak.env"
    "after two cd steps#proj/app/conf/leak.env#cd app && cd conf && echo x > leak.env"
    "after a cd that a closed subshell took back#proj/docs/leak.env#(cd app && ls); (cd docs && echo x > leak.env)"
    "after a cd to a name that a closed subshell's folder holds too#proj/conf/leak.env#(cd app && ls); cd conf && echo x > leak.env"
    "back in an earlier folder after two closed subshells#proj/app/leak.env#cd app; (cd conf && ls); (cd ../docs && ls); echo x > leak.env"
    "after a cd to the last of forty folders#proj/pkg/40/leak.env#cd pkg; cd 1; $(printf 'cd ../%d; ' {2..40})echo x > leak.env"
    "after a cd to a name that the last of forty folders shares with the rest#proj/pkg/40/src/leak.env#cd pkg; cd 1; $(printf 'cd ../%d; ' {2..40})cd src; echo x > leak.env"
    "back in an earlier folder after forty subshells in one other#proj/app/leak.env#cd app; $(printf '(cd ../docs && ls %d); ' {1..40})echo x > leak.env"
    "back in an earlier folder after thirty-one others that the home folder holds too#proj/app/leak.env#cd app; $(printf '(cd; cd pkg/%d && ls); ' {1..31})echo x > leak.env"
    "back in the payload folder after forty subshells#proj/leak.env#$(printf '(cd pkg/%d && ls); ' {1..40})echo x > leak.env"
    "after a cd in a nested shell#other/leak.env#bash -c \"cd ${other} && echo x > leak.env\""
    "copy destination at the end of a subshell#proj/app/leak.env#(cd app && cp x leak.env)"
    "copy destination at the end of a nested shell#proj/app/leak.env#bash -c \"cd app && cp x leak.env\""
  )
  for operator in '>|' '1>|' '>&' '1>&' '&>>' '>!' '>>!' '>&!'; do
    for gap in '' ' ' $'\t ' $' \\\n  '; do
      rows+=("${operator}${gap}, then the path#proj/leak.env#echo x ${operator}${gap}leak.env")
    done
  done
  mkdir -p "${SANDBOX}/home/sub/conf" "${SANDBOX}/home/pkg/"{1..31}
  ln -s app "${proj}/#app"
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

@test "violating: a harmless file of the written name in one searched folder does not hide the credential in another" {
  local row name written other command
  # name # written file, with a credential # harmless file of the same name # command
  local rows=(
    "written in the folder entered last#proj/app/leak.env#proj/leak.env#cd app && echo x > leak.env"
    "written in a folder entered before the last one#proj/app/leak.env#proj/docs/leak.env#cd app; (cd ../docs && ls); echo x > leak.env"
    "written in the payload folder#proj/leak.env#proj/app/leak.env#(cd app && ls); echo x > leak.env"
    "moved to the payload folder, then made again#proj/leak.env#proj/app/leak.env#(cd app && echo x > leak.env) && mv app/leak.env . && echo y > app/leak.env"
    "written in a payload folder that a link named like one of its folders leads to#proj/leak.env#proj/cur/leak.env#cd cur && echo x > leak.env && echo y > cur/leak.env"
  )
  mkdir -p "${SANDBOX}/proj/cur"
  for row in "${rows[@]}"; do
    IFS='#' read -r name written other command <<<"${row}"
    printf '%s\n' "${AWS_FIXTURE}" >"${SANDBOX}/${written}"
    printf 'FOO=bar\n' >"${SANDBOX}/${other}"
    run_hook_in_proj "${command}"
    [[ "${status}" -eq 0 && "${output}" == *"SEC-017"* ]] || {
      echo "${name}: status ${status}, output: ${output}"
      return 1
    }
    mv -- "${SANDBOX}/${written}" "${SANDBOX}/found"
    mv -- "${SANDBOX}/${other}" "${SANDBOX}/found"
  done
}

@test "violating: a home-folder word beside the written file does not hide it when HOME is unset, with or without a data root" {
  local data_root
  printf '%s\n' "${AWS_FIXTURE}" >"${SANDBOX}/leak.env"
  # Without either variable the data root is the account's own: this leg relies on the hook writing no file.
  for data_root in "GA_DATA_ROOT=${SANDBOX}" -uGA_DATA_ROOT; do
    run env -u HOME "${data_root}" bash "${HOOK_SH}" \
      <<<"{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"cp ~/ga-secdetect-absent.env '${SANDBOX}/leak.env'\"}}"
    [[ "${status}" -eq 0 && "${output}" == *"SEC-017"* ]] || {
      echo "${data_root}: status ${status}, output: ${output}"
      return 1
    }
  done
}

@test "violating: a relative path in a command continued over two lines raises the alert when awk fails" {
  mkdir -p "${SANDBOX}/bin"
  printf '#!/bin/sh\nexit 2\n' >"${SANDBOX}/bin/awk"
  chmod +x "${SANDBOX}/bin/awk"
  printf '%s\n' "${AWS_FIXTURE}" >"${SANDBOX}/proj/app/leak.env"
  PATH="${SANDBOX}/bin:${PATH}" run_hook_in_proj "cd app && \\"$'\n'"  echo x > 'leak.env'"
  [[ "${status}" -eq 0 && "${output}" == *"SEC-017"* ]] || {
    echo "status ${status}, output: ${output}"
    return 1
  }
}

@test "benign content: a harmless file stays silent when a cd before its write fits only one of the folders entered" {
  printf 'FOO=bar\n' >"${SANDBOX}/proj/docs/leak.env"
  run_hook_in_proj "(cd app && ls); (cd docs && echo x > leak.env)"
  [[ "${status}" -eq 0 && -z "${output}" ]] || {
    echo "status ${status}, output: ${output}"
    return 1
  }
}

@test "benign content: a file named cd is not read as a secrets file for a cd with no folder" {
  printf 'FOO=bar\n' >"${SANDBOX}/proj/leak.env"
  printf '%s\n' "${AWS_FIXTURE}" >"${SANDBOX}/proj/cd"
  run_hook_in_proj "cd; echo x > leak.env"
  [[ "${status}" -eq 0 && -z "${output}" ]] || {
    echo "status ${status}, output: ${output}"
    return 1
  }
}

@test "benign content: a folder the command enters only after its write is not searched for the written name" {
  local step
  printf 'FOO=bar\n' >"${SANDBOX}/proj/leak.env"
  printf '%s\n' "${AWS_FIXTURE}" | tee "${SANDBOX}/other/leak.env" >"${SANDBOX}/home/leak.env"
  for step in " cd ${SANDBOX}/other" " \\"$'\n'"  cd ${SANDBOX}/other" " cd"; do
    run_hook_in_proj "echo x > leak.env &&${step}"
    [[ "${status}" -eq 0 && -z "${output}" ]] || {
      echo "step '${step}': status ${status}, output: ${output}"
      return 1
    }
  done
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

@test "scope gate: streams sent into each other beside a read of a credential-bearing .env → silent, exit 0" {
  printf '%s\n' "${AWS_FIXTURE}" >"${SANDBOX}/proj/leak.env"
  run_hook_in_proj "make >&2; cat leak.env 2>&1 | wc -l; ls leak.env 2>&-"
  [[ "${status}" -eq 0 && -z "${output}" ]] || {
    echo "status ${status}, output: ${output}"
    return 1
  }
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
