#!/usr/bin/env bats
# scheduled-model-login.bats — every scheduled script that reaches a model call loads the headless
# login.
#
# The rule and its own tests live in test_scheduled_model_login.py, which the Python job collects.
# That job starts on a change to a Python file, to hooks/ or to autoagent/; a change to a shell
# script alone starts only the bats job. The check reads both kinds of file, so it runs here too:
# a scheduled shell script that stops loading the login is caught by the job its change starts.
#
# The file needs the standard library only and writes nothing outside its own temp directories.

bats_require_minimum_version 1.5.0

GA="$(cd -- "${BATS_TEST_DIRNAME}/../.." && pwd)"

@test "every scheduled script that reaches a model call loads the headless login" {
  run env PYTHONDONTWRITEBYTECODE=1 python3 "${GA}/scripts/test/test_scheduled_model_login.py"
  [[ "${status}" -eq 0 ]] || {
    printf '%s\n' "${output}"
    return 1
  }
  [[ "${output}" == *"OK"* ]] || {
    printf 'the suite ran no test:\n%s\n' "${output}"
    return 1
  }
}
