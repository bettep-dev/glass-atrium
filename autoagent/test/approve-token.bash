# Shared by the daemon-apply bats files that run the script as monitor-user: the one-use record the
# monitor's approve route writes before it starts the script.

# issue_approve_token DATA_ROOT PROPOSAL_ID — writes the record under DATA_ROOT and prints the value
# to hand over in AUTOAGENT_APPROVE_TOKEN.
issue_approve_token() {
  local dir="$1/data/approve-tokens" value name
  mkdir -p -- "${dir}"
  chmod 700 "${dir}"
  value="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
  name="$(python3 -c 'import hashlib, sys; print(hashlib.sha256(sys.argv[1].encode()).hexdigest())' "${value}")"
  (
    umask 077
    printf '%s\n' "$2" >"${dir}/${name}"
  )
  printf '%s\n' "${value}"
}
