# shellcheck shell=bash
# shellcheck disable=SC2154  # references shared globals (GA_ROOT/TARGET_HOME/MANIFEST/SETTINGS_JSON/CONFIG_TOML/CONFIG_TOML_EXAMPLE/EXPECTED_HOOK_BINDINGS/GENERATE_MANIFEST/DRY_RUN) assigned by ga_init_env in ga-env.sh — present at runtime after lib/ga-core.sh sources every domain, unresolvable when linted standalone
# Glass Atrium — doctor/preflight diagnostics + verify-clean parity + post-install liveness domain. Sourced in-process by lib/ga-core.sh; no file-scope strict mode / traps (owned by the entry point).

# doctor / preflight
# Mutation-free checks: same-device, target writable, no dangling, manifest ok.
# $1 == "preflight" → §7 target-side deploy reconciliation is ADVISORY (warn, not abort): a fresh
# install legitimately has 0 deployed entries (run_symlink_farm runs AFTER preflight). The
# standalone `doctor` (no arg) → §7 stays a hard FAIL on a deployed system with drifted/missing symlinks.
run_doctor() {
  local mode="${1:-standalone}"
  local fail=0

  log "== doctor: Glass Atrium preflight =="

  # 1. GA root present
  if [[ -d "${GA_ROOT}" ]]; then
    log "  ok   : GA root exists (${GA_ROOT})"
  else
    log "  FAIL : GA root missing (${GA_ROOT})"
    fail=1
  fi

  # 2. target home present + writable
  if [[ -d "${TARGET_HOME}" ]]; then
    if [[ -w "${TARGET_HOME}" ]]; then
      log "  ok   : target home writable (${TARGET_HOME})"
    else
      log "  FAIL : target home not writable (${TARGET_HOME})"
      fail=1
    fi
  else
    log "  FAIL : target home missing (${TARGET_HOME})"
    fail=1
  fi

  # 3. same-device advisory — GA root vs target home. Informational only: the swap rename is atomic
  # by construction (STAGE_TMP co-located with dst), so a cross-device layout does NOT abort the
  # install — surfaced as a layout note (e.g. GA checkout on an external volume) without failing doctor.
  if [[ -d "${GA_ROOT}" && -d "${TARGET_HOME}" ]]; then
    local ga_dev th_dev
    # dev_of is a thin stat wrapper; an advisory-only verdict — masking its rc is
    # intentional (SC2311 fires only because the lib has no file-scope set -e).
    # shellcheck disable=SC2311
    ga_dev="$(dev_of "${GA_ROOT}")"
    # shellcheck disable=SC2311
    th_dev="$(dev_of "${TARGET_HOME}")"
    if [[ "${ga_dev}" == "${th_dev}" ]]; then
      log "  ok   : same device (st_dev=${ga_dev})"
    else
      log "  note : GA root and target on different devices — GA=${ga_dev} target=${th_dev} (advisory; swap stays atomic)"
    fi
  fi

  # 4. manifest integrity — parseable + every source present
  if command -v jq >/dev/null 2>&1 && [[ -f "${MANIFEST}" ]]; then
    if jq -e '.files | type == "array"' -- "${MANIFEST}" >/dev/null 2>&1; then
      log "  ok   : manifest parseable (${MANIFEST})"
      # shellcheck disable=SC2310  # verdict branched on — a bad manifest is a FAIL row, never an abort
      if require_contained_manifest_keys report; then
        log "  ok   : manifest files[] keys contained in the install root"
      else
        log "  FAIL : manifest carries escaping or unreadable files[] key(s) (listed above) — install/uninstall/prune refuse it"
        fail=1
      fi
      local rel missing=0 rels
      # Waited capture, not a process substitution → no late SIGCHLD lands on a later write.
      # A producer die only empties the capture (|| true) → the run continues, as before.
      # GA-ABSORB[handled@the jq and files-array FAIL rows of this block]: the producer dies only on what those rows already fail
      rels="$(read_manifest_files)" || true
      while IFS= read -r rel; do
        [[ -n "${rel}" ]] || continue
        [[ -e "${GA_ROOT}/${rel}" ]] || {
          log "  FAIL : manifest source missing: ${rel}"
          missing=$((missing + 1))
        }
      done <<<"${rels}"
      [[ "${missing}" -eq 0 ]] || fail=1
    else
      log "  FAIL : manifest .files not an array"
      fail=1
    fi
  else
    log "  FAIL : manifest unreadable or jq absent (${MANIFEST})"
    fail=1
  fi

  # 5. no dangling GA symlinks under target (existing install health)
  if [[ -d "${TARGET_HOME}" ]]; then
    local dangling=0 link links
    # Waited capture (see §4); an empty capture yields one empty line, skipped by the guard.
    # -H: descend a symlinked target home itself (a dotfile-managed ~/.claude), never a link below it
    # GA-ABSORB[benign]: find exits 1 on any unreadable subdirectory while still listing every readable link
    links="$(find -H "${TARGET_HOME}" -type l -lname "${GA_ROOT}/*" 2>/dev/null || true)"
    while IFS= read -r link; do
      [[ -n "${link}" ]] || continue
      [[ -e "${link}" ]] || {
        log "  warn : dangling GA symlink: ${link}"
        dangling=$((dangling + 1))
      }
    done <<<"${links}"
    [[ "${dangling}" -eq 0 ]] && log "  ok   : no dangling GA symlinks"
  fi

  # 6. hook event-binding gap (D-5) — the installer deploys hook FILES but the event->hook WIRING
  #    lives ONLY in settings.json (user-owned, NOT in the manifest), so a clean/partial install
  #    leaves deployed hooks DORMANT (on disk, never fired). Mutation-free by design: auto-writing
  #    settings.json is unsafe (clobbers user config + violates never-touch), so SURFACE the gap
  #    loudly and let the USER apply the bindings. Missing bindings are a WARNING (doctor still
  #    PASSes on §1-5), not a hard FAIL — the fix is documentation, not mutation (see the
  #    apply-by-hand NOTE below + the settings.json contract in scripts/generate-manifest.sh's header).
  #    SECOND dormant class, same section because the trigger is the SAME wiring roster: a hook that IS
  #    wired but whose live file lacks the executable bit. Claude Code spawns each binding as a COMMAND,
  #    so a mode-644 hook is bound-yet-inert — the protection silently never runs (the defect this check
  #    exists to surface). Unlike a missing binding this is a hard FAIL: the file is Atrium-owned and the
  #    fix is a deterministic chmod, so §6's "fix lives in user-owned settings.json" warn rationale does
  #    not apply. Scoped by three guards — EXISTING files only (an absent file is §4/§7's deploy-presence
  #    class, never double-reported here), the GA_ROOT hooks dir wire_hooks emits, and the expected-roster
  #    loop (never a settings.json sweep, so foreign user hooks and sourced libraries cannot false-fail).
  #    THIRD class, split out of the missing-binding warning: a hook wired under one matcher but
  #    MISSING another expected tuple is NOT dormant — it fires, only that facet is unwired. Reporting
  #    it as "deployed but never fires" is wrong in the dangerous direction: the operator reads an inert
  #    gate and reaches for a full re-wire to satisfy a facet warning. Whole-hook bound state is not
  #    knowable inside the per-tuple loop at the moment it logs (a LATER tuple may be bound), so a
  #    PRE-PASS collects bound basenames first and the loop branches on it.
  local unbound=0 facet_unbound=0 nonexec=0 nonexec_seen="" bound_seen=""
  # 1 when §6 or §8 could not compare → §30 records the verdict `unread`, never a clean count
  local integrity_unread=0
  if [[ ! -f "${SETTINGS_JSON}" ]]; then
    log "  warn : settings.json absent (${SETTINGS_JSON}) — ALL hook event-bindings are unwired; deployed hooks are DORMANT"
    unbound=${#EXPECTED_HOOK_BINDINGS[@]}
  elif ! command -v jq >/dev/null 2>&1; then
    log "  warn : jq absent — cannot read hook bindings from settings.json (skipping binding check)"
    integrity_unread=1
  else
    # PRE-PASS: bound-basename set (bash-3.2-safe substring set, same idiom as nonexec_seen —
    # no assoc arrays). Basename-keyed, NOT per-tuple: the question it answers is "does this hook
    # file ever fire?", which is what the dormant wording claims. Deduped, so a hook bound under
    # two matchers costs one query.
    local pre_binding pre_event pre_hook pre_matcher
    for pre_binding in "${EXPECTED_HOOK_BINDINGS[@]}"; do
      IFS=$'\t' read -r pre_event pre_hook pre_matcher <<<"${pre_binding}"
      [[ "${bound_seen}" != *" ${pre_hook} "* ]] || continue
      # shellcheck disable=SC2310,SC2311,SC2312
      if [[ "$(is_hook_bound "${pre_event}" "${pre_hook}" "${pre_matcher}")" == "yes" ]]; then
        bound_seen="${bound_seen} ${pre_hook} "
      fi
    done
    local binding event hook matcher hook_path via
    for binding in "${EXPECTED_HOOK_BINDINGS[@]}"; do
      IFS=$'\t' read -r event hook matcher <<<"${binding}"
      # matcher-scoped check so the same hook bound under two matchers (e.g. validate-secret-scan.sh
      # on Write|Edit AND Bash) is reported per-tuple — a missing Bash binding not masked by a present one.
      # is_hook_bound is a stdout verdict (exits 0) → SC2311 masking intentional (no file-scope set -e).
      # shellcheck disable=SC2310,SC2311,SC2312
      if [[ "$(is_hook_bound "${event}" "${hook}" "${matcher}")" == "yes" ]]; then
        via=""
        # shellcheck disable=SC2310,SC2311,SC2312
        [[ "$(is_event_dispatched "${event}")" != "yes" ]] || via=" — run by $(get_hook_dispatcher "${event}")"
        log "  ok   : hook bound — ${event} -> ${hook} (matcher=${matcher:-<none>})${via}"
        # mode is a per-FILE property (the binding is per-tuple), so a hook wired under two matchers
        # reports ONE executability line — the seen-list is a bash-3.2-safe substring set (no assoc arrays).
        hook_path="${GA_ROOT}/hooks/${hook}"
        if [[ -f "${hook_path}" && ! -x "${hook_path}" && "${nonexec_seen}" != *" ${hook} "* ]]; then
          log "  FAIL : hook wired but NOT executable — ${hook_path} (DORMANT: bound yet can never run)"
          nonexec_seen="${nonexec_seen} ${hook} "
          nonexec=$((nonexec + 1))
        fi
      elif [[ "${bound_seen}" == *" ${hook} "* ]]; then
        log "  warn : hook matcher facet NOT wired — ${event} -> ${hook} (matcher=${matcher:-<none>}) (PARTIAL: this hook IS wired elsewhere and DOES fire — the gate is live, only this facet is missing)"
        facet_unbound=$((facet_unbound + 1))
      else
        log "  warn : hook NOT bound — ${event} -> ${hook} (matcher=${matcher:-<none>}) (DORMANT: deployed but never fires)"
        unbound=$((unbound + 1))
      fi
    done
    # shellcheck disable=SC2311  # stdout = the count of bound-yet-inert dispatchers
    nonexec=$((nonexec + $(_doctor_report_hook_dispatchers)))
  fi
  # two CLASS-SCOPED aggregates so a mixed run (a facet miss AND a genuinely unbound hook) reports
  # both truthfully — one flattened line would either mislabel the facet or suppress the remedy the
  # real miss needs.
  if [[ "${facet_unbound}" -gt 0 ]]; then
    log "  ---- ${facet_unbound} unwired matcher facet(s) on hooks that ARE wired and firing — the gate is LIVE, not inert ----"
    log "       fix: hand-add the missing matcher as its own .hooks.<event> group in ${SETTINGS_JSON}; a live gate needs no redeploy."
  fi
  if [[ "${unbound}" -gt 0 ]]; then
    log "  ---- ${unbound} dormant hook binding(s): add each to ${SETTINGS_JSON} under .hooks.<event> ----"
    log "       example entry (PreToolUse): {\"matcher\":\"Agent\",\"hooks\":[{\"type\":\"command\",\"command\":\"~/.glass-atrium/hooks/<hook>.sh\"}]}"
    log "       NOTE: this doctor check is read-only and never writes settings.json. Add each missing binding BY HAND (example above) — a full installer run is NOT the reflex remedy: it reconciles EVERY Atrium binding at once, a far wider mutation than the gap reported here. Either way the new binding stays INERT until you start a NEW session: Claude Code snapshots hook bindings at session start."
  fi
  if [[ "${nonexec}" -gt 0 ]]; then
    log "  ---- ${nonexec} wired hook(s) missing the executable bit — bound but permanently inert ----"
    log "       fix: chmod +x ${GA_ROOT}/hooks/<hook>.sh (or re-run 'glass-atrium install' to redeploy)"
    fail=1
  fi
  # Registration kind B (report-only): its log line only — no counter, no warning total, no PASS
  # breakdown term, exit code unchanged.
  _doctor_report_rewire_marker

  # 7. target-side deploy reconciliation — symmetric inverse of §4. §4 checks manifest entry ->
  #    SOURCE present; this checks manifest entry -> TARGET installed (a symlink under TARGET_HOME
  #    resolving into GA_ROOT). An entry present in the source but NOT symlinked into the target is
  #    UNDEPLOYED — invisible to §4 (source present) and §5 (only flags EXISTING dangling links).
  #    Loud-fail per shared-self-improve-hygiene.md Precondition Loud-Fail Principle: surface every
  #    miss so a partial/stale deploy (e.g. a new skill/script never run through `glass-atrium
  #    agents-only`) cannot fossilize silently.
  local undeployed_fresh=0
  if command -v jq >/dev/null 2>&1 && [[ -f "${MANIFEST}" && -d "${TARGET_HOME}" ]] \
    && jq -e '.files | type == "array"' -- "${MANIFEST}" >/dev/null 2>&1; then
    # Two contexts downgrade §7 from hard-FAIL to advisory:
    #   (a) preflight — run_symlink_farm runs AFTER preflight, so a fresh install legitimately has
    #       0 deployed entries.
    #   (b) FULLY-FRESH standalone target — a brand-new empty target home with NO GA-pointing
    #       symlinks is the SAME not-yet-deployed case, not drift. ga_links (the §5 find idiom)
    #       counts GA-pointing symlinks under TARGET_HOME; zero ⇒ nothing deployed ⇒ every entry
    #       reports undeployed. The hard-FAIL is RESERVED for genuine PARTIAL drift (some deployed,
    #       some missing) on an established install.
    local ga_links=0 lk lks
    # Waited capture (see §4).
    # -H: descend a symlinked target home itself (a dotfile-managed ~/.claude), never a link below it
    # GA-ABSORB[benign]: find exits 1 on any unreadable subdirectory while still listing every readable link
    lks="$(find -H "${TARGET_HOME}" -type l -lname "${GA_ROOT}/*" 2>/dev/null || true)"
    while IFS= read -r lk; do
      [[ -n "${lk}" ]] || continue
      ga_links=$((ga_links + 1))
    done <<<"${lks}"

    local sev="FAIL" fresh=0
    if [[ "${mode}" == "preflight" ]]; then
      sev="note"
    elif [[ "${ga_links}" -eq 0 ]]; then
      # fully-fresh standalone target — relabel per-entry lines + summary as warn.
      sev="warn"
      fresh=1
    fi
    local rel total=0 undeployed=0 dst cur rels
    # Waited capture (see §4).
    # GA-ABSORB[handled@the jq and files-array guard of this block]: the producer dies only on what that guard already excludes
    rels="$(read_manifest_files)" || true
    while IFS= read -r rel; do
      [[ -n "${rel}" ]] || continue
      # install-internal payload (is_symlink_excluded: lib/ monitor/ hooks/ scoped/ scripts/ autoagent/
      # + the exact tail) is bundled + §4-hash-verified but consumed IN PLACE from GA_ROOT — never a
      # ~/.claude symlink — so a target-side deploy check can NEVER find it. Skip it here, matching the
      # write-side run_symlink_farm / removal-side remove_manifest_links choke point; without this the
      # ~278 internal entries wrongly report "not deployed" and FAIL doctor on a healthy install.
      # is_symlink_excluded is a stdout verdict (exits 0) → SC2311 masking intentional (no file-scope set -e).
      # shellcheck disable=SC2310,SC2311,SC2312
      if [[ "$(is_symlink_excluded "${rel}")" == "yes" ]]; then
        continue
      fi
      total=$((total + 1))
      dst="${TARGET_HOME}/${rel}"
      if [[ -L "${dst}" ]]; then
        cur="$(readlink -- "${dst}")"
        if [[ "${cur}" == "${GA_ROOT}/${rel}" ]]; then
          continue
        fi
        log "  ${sev} : manifest entry mis-linked: ${rel} -> ${cur} (expected ${GA_ROOT}/${rel}) — run 'glass-atrium agents-only' to deploy"
        undeployed=$((undeployed + 1))
      else
        log "  ${sev} : manifest entry not installed: ${rel} — run 'glass-atrium agents-only' to deploy"
        undeployed=$((undeployed + 1))
      fi
    done <<<"${rels}"
    if [[ "${undeployed}" -eq 0 ]]; then
      log "  ok   : all manifest entries deployed to target (symlinks into GA root)"
    elif [[ "${mode}" == "preflight" ]]; then
      log "  note : ${undeployed} manifest entr(y/ies) not yet deployed to ${TARGET_HOME} — deploy step runs next (preflight advisory)"
    elif [[ "${fresh}" -eq 1 && "${undeployed}" -eq "${total}" ]]; then
      # FULLY-FRESH target: no GA symlinks present + 0/N deployed = a brand-new
      # empty target home, NOT a drifted install. WARN (advisory), never hard-FAIL.
      log "  ---- ${undeployed}/${total} manifest entr(y/ies) not yet deployed to ${TARGET_HOME} (fresh target — no GA symlinks present; run 'glass-atrium agents-only' to deploy) ----"
      undeployed_fresh="${undeployed}"
    else
      log "  ---- ${undeployed} manifest entr(y/ies) not deployed to ${TARGET_HOME} ----"
      fail=1
    fi
  else
    log "  warn : target-side reconciliation skipped (manifest unreadable, jq absent, or target home missing)"
  fi

  # 8. manifest drift gate (D-T2) — advisory-but-loud, git-presence-routed. generate-manifest.sh
  #    --check is git-backed (git ls-files is its file-list SoT) and HARD-EXITS 3 on a non-git root
  #    BEFORE any comparison — so on a deployed consumer install (~/.glass-atrium ships no .git) the
  #    gate read that exit-3 as DRIFT and false-warned on EVERY install. Route on `.git` presence
  #    (mirrors §9b): a source-dev tree keeps the git-backed --check; a consumer install falls back to
  #    a git-INDEPENDENT hash reconciliation (sha256 each manifest.hashes entry vs its on-disk file),
  #    which catches real content drift + a listed-but-missing file without needing git. Still a
  #    WARNING either way (doctor PASSes on §1-7); a skip (missing tool/generator) stays loud. The one
  #    FAIL is --check's damaged retired record (generate-manifest.sh EXIT_RETIRED_DAMAGED).
  #    A merge-claimed row whose whole-file hash moved is compared on its vendor-owned part only, so
  #    designed local evolution (_get_vendor_part_drift lists it) stays clean while an identity-key or
  #    vendor-text edit reads as drift. The source-dev --check branch stays STRICT on purpose: there the
  #    whole-file hash IS the regeneration trigger.
  local drift=0
  if [[ -e "${GA_ROOT}/.git" ]]; then
    if [[ -x "${GENERATE_MANIFEST}" ]]; then
      local manifest_rc=0
      bash "${GENERATE_MANIFEST}" --check >/dev/null 2>&1 || manifest_rc=$?
      case "${manifest_rc}" in
        0) log "  ok   : manifest matches generated set (generate-manifest --check)" ;;
        1)
          log "  warn : manifest DRIFT — source-vs-manifest divergence (run scripts/generate-manifest.sh to regenerate)"
          drift=1
          ;;
        9)
          log "  FAIL : manifest retired record DAMAGED — a regeneration does not restore it; take the retired map from the last good manifest (scripts/generate-manifest.sh --carry-forward FILE brings back dropped keys)"
          fail=1
          integrity_unread=1
          ;;
        *)
          log "  warn : manifest drift gate skipped (generate-manifest --check could not answer, exit ${manifest_rc})"
          integrity_unread=1
          ;;
      esac
      [[ "${manifest_rc}" -eq 0 ]] || log "         detail: bash scripts/generate-manifest.sh --check"
    else
      log "  warn : manifest drift gate skipped (generator not executable: ${GENERATE_MANIFEST})"
      integrity_unread=1
    fi
  elif ! command -v jq >/dev/null 2>&1 || [[ ! -f "${MANIFEST}" ]]; then
    log "  warn : manifest drift gate skipped (consumer install — manifest unreadable or jq absent)"
    integrity_unread=1
  else
    # consumer install (no .git): resolve the sha256 tool as generate-manifest.sh does (shasum →
    # sha256sum), then run the git-independent reconciliation. An absent tool is a loud skip, never
    # a silent pass (Precondition Loud-Fail Principle).
    local drift_sha=()
    # empty resolver → read hits EOF (rc 1); || true keeps set -e off so the empty-array loud-skip fires.
    # IFS prefix scopes space+tab splitting to THIS read only — the launcher's strict IFS=$'\n\t'
    # otherwise keeps `shasum -a 256` as one array word → an unrunnable command name.
    # shellcheck disable=SC2310
    # GA-ABSORB[handled@the empty-array skip row below]: an empty resolver hits EOF, and the empty array is the loud skip
    IFS=$' \t' read -ra drift_sha < <(_resolve_sha256_cmd) || true
    if [[ "${#drift_sha[@]}" -eq 0 ]]; then
      log "  warn : manifest drift gate skipped (consumer install — no shasum/sha256sum for hash reconciliation)"
      integrity_unread=1
    else
      # manifest_hash_drift logs each drift to stderr + echoes the drift count (stdout verdict).
      # shellcheck disable=SC2310,SC2311,SC2312
      drift="$(manifest_hash_drift "${drift_sha[@]}")" || drift=""
      if [[ -z "${drift}" ]]; then
        log "  warn : manifest drift gate skipped (consumer install — the sha256 tool failed over the manifest rows)"
        drift=0
        integrity_unread=1
      elif [[ "${drift}" -eq 0 ]]; then
        log "  ok   : manifest matches on-disk hashes (git-independent consumer-install reconciliation)"
      else
        # Remedy names an action that CLEARS the reported condition: a missing/unreadable file, changed
        # content in an unclaimed row and a changed vendor-owned part of a claimed row are all re-laid
        # from the release by the updater. "Regenerate on the source tree" could not clear it — the source
        # tree has no drift.
        log "  ---- ${drift} manifest hash drift(s) on this consumer install ----"
        log "         remedy: run 'glass-atrium update' to restore the listed file(s) from the release (EDITABLE regions + an operator's model: and effort: lines are preserved)"
      fi
    fi
  fi

  # 9. update-system advisory (E5 — T22). PASS-compatible by design: every line is info, a
  #    note, or a WARN — §9 NEVER sets `fail` (an unconfigured release repo / source-dev tree is a
  #    valid state). Surfaces the update CLI's health: installed version, source-dev vs consumer
  #    tree, release-repo wiring, base@install baseline presence.
  # 9a — installed CLI version (manifest.version), advisory visibility.
  if command -v jq >/dev/null 2>&1 && [[ -f "${MANIFEST}" ]]; then
    local mver
    # advisory read — a malformed manifest already FAILs §4, so a here-default is
    # enough; mask the rc (|| printf) so set -e never trips on a parse miss.
    # shellcheck disable=SC2312
    # GA-ABSORB[handled@the manifest-parse FAIL rows of §4]: a parse miss prints the visible unknown version
    mver="$(jq -r '.version // "unknown"' -- "${MANIFEST}" 2>/dev/null || printf 'unknown')"
    log "  info : Glass Atrium version ${mver} (manifest.version)"
  else
    log "  info : Glass Atrium version unknown (manifest unreadable or jq absent)"
  fi
  # 9b — source-dev vs consumer tree. A `.git` (dir OR file) at the GA root marks
  #      the maintainer source checkout; a released consumer tarball never ships
  #      .git/ (mirrors monitor update-status defaultIsSourceDev — `.git` presence
  #      == source-dev → update-check suppressed there).
  if [[ -e "${GA_ROOT}/.git" ]]; then
    log "  info : source-dev tree (.git present at GA root) — update-check suppressed here"
  else
    log "  info : consumer install (no .git at GA root) — update-check active"
  fi
  # 9c — release-repo wiring (ATRIUM_RELEASE_REPO env → [release].repo). The
  #      config template ships the literal "<owner>/<repo>" placeholder; an empty
  #      OR placeholder value is UNCONFIGURED (release status shows no badge).
  #      Resolution mirrors publish-release.sh repo_slug() (env overrides config).
  local repo_slug=""
  if [[ -n "${ATRIUM_RELEASE_REPO:-}" ]]; then
    repo_slug="${ATRIUM_RELEASE_REPO}"
  else
    # pin atrium_toml_get at ga-core's resolved CONFIG_TOML (env-scoped subshell)
    # so a sandbox GA_CONFIG_TOML override is honored. Read rc masked (advisory).
    # shellcheck disable=SC2311,SC2312
    # GA-ABSORB[handled@the config key drift note of §22]: an unreadable config.toml reads there as every template key absent
    repo_slug="$(ATRIUM_CONFIG_TOML="${CONFIG_TOML}" atrium_toml_get "[release]" "repo" 2>/dev/null || printf '')"
  fi
  if [[ -z "${repo_slug}" || "${repo_slug}" == "<owner>/<repo>" ]]; then
    log "  info : release repo unconfigured ([release].repo unset/placeholder) — release status shows no badge"
  else
    log "  info : release repo configured ([release].repo=${repo_slug})"
  fi
  # 9d — base@install baseline presence (T24). Meaningful on a CONSUMER install
  #      (the next update's 3-anchor diff base); a source-dev tree never captures
  #      one. spine_get_baseline echoes the path / rc 1 when absent. In preflight
  #      (a fresh install has not captured yet — capture runs at run_install's
  #      end) the absence is a note, not a warn (mirrors §7's preflight downgrade).
  local baseline_path
  # spine_get_baseline in an `if` masks set -e by design (the `get` contract —
  # absence is a normal branch, not a thrown failure); SC2310/SC2311 disabled.
  # shellcheck disable=SC2310,SC2311
  if baseline_path="$(spine_get_baseline)"; then
    log "  info : base@install baseline present (${baseline_path})"
  elif [[ -e "${GA_ROOT}/.git" ]]; then
    log "  info : no base@install baseline (source-dev tree — captured on a consumer install)"
  elif [[ "${mode}" == "preflight" ]]; then
    log "  note : no base@install baseline yet — capture runs at the end of this install (preflight advisory)"
  else
    log "  warn : no base@install baseline — run 'glass-atrium install' to capture it (next update falls back to a wider merge base)"
  fi
  # 10. inject-scope-rules shed surface. inject-scope-rules.sh assembles its droppable AGENT-INJECT
  #     marker blocks (budget + wiki-untrusted) under INJECT_CTX_MAX_BYTES; when the assembly still
  #     overruns, a block is shed SILENTLY (Claude Code discards SubagentStart hook stderr), so the
  #     hook persists each shed to a HOME-relative diag log. Two properties of that log decide the
  #     verdict shape here, and getting either wrong emits an unclearable imperative:
  #       · APPEND-ONLY + lifetime-scoped — a count over the whole file asserts a condition that may
  #         have ended months ago, so the verdict is computed over a DATE WINDOW only.
  #       · only a scope-block DROP has a remedy (recompress the AGENT-INJECT source blocks), so only
  #         it warns. block=lesson rows (DROP + PARTIAL) in an existing log come from no current
  #         producer path and have no remedy → lifetime total only (_inject_drop_scan).
  #       · a block=canary DROP costs a trial its delivery, not a rule its reach → counted apart, on
  #         the canary-trial term (§28 reads the ledger half of that surface).
  #     Verdict shape mirrors §9e (age vs TTL, three outcomes). Mutation-free.
  local inject_drop_warns=0 canary_warns=0
  # Must read the SAME root inject-scope-rules.sh writes to: GA_DATA_ROOT/logs (the migrated
  # Tier-A seam = the producer's INJECT_DROP_LOG = HOOK_LOG_DIR) — reader + producer share one root.
  local inject_drop_log="${GA_DATA_ROOT}/logs/inject-scope-rules.diag.log"
  local drop_cutoff="" drop_counts="" win_drop=0 win_canary=0 life_events=0
  # A missing window boundary is the §9e un-ageable case: the condition cannot be ESTABLISHED, so the
  # elif below says so loudly instead of falling back to the lifetime total (which would restate the
  # defect this section exists to remove). SC2310/SC2311 disabled for the whole compound — the
  # helper rc IS the branch, and both helpers are stdout-only (Precondition Loud-Fail Principle:
  # the skip is named, never a silent OK).
  # shellcheck disable=SC2310,SC2311
  if [[ ! -f "${inject_drop_log}" ]]; then
    log "  ok   : no inject-scope-rules drop log (no block-shed events)"
  elif ! drop_cutoff="$(_drop_window_cutoff_date "${INJECT_DROP_WINDOW_DAYS}")"; then
    log "  warn : inject-scope-rules drop log present but un-windowable (${inject_drop_log}) — neither 'date -u -v-Nd' nor 'date -u -d \"N days ago\"' works here, so live sheds cannot be separated from history; install a BSD- or GNU-compatible date(1)"
    inject_drop_warns=1
  else
    # Single stdout line, field order `<scope-block-drop> <canary-shed> <lifetime>` — the
    # multi-field verdict-line precedent already used by snapshot_staleness_scan. A failed scan
    # (no awk, unreadable log) or a malformed line is LOUD, never zeroed into a clean OK.
    local drop_counts_re='^[0-9]+ [0-9]+ [0-9]+$'
    # shellcheck disable=SC2310,SC2311
    if ! drop_counts="$(_inject_drop_scan "${inject_drop_log}" "${drop_cutoff}")" \
      || [[ ! "${drop_counts}" =~ ${drop_counts_re} ]]; then
      log "  warn : inject-scope-rules drop log unclassifiable (${inject_drop_log}) — the awk scan produced no counts, so live sheds cannot be separated from history; check awk(1) and the log's readability"
      inject_drop_warns=1
    else
      # Explicit IFS: the entry point runs under IFS=$'\n\t', which would NOT split this
      # space-separated verdict line into its three fields.
      IFS=' ' read -r win_drop win_canary life_events <<<"${drop_counts}"
      if [[ "${win_drop}" -gt 0 ]]; then
        log "  warn : ${win_drop} inject-scope-rules scope-block drop(s) in the last ${INJECT_DROP_WINDOW_DAYS}d (${inject_drop_log}) — a scope block exceeded INJECT_CTX_MAX_BYTES and was NOT injected into subagents; recompress the AGENT-INJECT source blocks"
        inject_drop_warns="${win_drop}"
        local last_drop=""
        # Latest ACTIONABLE row: win_drop > 0 guarantees one exists inside the window, and the newest
        # non-lesson row is at least that recent. SC2312 — the lib carries no file-scope set -e.
        # shellcheck disable=SC2312
        # GA-ABSORB[handled@the unclassifiable-log warn above]: the awk counts proved the log readable; this only picks the latest row
        last_drop="$(grep 'inject-scope-rules] DROP ' "${inject_drop_log}" 2>/dev/null | grep -v -e 'block=lesson ' -e 'block=canary ' | tail -n1 || true)"
        [[ -n "${last_drop}" ]] && log "         latest: ${last_drop}"
      elif [[ "${life_events}" -gt 0 ]]; then
        log "  ok   : no inject-scope-rules scope-block drops in the last ${INJECT_DROP_WINDOW_DAYS}d (${life_events} historical event(s) on record in ${inject_drop_log})"
      else
        log "  ok   : no inject-scope-rules block-shed events recorded"
      fi
      if [[ "${win_canary}" -gt 0 ]]; then
        log "  warn : ${win_canary} canary shed(s) in the last ${INJECT_DROP_WINDOW_DAYS}d (${inject_drop_log}) — a treatment-arm spawn lost its canary block, so the trial lost delivery on it; every droppable rule block was already out of the assembly, so the emit and meter blocks, the capped canary and the drop marker alone exceeded the injection ceiling — check for a lowered INJECT_SCOPE_RULES_CTX_MAX_BYTES or grown emit/meter text in hooks/inject-scope-rules.sh"
        canary_warns=$((canary_warns + win_canary))
        local last_canary=""
        # shellcheck disable=SC2312
        # GA-ABSORB[handled@the unclassifiable-log warn above]: the awk counts proved the log readable; this only picks the latest row
        last_canary="$(grep 'inject-scope-rules] DROP .*block=canary ' "${inject_drop_log}" 2>/dev/null | tail -n1 || true)"
        [[ -n "${last_canary}" ]] && log "         latest: ${last_canary}"
      fi
    fi
  fi

  # 10b. The split scope-rule channel — SubagentStart slots (inject-scope-rules.sh keeps the marker
  #      blocks; each inject-scope-part-NN.sh carries one part). Three questions §6
  #      structurally cannot answer, because §6 asks settings.json about each DECLARED row one at a
  #      time and knows nothing about what the chunker itself needs:
  #        i.   are the part slots BOUND? The deploy wires bindings through update.sh ->
  #             update_wire_hooks_post_apply -> the launcher's wire-hooks subcommand, and a missing
  #             or non-executable launcher there is a WARN with exit 0 — files applied, bindings NOT
  #             reconciled. That lands every part wrapper on disk, NONE of them bound, and every
  #             agent receiving the marker-block slot alone. §6 reports one unrelated-looking
  #             dormant line per part slot; nothing else names that shape.
  #        ii.  does the declared row count match the chunker's own slot constant? A part addressed
  #             above the last declared slot is computed and discarded with no slot left to run and
  #             report its own absence — the one class that MUST be checked from outside.
  #        iii. is an agent's assembled total approaching the envelope? The per-hook cap is enforced
  #             per part; the envelope is a whole-spawn property no single part can see.
  #      Every verdict is a warn: a quiet channel is an investigation, never a reason to abort an
  #      install through the preflight alias. An unreadable core is BLIND, never ok (§16 precedent).
  #      The slot constant and the soft envelope are both read FROM the core (--audit), never
  #      re-declared here: a reader carrying its own copy of a producer's number can only ever
  #      report clean once the two drift. The core's warning vocabulary is NOT read — this section
  #      invokes no --print-events and consumes no event token — so a reader that wants to report
  #      the chunker's own events is REQUIRED to read them from there rather than re-declare them.
  #      The audit runs against GA_ROOT rather than its own default, so the totals describe the
  #      install under inspection.
  local inject_slot_warns=0
  local chunk_core="${GA_ROOT}/hooks/lib/inject_chunk.py"
  local slot_declared=0 slot_bound=0 slot_readable=0
  local slot_binding slot_event slot_hook slot_matcher slot_path
  for slot_binding in "${EXPECTED_HOOK_BINDINGS[@]}"; do
    IFS=$'\t' read -r slot_event slot_hook slot_matcher <<<"${slot_binding}"
    [[ "${slot_event}" == "SubagentStart" ]] || continue
    case "${slot_hook}" in
      inject-scope-part-[0-9][0-9].sh) ;;
      *) continue ;;
    esac
    slot_declared=$((slot_declared + 1))
    slot_path="${GA_ROOT}/hooks/${slot_hook}"
    [[ -f "${slot_path}" ]] && slot_readable=$((slot_readable + 1))
    if [[ -f "${SETTINGS_JSON}" ]] && command -v jq >/dev/null 2>&1; then
      # shellcheck disable=SC2310,SC2311,SC2312
      if [[ "$(is_hook_bound "${slot_event}" "${slot_hook}" "${slot_matcher}")" == "yes" ]]; then
        slot_bound=$((slot_bound + 1))
      fi
    fi
  done

  # Delivery preconditions a bound slot needs at spawn, probed once for the audit and the bound-slot
  # check below. RUNNABLE, not merely on PATH: a python3 shim that cannot execute passes `command -v`
  # yet makes the core exit non-zero, and the slot delivers nothing. The registry is the file the core
  # itself reads (GA_CHUNK_REGISTRY overrides it there too); without jq only readability is checked.
  local slot_python_ok=0 slot_registry_ok=0
  local slot_registry="${GA_CHUNK_REGISTRY:-${GA_ROOT}/agent-registry.json}"
  python3 -I -c 'import sys' >/dev/null 2>&1 && slot_python_ok=1
  if [[ -r "${slot_registry}" ]]; then
    if ! command -v jq >/dev/null 2>&1 \
      || jq -e '.agents | type == "object"' "${slot_registry}" >/dev/null 2>&1; then
      slot_registry_ok=1
    fi
  fi

  local slot_audit="" slot_constant=""
  # shellcheck disable=SC2310,SC2311,SC2312
  if [[ ! -f "${chunk_core}" ]]; then
    log "  warn : split scope-rule channel BLIND — the chunker core is absent (${chunk_core}), so the slot constant and the per-agent totals cannot be read; ${slot_declared} part-slot binding row(s) are declared and unverifiable"
    inject_slot_warns=$((inject_slot_warns + 1))
  elif [[ "${slot_python_ok}" -ne 1 ]]; then
    log "  warn : split scope-rule channel BLIND — no runnable python3, so the chunker core cannot be asked for its slot count"
    inject_slot_warns=$((inject_slot_warns + 1))
  # GA-ABSORB[handled@this elif's BLIND warn]: stderr only — the rc routes to that row
  elif ! slot_audit="$(GA_CHUNK_RULES_ROOT="${GA_ROOT}" python3 "${chunk_core}" --audit 2>/dev/null)" || [[ -z "${slot_audit}" ]]; then
    log "  warn : split scope-rule channel BLIND — the chunker core produced no audit (${chunk_core} --audit); the agent-registry is likely unreadable, so neither the slot count nor any assembled total can be established"
    inject_slot_warns=$((inject_slot_warns + 1))
  else
    slot_constant="$(printf '%s\n' "${slot_audit}" | awk 'NR==1 { for (i=1;i<=NF;i++) if (substr($i,1,6)=="slots=") print substr($i,7) }')"
    if [[ ! "${slot_constant}" =~ ^[0-9]+$ ]]; then
      log "  warn : split scope-rule channel BLIND — the chunker audit header carries no parsable slots= field; the declared/needed comparison cannot be made"
      inject_slot_warns=$((inject_slot_warns + 1))
    elif [[ "${slot_declared}" -ne "${slot_constant}" ]]; then
      log "  warn : injector slot-count drift — ${slot_declared} part-slot binding row(s) in EXPECTED_HOOK_BINDINGS vs the chunker's slots=${slot_constant}; parts above ${slot_declared} reach no slot and are discarded with nothing left to report them"
      log "         fix: add or remove hooks/inject-scope-part-NN.sh plus its SubagentStart row in lib/ga-env.sh until the two agree"
      inject_slot_warns=$((inject_slot_warns + 1))
    else
      log "  ok   : injector slot count agrees — ${slot_declared} part-slot binding row(s), chunker slots=${slot_constant}"
    fi

    # Delivery mode. Both modes are named with where the mode was set, because the audit totals
    # read below describe an index plus core sections in one and the printed corpus in the other,
    # and `source=default` against a config.toml path is how a reader tells an install that never
    # set the key from one that carries an explicit value. A setting that is not a mode is a warn:
    # the core delivers inline then and records it on its own sink only, at the next spawn.
    local slot_mode=""
    # GA-ABSORB[handled@the case below]: stderr only — an empty line matches neither arm and the audit above already proved the core runs
    slot_mode="$(GA_CHUNK_RULES_ROOT="${GA_ROOT}" python3 "${chunk_core}" --print-mode 2>/dev/null)" || slot_mode=""
    case "${slot_mode}" in
      *" setting=invalid "*)
        log "  warn : scope-rule delivery mode is set to a value that is neither inline nor reference (${slot_mode#* setting=invalid }) — every spawn receives the inline delivery"
        log "         fix: set [hooks] scope_rules = \"inline\" or \"reference\" in config.toml"
        inject_slot_warns=$((inject_slot_warns + 1))
        ;;
      "mode=reference "*)
        log "  ok   : scope rules are delivered by reference (${slot_mode#* setting=valid }) — the totals audited here are the index and core sections a spawn receives"
        ;;
      "mode=inline "*)
        log "  ok   : scope rules are printed in full (${slot_mode#* setting=valid }) — an explicit setting; with no [hooks] scope_rules key a spawn receives the index and core sections instead"
        ;;
      *) ;;
    esac

    # Whole-spawn capacity, two reads of the SAME audit and two different questions.
    #
    # The envelope read compares each agent's source DEMAND against the core's own soft= field —
    # never its delivered total. The delivered sum drops whatever overflowed the slots, so it
    # cannot show demand past what the channel carries: read off it, the agent furthest over
    # reads as no further over than the channel's capacity, which is the detector-shaped-hole
    # class this section exists to avoid.
    #
    # The overflow read compares chunks (needed) against slots (available). It duplicates no
    # producer work: the chunker records its own OVERFLOW event on its sink, but that row is
    # written at spawn time by part 1 alone, so an install that has spawned nothing since the
    # corpus grew has the condition and no row. This read has neither dependency.
    local slot_soft slot_over slot_overflow
    slot_soft="$(printf '%s\n' "${slot_audit}" | awk 'NR==1 { for (i=1;i<=NF;i++) if (substr($i,1,5)=="soft=") print substr($i,6) }')"
    if [[ "${slot_soft}" =~ ^[0-9]+$ ]]; then
      slot_over="$(printf '%s\n' "${slot_audit}" | awk -v soft="${slot_soft}" '
        NR == 1 { next }
        {
          agent = ""; demand = -1
          for (i = 1; i <= NF; i++) {
            if (substr($i, 1, 6) == "agent=") { agent = substr($i, 7) }
            else if (substr($i, 1, 7) == "demand=") { demand = substr($i, 8) + 0 }
          }
          if (demand >= soft) { printf "%s(%d) ", agent, demand }
        }')"
      if [[ -n "${slot_over}" ]]; then
        log "  warn : scope-rule source demand at or above the ${slot_soft}-unit soft envelope for: ${slot_over% } — a MARGIN, not a measured overflow (the envelope figure rests on one host probe); cut a member source while there is still room"
        inject_slot_warns=$((inject_slot_warns + 1))
      fi
    fi
    slot_overflow="$(printf '%s\n' "${slot_audit}" | awk -v slots="${slot_constant}" '
      NR == 1 { next }
      {
        agent = ""; chunks = -1
        for (i = 1; i <= NF; i++) {
          if (substr($i, 1, 6) == "agent=") { agent = substr($i, 7) }
          else if (substr($i, 1, 7) == "chunks=") { chunks = substr($i, 8) + 0 }
        }
        if (slots ~ /^[0-9]+$/ && chunks > slots + 0) { printf "%s(%d) ", agent, chunks }
      }')"
    if [[ -n "${slot_overflow}" ]]; then
      log "  warn : scope-rule parts needed exceed the ${slot_constant} available slot(s) for: ${slot_overflow% } — the last delivered part names what it displaced, so the content is recoverable by Read, not lost; cut a member source or add a slot"
      inject_slot_warns=$((inject_slot_warns + 1))
    fi
  fi

  # Wrapper presence. §6 deliberately leaves an absent hook file to the §4/§7 deploy-presence class
  # (test/doctor-hook-bindings.bats pins that partition, so asserting it there would double-report
  # the same defect). What is new here is the CHANNEL consequence: a part wrapper that missed the
  # manifest is bound, absent, and costs exactly one part of every agent's scope rules, with the
  # remaining slots healthy enough that nothing else looks wrong.
  if [[ "${slot_declared}" -gt 0 && "${slot_readable}" -lt "${slot_declared}" ]]; then
    log "  warn : ${slot_readable} of ${slot_declared} scope-rule part wrapper(s) present under ${GA_ROOT}/hooks — each absent wrapper costs every agent the part it carries, and the surviving slots still read correctly on their own"
    log "         fix: redeploy through the sanctioned updater; a wrapper missing from manifest.json .files is never bundled"
    inject_slot_warns=$((inject_slot_warns + 1))
  fi

  # Binding reconciliation. Declared-but-unbound is the post-deploy signature above; it is reported
  # here as ONE named shape rather than left as N unrelated §6 dormant lines.
  if [[ "${slot_declared}" -gt 0 ]]; then
    if [[ ! -f "${SETTINGS_JSON}" ]] || ! command -v jq >/dev/null 2>&1; then
      : # §6 already said settings.json / jq is unavailable; a second line would restate it.
    elif [[ "${slot_bound}" -eq 0 ]]; then
      log "  warn : NONE of the ${slot_declared} scope-rule part slots is bound (${slot_readable} of ${slot_declared} wrapper file(s) present on disk) — every agent receives the marker-block slot ALONE and no scope-rule body at all; this is the signature of an apply that landed the files and never reconciled the bindings (update.sh warns and exits 0 when the launcher is missing or non-executable)"
      log "         fix: run \`glass-atrium wire-hooks\`, then start a NEW session — Claude Code snapshots hook bindings at session start"
      inject_slot_warns=$((inject_slot_warns + 1))
    elif [[ "${slot_bound}" -lt "${slot_declared}" ]]; then
      log "  warn : ${slot_bound} of ${slot_declared} scope-rule part slots bound — parts carried by the unbound slots reach no agent, and each part reads correctly alone so the gap is invisible from the transcript"
      log "         fix: run \`glass-atrium wire-hooks\`, then start a NEW session"
      inject_slot_warns=$((inject_slot_warns + 1))
    else
      log "  ok   : all ${slot_declared} scope-rule part slots bound"
    fi
  fi

  # Bound but undeliverable. The marker-block slot carries no scope-rule text, so the part slots are
  # the ONLY scope-rule channel: a bound slot that cannot run leaves every agent with no scope-rule
  # body, and the seam records that on its sink alone, never in front of an operator.
  if [[ "${slot_bound}" -gt 0 ]]; then
    local slot_blockers=""
    [[ "${slot_python_ok}" -eq 1 ]] || slot_blockers="no runnable python3 (the seam skips the slot or the core exits)"
    if [[ "${slot_registry_ok}" -ne 1 ]]; then
      slot_blockers="${slot_blockers:+${slot_blockers}; }the agent-registry is unreadable (${slot_registry}), so the core renders a 'Scope rules NOT delivered' prelude instead of any member body"
    fi
    if [[ -n "${slot_blockers}" ]]; then
      log "  warn : ${slot_bound} scope-rule part slot(s) bound but undeliverable — ${slot_blockers}; the marker-block slot carries no scope-rule text, so every agent receives no scope-rule body at all"
      log "         fix: install a runnable python3 on the hook PATH and restore a parseable agent-registry.json, then start a NEW session"
      inject_slot_warns=$((inject_slot_warns + 1))
    fi
  fi

  # 11. launchd deploy-drift gate (recurrence guard for the stale-deployed PATH incident). The plist
  #     renderer (render-launchd-plists.sh) is RENDER-ONLY (T32): it writes plists into RENDERED_PLIST_DIR
  #     but NEVER deploys/reloads them — deploy+reload is a SEPARATE step (load_launchd_jobs / --load-launchd).
  #     So a renderer change (e.g. a PATH fix) that is re-rendered but NEVER re-deployed leaves the plists
  #     ACTUALLY LOADED under ${LAUNCH_AGENTS} diverged from what the current renderer produces — the jobs
  #     run for days on stale content (the exact PATH-drift incident). Render-time probe_launchd_deps()
  #     guards only render-time resolvability, NOT this deploy gap. Detect it: re-render the CURRENT
  #     expected plists into a TEMP dir (GA_PLIST_OUT override — side-effect-free per the render-only
  #     contract, never touches RENDERED_PLIST_DIR) and sha256-compare each DEPLOYED plist against its
  #     temp-rendered twin. A mismatch is advisory-but-loud (feeds `warns`, never a hard FAIL — same
  #     treatment as §8 manifest drift): a legitimately-drifted deployed install is FLAGGED, not failed.
  #     Mutation-free w.r.t. install state (temp scratch render + read-only compare; the temp dir is
  #     removed after). Skips are LOUD, never silent OKs (Precondition Loud-Fail Principle): NO deployed
  #     com.glass-atrium plists (not-yet-loaded install) is a CLEAN skip (not a warn); a missing renderer,
  #     no sha tool, or a failed reference-render is a WARN-style skip.
  local launchd_drift=0
  local deployed_count=0 ld_job ld_label
  for ld_job in "${LAUNCHD_JOBS[@]}"; do
    ld_label="${LAUNCHD_LABEL_PREFIX}.${ld_job}"
    [[ -f "${LAUNCH_AGENTS}/${ld_label}.plist" ]] && deployed_count=$((deployed_count + 1))
  done
  if [[ "${deployed_count}" -eq 0 ]]; then
    log "  ok   : no deployed com.glass-atrium launchd plists in the active roster (not-yet-loaded install — deploy-drift check skipped)"
  elif [[ ! -f "${PLIST_RENDERER}" ]]; then
    log "  warn : launchd deploy-drift check skipped — plist renderer missing (${PLIST_RENDERER})"
  else
    local ld_sha=()
    # empty resolver → read hits EOF (rc 1); || true keeps set -e off so the empty-array loud-skip fires.
    # IFS prefix scopes space+tab splitting to THIS read only — the launcher's strict IFS=$'\n\t'
    # otherwise keeps `shasum -a 256` as one array word → an unrunnable command name.
    # shellcheck disable=SC2310
    # GA-ABSORB[handled@the empty-array skip row below]: an empty resolver hits EOF, and the empty array is the loud skip
    IFS=$' \t' read -ra ld_sha < <(_resolve_sha256_cmd) || true
    if [[ "${#ld_sha[@]}" -eq 0 ]]; then
      log "  warn : launchd deploy-drift check skipped — no shasum/sha256sum for plist comparison"
    else
      local ld_tmp
      ld_tmp="$(mktemp -d -t ga-doctor-launchd.XXXXXX)"
      # A failed mktemp leaves ld_tmp EMPTY; the renderer resolves an empty GA_PLIST_OUT via
      # ${GA_PLIST_OUT:-<default>} to its PRODUCTION default (<GA root>/rendered/launchd), so rendering
      # with an empty ld_tmp would MUTATE the live rendered dir — violating §11's temp-isolation /
      # render-only contract. The end-of-block cleanup already guards the same [-n && -d]; guard it
      # BEFORE the render too. A missing temp dir is a LOUD skip (Precondition Loud-Fail), never a
      # false OK or a live write.
      if [[ -z "${ld_tmp}" || ! -d "${ld_tmp}" ]]; then
        log "  warn : launchd deploy-drift check skipped — temp render dir unavailable (mktemp failed)"
      # Re-render the current expected plists into the temp dir. GA_PLIST_OUT redirects the write
      # (render-only contract → RENDERED_PLIST_DIR untouched); GA_CONFIG_TOML pins THIS install's
      # config (same input load_launchd_jobs deployed from); GA_SKIP_DEP_PROBE silences the same-host
      # tool probe. A render failure (config missing/invalid, lint, path-leak) is a LOUD skip, never a
      # false OK — its non-zero exit routes to the else branch.
      elif GA_CONFIG_TOML="${CONFIG_TOML}" GA_PLIST_OUT="${ld_tmp}" GA_SKIP_DEP_PROBE=1 \
        bash "${PLIST_RENDERER}" >/dev/null 2>&1; then
        # launchd_deploy_drift logs each drift to stderr + echoes the drift count (stdout verdict).
        # shellcheck disable=SC2311,SC2312
        launchd_drift="$(launchd_deploy_drift "${ld_tmp}" "${ld_sha[@]}")"
        if [[ "${launchd_drift}" -eq 0 ]]; then
          log "  ok   : ${deployed_count} deployed launchd plist(s) match the current renderer output"
        else
          log "  ---- ${launchd_drift} stale-deployed launchd plist(s) — run 'glass-atrium reload-launchd' to redeploy ----"
        fi
      else
        log "  warn : launchd deploy-drift check skipped — reference re-render failed (config missing/invalid? run 'glass-atrium render-plists')"
      fi
      # shellcheck disable=SC2310  # guard verdict branched on — a refusal is a skip, never an abort
      if ga_guard_path "${ld_tmp}"; then rm -rf -- "${ld_tmp:?}"; fi
    fi
  fi
  # retired labels: presence-only, outside the skips above — the renderer no longer writes their plists
  local launchd_retired
  # launchd_retired_deployed logs each deployed retired plist to stderr + echoes the count (stdout verdict).
  # shellcheck disable=SC2311
  launchd_retired="$(launchd_retired_deployed)"
  launchd_drift=$((launchd_drift + launchd_retired))
  local launchd_node_missing
  # launchd_node_bin_probe logs a missing node_bin to stderr + echoes the count (stdout verdict).
  # shellcheck disable=SC2311
  launchd_node_missing="$(launchd_node_bin_probe)"
  launchd_drift=$((launchd_drift + launchd_node_missing))
  local launchd_unloaded=0
  if [[ "${deployed_count}" -gt 0 ]]; then
    # shellcheck disable=SC2311
    launchd_unloaded="$(launchd_unloaded_probe)"
  fi

  # 12. domain-data separation (D6) — relocation correctness. Asserts the new HOME-anchored runtime
  #     root (GA_DATA_ROOT/data) landed AND warns on stale Tier-A leftovers still under the legacy
  #     claude root. Tier-A-ENUMERATED (never a blanket ~/.claude sweep): the deferred Tier-B monitor
  #     logs + the nested Tier-C data/update stay under ~/.claude by design, so they are NOT in the
  #     enumeration and never false-trip the stale warn. Mutation-free; advisory (warn, never a FAIL —
  #     a not-yet-migrated system is a valid transitional state, remediated by the migration op).
  local data_sep_stale=0
  if [[ -d "${GA_DATA_ROOT}/data" ]]; then
    log "  ok   : runtime data root present at new location (${GA_DATA_ROOT}/data)"
  fi
  # data_sep_leftover_scan logs each stale leftover to stderr + echoes the count (stdout verdict).
  # shellcheck disable=SC2311
  data_sep_stale="$(data_sep_leftover_scan "${TARGET_HOME}")"
  if [[ "${data_sep_stale}" -eq 0 ]]; then
    log "  ok   : no stale Tier-A stores under legacy root (${TARGET_HOME})"
  else
    log "  ---- ${data_sep_stale} stale Tier-A store(s) under ${TARGET_HOME} — run scripts/migrate-claude-to-ga-data.sh to relocate ----"
  fi

  # 13. live recovery-repo snapshot staleness (surfacing complement of scripts/snapshot-live-repos.sh).
  #     The install carries per-directory git repositories whose ONLY job is to be an operator restore
  #     point. The updater is deliberately git-free (zero git invocations in scripts/update.sh, so the
  #     no-.git consumer install stays supported), so a deploy NEVER commits into them: their HEAD
  #     silently falls behind the deployed release and a restore rolls the directory BACKWARD instead of
  #     forward. Surface that drift; the fix is a separate deliberate reconcile run, never a write from
  #     here (mutation-free like every other section — this check stages/commits nothing).
  #     A DIRTY working tree is the AUTHORITATIVE staleness signal: on a clean tree on-disk == index ==
  #     HEAD for every tracked path, so a HEAD-vs-mtime comparison there can only invent false staleness
  #     (a symlink-farm redeploy or a touch flips the sign with byte-identical content) — the recency lag
  #     is therefore a DETAIL line on an already-dirty repo, never an independent verdict.
  #     A repo directory that is absent or carries no .git is the git-less consumer install: reported
  #     not-applicable, never a warn (fail-open). WARN-only either way (doctor still PASSes on §1-12).
  #     A control-character path rides a SECOND counter, never the staleness one: the staleness
  #     remediation IS a snapshot run, and a snapshot no-ops on a file-less pathological tree — folding
  #     it into the stale count would prescribe a fix that cannot work, on the dangerous side.
  local snapshot_stale=0 snapshot_path_anomaly=0 snapshot_counts
  # snapshot_staleness_scan logs each per-repo verdict to stderr + echoes BOTH totals on one stdout
  # line, field order `<stale> <path_anomaly>` (single-line verdict precedent: _resolve_sha256_cmd).
  # shellcheck disable=SC2311
  snapshot_counts="$(snapshot_staleness_scan "${GA_ROOT}")"
  snapshot_stale="${snapshot_counts%% *}"
  snapshot_path_anomaly="${snapshot_counts##* }"
  if [[ "${snapshot_stale}" -eq 0 ]]; then
    log "  ok   : no live recovery-repo snapshot staleness"
  else
    log "  ---- ${snapshot_stale} live recovery repo(s) need a snapshot — run 'bash ${GA_ROOT}/scripts/snapshot-live-repos.sh' (a stale HEAD restores the install BACKWARD) ----"
  fi
  if [[ "${snapshot_path_anomaly}" -ne 0 ]]; then
    log "  ---- ${snapshot_path_anomaly} live recovery repo(s) carry a control-character path (file-less pathological tree) — NOT staleness: a snapshot run would no-op; inspect the path named above and remove the empty tree once verified ----"
  fi

  # 14. autoagent apply-abort surface. daemon-apply.sh persists ONE abort row per abort into the
  #     daily applied-log JSONL; every such row carries the same `abort` literal (why:
  #     _apply_abort_scan below) and its own `reason`. That row is the only durable trace of an
  #     abort: stderr survives only in a rotated launchd log, so without this section an aborted
  #     apply stage is invisible once the cycle ends. FAIL rather than warn — an install whose daemon
  #     has stopped applying is a live condition with a concrete remedy, not an advisory.
  #     SUPERSESSION, not counting: a later row that is neither an abort nor gate-skipped means a
  #     subsequent cycle got far enough to write one, so the older abort is history. Supersession is
  #     that set rather than a landed patch, because a recovered daemon with nothing eligible to apply
  #     never lands one (see _apply_abort_scan). The verdict is therefore the LAST apply-relevant
  #     event in the window (append-only rows + date-ordered filenames make that a single ordered
  #     scan), never an abort tally — a tally would keep asserting a condition that already cleared.
  local apply_abort_fail=0
  local apply_reports_dir="${DOCTOR_AUTH_REPORTS_DIR:-${GA_DATA_ROOT:-${HOME}/.glass-atrium}/data/daemon-reports}"
  local abort_cutoff="" abort_scan="" abort_state="" abort_row="" abort_cause=""
  # shellcheck disable=SC2310,SC2311
  if [[ ! -d "${apply_reports_dir}" ]]; then
    log "  ok   : no autoagent daemon-reports dir (no apply cycles recorded)"
  elif ! abort_cutoff="$(_drop_window_cutoff_date "${APPLY_ABORT_WINDOW_DAYS}")"; then
    log "  warn : apply-abort rows present but un-windowable (${apply_reports_dir}) — neither 'date -u -v-Nd' nor 'date -u -d \"N days ago\"' works here, so a live abort cannot be separated from history; install a BSD- or GNU-compatible date(1)"
    apply_abort_fail=1
  else
    # Two stdout lines: the verdict token, then the abort row itself (empty on a non-abort verdict).
    # shellcheck disable=SC2311
    abort_scan="$(_apply_abort_scan "${apply_reports_dir}" "${abort_cutoff}")"
    abort_state="$(printf '%s\n' "${abort_scan}" | sed -n '1p')"
    abort_row="$(printf '%s\n' "${abort_scan}" | sed -n '2p')"
    case "${abort_state}" in
      abort)
        # The row's `reason` picks the clause; the generic one blames a gate or loop that did run.
        # Exit 26's row names no cause, so its clause points at the producer's stderr line.
        case "${abort_row}" in
          *'"reason":"backlog_anomaly"'*)
            abort_cause="the apply loop refused to drain an eligible-pending backlog above the anomaly threshold; drain or correct core.autoagent_proposals (a generation runaway floods it), then let the next cycle apply"
            ;;
          *'"reason":"apply_record_table_unconfirmed"'*)
            abort_cause="the apply-record table core.autoagent_apply_records could not be confirmed, so nothing was applied; run the pending monitor migration ('glass-atrium db-setup'), then let the next cycle apply"
            ;;
          *'"reason":"apply_record_failed"'*)
            abort_cause="a patch landed and its row is applied, but its database record was not written — the JSONL applied row holds the record, so nothing re-applies; the cause is only on the daemon's 'apply record NOT written cause=' stderr line (patch_source backlog: ~/.glass-atrium/logs/autoagent-daemon-loop.log · single: the monitor log for an Approve), fix it, then let the next cycle drain the rest"
            ;;
          *)
            abort_cause="the daemon has not reached its apply loop since; fix the named cause, then let the next cycle re-open the gate"
            ;;
        esac
        log "  FAIL : autoagent apply aborted in the last ${APPLY_ABORT_WINDOW_DAYS}d with no later non-abort row to supersede it — a row marked \"gate\":\"skipped\" does not supersede (${apply_reports_dir}) — ${abort_cause}"
        log "         abort row: ${abort_row}"
        apply_abort_fail=1
        ;;
      clean) log "  ok   : autoagent apply abort superseded by a later non-abort row not marked \"gate\":\"skipped\" (last ${APPLY_ABORT_WINDOW_DAYS}d)" ;;
      none) log "  ok   : no autoagent apply aborts in the last ${APPLY_ABORT_WINDOW_DAYS}d" ;;
      *)
        log "  warn : autoagent applied-log unclassifiable (${apply_reports_dir}) — the scan produced no verdict, so an abort cannot be separated from a clean cycle; check awk(1) and the log's readability"
        apply_abort_fail=1
        ;;
    esac
  fi
  [[ "${apply_abort_fail}" -eq 0 ]] || fail=1

  # 15. agent-body merge-decline surface. scripts/update.sh declines a deploy of any agent body whose
  #     EDITABLE-region merge conflicts, keeps the LOCAL body, and persists one entry per decline into
  #     an append-only record — but nothing read that record, so the divergence it names (local body
  #     ahead of the base store) reached an operator only through a deploy line that scrolls past.
  #     FAIL rather than warn on an in-window entry: the decline itself is a CORRECT outcome, yet the
  #     prescribed remedy is a HAND repair (re-apply the local edit onto the new base, then re-sync),
  #     and a warn leaves a prescribed repair permanently optional. The window is what keeps that from
  #     becoming a forever-red: an aged entry is history and reports `note`, never a failure.
  #     An in-window entry is RESOLVED when its body now sits at the release anchor — live body equal
  #     to its base-store entry at the release hash but for the frontmatter lines the update carry pass
  #     keeps (_get_body_anchor_state), the state a sanctioned reset or a later landed merge leaves.
  #     Limit, by design: a hand repair that keeps local edits never equals the base, so it stays FAIL
  #     until the entry ages out.
  local decline_fail=0
  local decline_log="" decline_cutoff="" decline_scan="" decline_counts="" decline_body=""
  local decline_in=0 decline_out=0 decline_malformed=0 decline_repaired=0 decline_open=0
  local decline_open_body="" decline_notes="" decline_note="" anchor_reason="" anchor_rc=0
  # shellcheck disable=SC2310,SC2311
  decline_log="$(_decline_record_path)"
  # shellcheck disable=SC2310,SC2311
  if [[ ! -f "${decline_log}" ]]; then
    log "  ok   : no agent-body merge declines recorded (${decline_log})"
  elif ! decline_cutoff="$(_drop_window_cutoff_date "${DECLINE_WINDOW_DAYS}")"; then
    log "  warn : merge-decline entries present but un-windowable (${decline_log}) — neither 'date -u -v-Nd' nor 'date -u -d \"N days ago\"' works here, so an un-repaired decline cannot be separated from history; install a BSD- or GNU-compatible date(1)"
    decline_fail=1
  else
    # Line 1: `<in-window> <out-of-window> <malformed>`; each later line: one in-window body.
    # shellcheck disable=SC2311
    decline_scan="$(_decline_scan "${decline_log}" "${decline_cutoff}")"
    decline_counts="$(printf '%s\n' "${decline_scan}" | sed -n '1p')"
    # Explicit IFS: the entry point runs under IFS=$'\n\t', which would NOT split this
    # space-joined count line (same reason as the §10 drop-count read).
    IFS=' ' read -r decline_in decline_out decline_malformed <<<"${decline_counts}"
    if [[ "${decline_in}" -gt 0 ]]; then
      while IFS= read -r decline_body; do
        anchor_rc=0
        # shellcheck disable=SC2311
        anchor_reason="$(_get_body_anchor_state "${decline_body}")" || anchor_rc=$?
        if [[ "${anchor_rc}" -eq 0 ]]; then
          decline_repaired=$((decline_repaired + 1))
          continue
        fi
        [[ -n "${decline_open_body}" ]] || decline_open_body="${decline_body}"
        if [[ "${anchor_rc}" -eq 2 ]]; then
          decline_notes+="${decline_body} not comparable — ${anchor_reason}"$'\n'
        fi
      done <<<"${decline_scan#*$'\n'}"
    fi
    # Every row not PROVEN at its release anchor stays open — an unreadable row never clears itself.
    decline_open=$((decline_in - decline_repaired))
    if [[ "${decline_open}" -gt 0 ]]; then
      log "  FAIL : ${decline_open} agent body/bodies declined a merge in the last ${DECLINE_WINDOW_DAYS}d and the local copy was kept (${decline_log}) — the live body is diverged from the base store until it is hand-repaired: re-apply the local edit onto the new base, then re-sync the base store"
      log "         declined body: ${decline_open_body}"
      while IFS= read -r decline_note; do
        if [[ -n "${decline_note}" ]]; then
          log "  note : ${decline_note}"
        fi
      done <<<"${decline_notes}"
      decline_fail=1
    fi
    if [[ "${decline_repaired}" -gt 0 ]]; then
      log "  note : ${decline_repaired} in-window decline(s) repaired — live body matches its base-store entry at the release hash, sanctioned carry-pass frontmatter lines aside (reset or landed) (${decline_log})"
    elif [[ "${decline_open}" -gt 0 ]]; then
      : # verdict already reported above
    elif [[ "${decline_out}" -gt 0 ]]; then
      log "  note : ${decline_out} agent-body merge decline(s) recorded, all older than ${DECLINE_WINDOW_DAYS}d (${decline_log}) — history, not a live divergence (advisory)"
    elif [[ "${decline_malformed}" -eq 0 ]]; then
      # Gated on the malformed count: a record holding ONLY a truncated line is not empty, and
      # reporting it as such would contradict the note the next block emits.
      log "  ok   : merge-decline record present but carries no entries (${decline_log})"
    fi
    # Additive, never a substitute for the verdict above: a truncated entry names no body, so the
    # window and the prescribed repair cannot be derived from it — but it is still an entry the
    # updater wrote, and reporting the record clean over it is the silence this line removes.
    if [[ "${decline_malformed}" -gt 0 ]]; then
      log "  note : ${decline_malformed} merge-decline entry/entries carry fewer than 3 tab-separated fields (${decline_log}) — no body name and no timestamp to age them by; inspect the record by hand"
    fi
  fi
  [[ "${decline_fail}" -eq 0 ]] || fail=1

  # 16. recording-channel liveness — the SECOND surface for the monitor's channel watchdog. The
  #     channel that carried most recorded outcomes once fell to zero and stayed there for over a
  #     day; nothing watched, so the resulting gap read as a quality regression on the dashboard.
  #     The verdict is NOT recomputed here: this section reads `alerting` off
  #     /api/outcomes/channel-liveness and reports the names, so the eligibility floor and the
  #     silence bound have exactly one definition (the route's) rather than two literals that agree
  #     until one is tuned. WARN, never FAIL: the remedy is an investigation of the recorder, and a
  #     quiet channel must not abort an install through the preflight alias.
  #     TWO counters, deliberately not one: `channel_silent` counts channels the route named, while
  #     `channel_blind` counts the distinct condition of this surface being unable to read a verdict
  #     at all. Folding the second into the first would report "1 channel-silent" for a run in which
  #     zero channels are silent and the reader is broken.
  local channel_silent=0 channel_blind=0
  local liveness_port="" liveness_raw="" liveness_code="" liveness_json="" liveness_alerting="" liveness_line=""
  local liveness_detail=""
  # shellcheck disable=SC2016,SC2310,SC2311  # jq programs, not shell; each capture's rc IS its branch's verdict
  if ! command -v curl >/dev/null 2>&1 || ! command -v jq >/dev/null 2>&1; then
    log "  note : curl or jq absent — recording-channel liveness not read (advisory)"
  # GA-ABSORB[handled@this elif's port-unresolvable note]: stderr only — the rc routes to that row
  elif ! liveness_port="$(atrium_monitor_port 2>/dev/null)"; then
    log "  note : monitor port unresolvable — recording-channel liveness not read (advisory)"
  # No --fail: it collapses every non-2xx into curl's generic failure exit, and the two cases need
  # different reports. A transport failure means the monitor is not answering; a non-2xx means it IS
  # answering and this route is not there — which is a partial deploy, exactly the state a doctor
  # exists to name rather than to disguise as a monitor being down. The status rides on its own
  # trailing line so a body that fails to parse cannot swallow it.
  # -q first and --noproxy '*': the route is on this machine — no curl config file, no proxy in between.
  elif ! liveness_raw="$(curl -q --noproxy '*' -s --connect-timeout 2 --max-time 5 -w '\n%{http_code}' \
    "http://127.0.0.1:${liveness_port}/api/outcomes/channel-liveness" 2>/dev/null)"; then # GA-ABSORB[handled@this elif's monitor-not-answering note]: stderr only — the rc routes to that row
    log "  note : monitor not answering on :${liveness_port} — recording-channel liveness not read (advisory)"
  elif
    liveness_code="${liveness_raw##*$'\n'}"
    liveness_json="${liveness_raw%$'\n'*}"
    [[ "${liveness_code}" != 2[0-9][0-9] ]]
  then
    log "  warn : monitor answered HTTP ${liveness_code} for /api/outcomes/channel-liveness on :${liveness_port} — the monitor is up but does not carry this route, so the watchdog's second surface is blind"
    log "         remedy: the deployed monitor predates the route — rebuild and restart it (a stale build, not a silent channel)"
    channel_blind=1
  # GA-ABSORB[handled@this elif's blind warn]: stderr only — the rc routes to that row
  elif ! liveness_alerting="$(printf '%s' "${liveness_json}" | jq -er '.alerting | join(" ")' 2>/dev/null)"; then
    # jq rc != 0 = no readable `alerting` member: the route's shape moved under this reader, which
    # is itself the watchdog going blind — surface it rather than reading the miss as "none".
    log "  warn : /api/outcomes/channel-liveness carries no readable alerting set — the watchdog's second surface is blind"
    channel_blind=1
  elif [[ -z "${liveness_alerting}" ]]; then
    log "  ok   : no recording channel has gone silent (monitor watchdog reports none alerting)"
  # One line per named channel, every number lifted from the SAME response. A named set whose
  # per-channel detail cannot be read is the watchdog going blind, never zero silent channels.
  # GA-CONVERTED: the detail read's rc and emptiness are branched on — a blind read is a counted channel-blind warn
  elif ! liveness_detail="$(_get_command_output jq -r '
        .thresholds as $t
        | .days as $d
        | .channels[]
        | select(.alerting)
        | "\(.attribution_source): peak \(.peak_daily_count) rows/day over \($d)d, nothing recorded for \(.silent_hours | floor)h (alerts past \($t.silence_hours)h once a channel exceeds \($t.eligibility_daily_floor)/day)"
      ' <<<"${liveness_json}")" || [[ -z "${liveness_detail}" ]]; then
    log "  warn : /api/outcomes/channel-liveness names alerting channel(s) (${liveness_alerting}) but carries no readable per-channel detail — the watchdog's second surface is blind"
    channel_blind=1
  else
    while IFS= read -r liveness_line; do
      [[ -n "${liveness_line}" ]] || continue
      log "  warn : recording channel silent — ${liveness_line}"
      channel_silent=$((channel_silent + 1))
    done <<<"${liveness_detail}"
    log "         remedy: the recorder stopped writing through the named channel — check the hook path that feeds it (hooks/track-outcome.sh) before reading the resulting gap as a quality change"
  fi

  # 17. registry keys with no agent body. The registry's `.agents` keys are the authoritative roster
  #     the update flow reconciles a release against, and each key's body is a sibling file under
  #     agents/, so a key whose body is absent is a roster entry the tree does not carry. The updater
  #     already surfaces the INVERSE (a body left behind with no key); this is the other direction, and
  #     nothing read it. ADVISORY by construction — both remedies (lay the body, or drop
  #     the key) are operator decisions on a live registry, and neither is safe to force through an
  #     install abort, so this section never touches `fail`. ONE counter for the whole section, on the
  #     §10 precedent: an unparseable registry is a warning of this section exactly as an orphan key is.
  local registry_warns=0 registry_orphans=0
  local registry_json="${GA_ROOT}/agent-registry.json"
  local registry_keys="" registry_key=""
  if ! command -v jq >/dev/null 2>&1; then
    log "  note : jq absent — registry keys not reconciled against agent bodies (advisory)"
  elif [[ ! -f "${registry_json}" ]]; then
    log "  note : no agent registry at ${registry_json} — registry keys not reconciled (advisory)"
  # jq's rc is the separator that matters here: a registry with no `agents` member reads as zero keys,
  # which is indistinguishable from a healthy empty one, whereas a file jq cannot parse is this reader
  # going blind — reported, never folded into the clean case.
  # GA-ABSORB[handled@this elif's unparseable-registry warn]: stderr only — the rc routes to that row
  elif ! registry_keys="$(jq -r '(.agents // {}) | keys[]' -- "${registry_json}" 2>/dev/null)"; then
    log "  warn : agent registry unparseable (${registry_json}) — a key with no agent body cannot be detected here; check the file's JSON"
    registry_warns=1
  else
    while IFS= read -r registry_key; do
      [[ -n "${registry_key}" ]] || continue
      [[ ! -f "${GA_ROOT}/agents/${registry_key}.md" ]] || continue
      log "  warn : registry key with no agent body — ${registry_key} (agents/${registry_key}.md absent)"
      registry_orphans=$((registry_orphans + 1))
    done <<<"${registry_keys}"
    if [[ "${registry_orphans}" -eq 0 ]]; then
      log "  ok   : every agent-registry key has a body under agents/"
    else
      registry_warns="${registry_orphans}"
      log "         remedy: re-run 'glass-atrium update' to lay the missing body, or drop the key from ${registry_json}"
    fi
  fi

  # 18. contested-gap arbitration surface. The plan process writes one decision record per contested
  #     EDITABLE gap under the update state dir and the verify process replays it. A record is keyed by
  #     target+region+gap and REWRITTEN in place, so a present record is that gap's LAST outcome rather
  #     than an accumulating history — presence is what makes a standing condition answerable across
  #     runs. A record carrying a failure class is a gap the arbiter did not answer: the merge kept the
  #     local run, which is a correct outcome and a silent one, and the silence is what this section
  #     removes. WARN, never fail — an unreachable model seam is a supported state for an unattended
  #     run, so naming it must not abort an install through the preflight alias.
  #     A failure-class record whose target body now sits at its release anchor (_get_body_anchor_state)
  #     is SUPERSEDED — a reset or later landed merge replaced the local run it kept — and reports info.
  local arbiter_warns=0 arbiter_resolved=0 arbiter_superseded=0
  local arbiter_dir="" arbiter_rec="" arbiter_row=""
  local rec_fail="" rec_agent="" rec_region="" rec_target="" rec_choice=""
  # Derived through the producer's OWN state-root helper rather than by restating the default path
  # here — a location held on one side and reconstructed on the other is the drift shape the merge
  # library's kill-switch comment warns about. Sourced by BASH_SOURCE (the §8 idiom) so a bats-sourced
  # doctor lib resolves it without the launcher's ga_init_env having run.
  # shellcheck source-path=SCRIPTDIR
  # shellcheck source=../scripts/lib/apply-spine.sh
  source "${BASH_SOURCE[0]%/*}/../scripts/lib/apply-spine.sh"
  # shellcheck disable=SC2311
  arbiter_dir="$(spine_baseline_dir)/arbiter-decisions"
  if ! command -v jq >/dev/null 2>&1; then
    log "  note : jq absent — contested-gap decision records not read (advisory)"
  elif [[ ! -d "${arbiter_dir}" ]]; then
    log "  ok   : no contested-gap decision records (${arbiter_dir})"
  else
    for arbiter_rec in "${arbiter_dir}"/*.json; do
      # An empty dir leaves the glob unexpanded (nullglob is not set install-wide); -f is the guard.
      [[ -f "${arbiter_rec}" ]] || continue
      # Every field carries a literal placeholder when it is empty: the read below splits on TAB, an
      # IFS whitespace character, so an empty leading field would collapse and shift every value one
      # column left — the resolved case (no failure class) is exactly that shape.
      if ! arbiter_row="$(jq -r '[
            (if (.failure_class // "") == "" then "-" else .failure_class end),
            (.agent // "?"),
            "\(.region_index // "?")/\(.region_count // "?")",
            (.target // "?"),
            (if (.choice // "") == "" then "-" else .choice end)
          ] | @tsv' -- "${arbiter_rec}" 2>/dev/null)"; then # GA-ABSORB[handled@this if's unreadable-record warn]: stderr only — the rc routes to that row
        log "  warn : contested-gap decision record unreadable (${arbiter_rec}) — the gap it names cannot be classified; inspect the file"
        arbiter_warns=$((arbiter_warns + 1))
        continue
      fi
      IFS=$'\t' read -r rec_fail rec_agent rec_region rec_target rec_choice <<<"${arbiter_row}"
      # shellcheck disable=SC2310  # predicate in an elif condition: the helper returns explicitly
      if [[ "${rec_fail}" == "-" ]]; then
        log "  info : contested gap arbiter-resolved — ${rec_choice} agent=${rec_agent} region=${rec_region} target=${rec_target}"
        arbiter_resolved=$((arbiter_resolved + 1))
      elif _get_body_anchor_state "${rec_target}" >/dev/null; then
        log "  info : contested gap superseded — target body matches its base-store entry at the release hash, sanctioned carry-pass frontmatter lines aside (reset or landed) agent=${rec_agent} region=${rec_region} target=${rec_target} (record kept until retention prunes it)"
        arbiter_superseded=$((arbiter_superseded + 1))
      else
        log "  warn : contested gap unanswered — ${rec_fail} agent=${rec_agent} region=${rec_region} target=${rec_target} (local run kept)"
        arbiter_warns=$((arbiter_warns + 1))
      fi
    done
    if [[ "${arbiter_warns}" -gt 0 ]]; then
      log "         remedy: the named gap(s) kept the local run — re-run the update once the arbiter's model seam is reachable, or hand-merge the region"
    elif [[ "${arbiter_resolved}" -eq 0 && "${arbiter_superseded}" -eq 0 ]]; then
      log "  ok   : no contested-gap decision records (${arbiter_dir})"
    fi
  fi

  # 19. retired-residue surface. A move the retirement sweep cannot make is non-fatal by design
  #     (update_sweep_removed_files states why), so its WARN scrolls past with the rest of the
  #     deploy and the sweep records each un-moved path — this section reads that record back.
  #     WARN, never FAIL: the remedy is a hand move to Trash, and residue must not abort an install
  #     through the preflight alias.
  #     The record is re-checked rather than trusted: a path whose file is now gone was resolved by
  #     hand and its line is dropped, so a cleared residue stops reporting without anyone editing
  #     the record. Silence when the record is absent is the normal install and needs no line.
  local retired_residue=0
  local residue_record="" residue_path="" residue_kept=""
  # spine_retired_unmoved_path is a pure printf resolver (exits 0) → the masked errexit is vacuous.
  # shellcheck disable=SC2311
  residue_record="$(spine_retired_unmoved_path)"
  if [[ -f "${residue_record}" ]]; then
    while IFS= read -r residue_path; do
      [[ -n "${residue_path}" ]] || continue
      if [[ -e "${GA_ROOT}/${residue_path}" ]]; then
        log "  warn : retired file still in place — ${residue_path} (the update could not move it to Trash; move it by hand, then re-run doctor)"
        residue_kept="${residue_kept}${residue_path}"$'\n'
        retired_residue=$((retired_residue + 1))
      fi
    done <"${residue_record}"
    if [[ -n "${residue_kept}" ]]; then
      printf '%s' "${residue_kept}" >"${residue_record}"
      log "         record: ${residue_record}"
    else
      # shellcheck disable=SC2310  # guard verdict branched on — a refusal keeps the record and claims nothing
      if ga_guard_path "${residue_record}"; then
        rm -f -- "${residue_record:?}"
        log "  ok   : recorded retired residue is gone — the record was cleared (${residue_record})"
      fi
    fi
  fi

  # 19b. retired-key refusal surface. The sweep skips a retired map key that escapes the install
  #      root (UNSAFE) or is malformed (MALFORMED); the row is logged but a headless log is read by
  #      nobody, so the sweep records each refused key and this section names them. WARN, never
  #      FAIL, for the §19 reason. Not re-checked: a refusal is a property of the release manifest,
  #      and the next refusal-free update run removes the record.
  local retired_refused=0
  local refused_record="" refused_kind="" refused_key=""
  # spine_retired_refused_path is a pure printf resolver (exits 0) → the masked errexit is vacuous.
  # shellcheck disable=SC2311
  refused_record="$(spine_retired_refused_path)"
  if [[ -f "${refused_record}" ]]; then
    while IFS=$'\t' read -r refused_kind refused_key; do
      [[ -n "${refused_key}" ]] || continue
      log "  warn : retired manifest key refused by the update sweep (${refused_kind}) — ${refused_key} (never moved; the release manifest carries a bad retired entry — report it)"
      retired_refused=$((retired_refused + 1))
    done <"${refused_record}"
    [[ "${retired_refused}" -eq 0 ]] || log "         record: ${refused_record}"
  fi

  # 20. settings permissions coverage. Registration kind B (report-only): no counter, no term in the
  #     warning total, exit code unchanged. settings.template.json ships the RECOMMENDED permissions
  #     shape and nothing applies it — wire_hooks owns hooks and never touches permissions — so a
  #     live settings.json drifts from the template with no surface reporting the distance. The live
  #     file is READ here and never written; permissions stay user-owned.
  #     Direction is template -> live ONLY. A live-only rule is the user's own choice, so reporting
  #     it would be the alarm fatigue that trains an operator to ignore the whole block.
  #     The match is a LITERAL string compare, so an equivalent rule worded differently reads as
  #     missing — the block says that itself, because an operator who mistakes this for a security
  #     verdict silences it by pasting rules they never wanted.
  local perms_template="${GA_ROOT}/settings.template.json"
  if [[ -n "${GA_DOCTOR_SKIP_PERMISSIONS:-}" ]]; then
    # Suppression is announced rather than silent: an invisible suppression is a new invisible drift.
    log "  note : settings permissions coverage suppressed (GA_DOCTOR_SKIP_PERMISSIONS set) — unset it to see the report"
  elif ! command -v jq >/dev/null 2>&1 || [[ ! -f "${perms_template}" ]]; then
    log "  note : settings permissions coverage skipped — needs jq and ${perms_template}"
  elif [[ ! -f "${SETTINGS_JSON}" ]]; then
    log "  note : no live settings.json (${SETTINGS_JSON}) — permissions coverage not compared"
  elif ! jq -e 'type == "object"' -- "${SETTINGS_JSON}" >/dev/null 2>&1; then
    log "  note : live settings.json unparseable (${SETTINGS_JSON}) — permissions coverage not compared"
  else
    local perms_key perms_rule perms_live perms_template_rules perms_total perms_present perms_missing
    # shellcheck disable=SC2016  # a jq filter, expanded by jq
    local perms_filter='.permissions[$k] // [] | .[]'
    log "  info : settings permissions coverage vs ${perms_template} (report-only; the live file is never written)"
    log "         basis: literal string match of each template rule — a differently worded equivalent reads as missing, and a live-only rule is never reported; this is template coverage, not a security-gap claim"
    for perms_key in deny ask; do
      perms_total=0
      perms_present=0
      perms_missing=""
      # GA-CONVERTED: the live read's rc is branched on — a non-array member is a note, never "every rule missing"
      # shellcheck disable=SC2310,SC2311  # the capture's rc IS the readable/unreadable verdict
      if ! perms_live="$(_get_command_output jq -r --arg k "${perms_key}" "${perms_filter}" -- "${SETTINGS_JSON}")"; then
        log "  note : live settings.json permissions unreadable for ${perms_key} (${SETTINGS_JSON}) — coverage not compared"
        continue
      fi
      # GA-CONVERTED: the template read's rc is branched on — a non-array member is a note, never a silent skip
      # shellcheck disable=SC2310,SC2311  # the capture's rc IS the readable/unreadable verdict
      if ! perms_template_rules="$(_get_command_output jq -r --arg k "${perms_key}" "${perms_filter}" -- "${perms_template}")"; then
        log "  note : settings template permissions unreadable for ${perms_key} (${perms_template}) — coverage not compared"
        continue
      fi
      # Newline-fenced haystack: one jq read per key, then a literal containment test per rule.
      perms_live=$'\n'"${perms_live}"$'\n'
      while IFS= read -r perms_rule; do
        [[ -n "${perms_rule}" ]] || continue
        perms_total=$((perms_total + 1))
        if [[ "${perms_live}" == *$'\n'"${perms_rule}"$'\n'* ]]; then
          perms_present=$((perms_present + 1))
        else
          perms_missing="${perms_missing}${perms_missing:+, }${perms_rule}"
        fi
      done <<<"${perms_template_rules}"
      [[ "${perms_total}" -gt 0 ]] || continue
      log "         ${perms_key}: ${perms_present}/${perms_total} template rule(s) present${perms_missing:+ — missing: ${perms_missing}}"
    done
  fi

  # 21. pending Prisma migrations. Registration kind A (counted warning): the counter below joins
  #     the warning total AND the PASS breakdown. `glass-atrium update` now APPLIES pending
  #     migrations between the file apply and the monitor restart (scripts/update.sh
  #     update_migrate_deploy_post_apply, named exit 15), so a migration still pending here means
  #     that step failed, was opted out of (GA_SKIP_DB_SETUP), or the install never ran an update
  #     that carried it — new server code over an unmigrated database, with no other surface
  #     saying so. This section is that surface, and it only READS.
  #     Four branch states are notes with no counter, kept apart on purpose: the documented opt-out,
  #     the documented psql-less mode, a database that does not exist YET, and a server this run
  #     could not reach. An ABSENT history table is NOT one of them — that is a database which has
  #     never been migrated, which is the exposure itself, so it warns with every migration pending.
  #     A fifth no-counter state rides ALONGSIDE either verdict rather than replacing it: a
  #     failed/rolled-back history row, registration kind B (report-only), printed as its own
  #     `note :` line. Prisma leaves such a row behind after `migrate resolve --rolled-back` plus a
  #     re-apply, so it can accompany a fully-applied set — the prefix keeps an `ok` verdict beside
  #     a `0 pending-migration` breakdown readable as one report, not as an unowned warning.
  #     A rolled-back row whose migration ALSO has an applied row is that re-apply finished — it
  #     gets its own kind-B `superseded` note without the inspect-by-hand advice.
  #     The existence probe is called in the rc-CAPTURING form: setup_database's `|| true` form
  #     would fold an unreachable server into "database absent" and report a healthy install as
  #     fully pending forever.
  local mig_pending=0
  local mig_dir="${GA_MIGRATIONS_DIR:-${GA_ROOT}/monitor/prisma/migrations}"
  local mig_entry mig_name mig_state mig_probe="" mig_table="" mig_rows=""
  local mig_expected="" mig_applied="" mig_missing="" mig_failed="" mig_total=0 mig_failed_count=0
  local mig_rolled_back="" mig_superseded="" mig_superseded_count=0
  if [[ -d "${mig_dir}" ]]; then
    # Directories only: migration_lock.toml sits beside them and is not a migration.
    for mig_entry in "${mig_dir}"/*/; do
      [[ -d "${mig_entry}" ]] || continue
      mig_name="${mig_entry%/}"
      mig_expected="${mig_expected}${mig_name##*/}"$'\n'
      mig_total=$((mig_total + 1))
    done
  fi
  # shellcheck disable=SC2310,SC2311  # rc-capturing probe calls: an unreachable server must stay distinguishable
  if [[ -n "${GA_SKIP_DB_SETUP:-}" ]]; then
    log "  note : pending-migration check skipped (GA_SKIP_DB_SETUP set) — apply with 'glass-atrium db-setup'"
  elif ! command -v psql >/dev/null 2>&1; then
    log "  note : pending-migration check skipped — psql not found (supported mode; install PostgreSQL to see migration state)"
  elif [[ "${mig_total}" -eq 0 ]]; then
    log "  note : pending-migration check skipped — no migration directories under ${mig_dir}"
  elif ! mig_probe="$(_pg_database_exists_probe "${DB_NAME}")"; then
    log "  note : pending migrations undetermined — the '${DB_NAME}' existence probe failed (server down, or socket ${PG_SOCKET} unreachable); this run cannot tell applied from pending"
  elif [[ "${mig_probe}" != "1" ]]; then
    log "  note : database '${DB_NAME}' absent — no migrations applied yet, and none pending until it is created ('glass-atrium db-setup')"
  elif ! mig_table="$(_pg_migration_table_probe "${DB_NAME}")"; then
    log "  note : pending migrations undetermined — the history read against '${DB_NAME}' failed"
  elif [[ -z "${mig_table}" ]]; then
    mig_pending="${mig_total}"
    # shellcheck disable=SC2312  # reached only after the same call succeeded inside _pg_migration_table_probe
    log "  warn : migration history table $(_pg_migration_history_table) absent in '${DB_NAME}' — all ${mig_total} migration(s) pending; apply with 'glass-atrium db-setup'"
  elif ! mig_rows="$(_pg_migration_history_probe "${DB_NAME}")"; then
    log "  note : pending migrations undetermined — reading ${mig_table} in '${DB_NAME}' failed"
  else
    # shellcheck disable=SC2312  # the classifier is a pure printf loop and always exits 0
    while IFS=' ' read -r mig_state mig_name; do
      [[ -n "${mig_name}" ]] || continue
      if [[ "${mig_state}" == "applied" ]]; then
        mig_applied="${mig_applied}${mig_name}"$'\n'
      elif [[ "${mig_state}" == "rolled_back" ]]; then
        mig_rolled_back="${mig_rolled_back}${mig_name}"$'\n'
      else
        mig_failed="${mig_failed}${mig_failed:+, }${mig_name}"
        mig_failed_count=$((mig_failed_count + 1))
      fi
    done < <(get_migration_states <<<"${mig_rows}")
    # Newline-fenced haystack, so one applied name cannot match another's suffix.
    mig_applied=$'\n'"${mig_applied}"
    while IFS= read -r mig_name; do
      [[ -n "${mig_name}" ]] || continue
      if [[ "${mig_applied}" == *$'\n'"${mig_name}"$'\n'* ]]; then
        mig_superseded="${mig_superseded}${mig_superseded:+, }${mig_name}"
        mig_superseded_count=$((mig_superseded_count + 1))
      else
        mig_failed="${mig_failed}${mig_failed:+, }${mig_name}"
        mig_failed_count=$((mig_failed_count + 1))
      fi
    done <<<"${mig_rolled_back}"
    while IFS= read -r mig_name; do
      [[ -n "${mig_name}" ]] || continue
      [[ "${mig_applied}" == *$'\n'"${mig_name}"$'\n'* ]] && continue
      mig_missing="${mig_missing}${mig_missing:+, }${mig_name}"
      mig_pending=$((mig_pending + 1))
    done <<<"${mig_expected}"
    if [[ "${mig_pending}" -gt 0 ]]; then
      log "  warn : ${mig_pending} migration(s) pending against '${DB_NAME}' (history: ${mig_table}) — the updater applies pending migrations, so this means that step failed or was skipped; run 'glass-atrium db-setup'"
      log "         pending: ${mig_missing}"
    else
      log "  ok   : all ${mig_total} migration(s) applied (history: ${mig_table})"
    fi
    if [[ "${mig_failed_count}" -gt 0 ]]; then
      log "  note : failed/rolled-back history row(s): ${mig_failed_count} — ${mig_failed} (a re-apply does not clear these; inspect ${mig_table} by hand)"
    fi
    if [[ "${mig_superseded_count}" -gt 0 ]]; then
      log "  note : superseded rolled-back history row(s): ${mig_superseded_count} — ${mig_superseded} (each migration also has an applied row)"
    fi
  fi

  # 21b. PostgreSQL exposure. GA's apps log in only over the Unix socket as the OS user, so a trust
  #      rule another local user can reach (TCP while listening, or a socket others may open) hands any
  #      local process the database for nothing. WARN with the remedy; the probe is lib/ga-deps.sh's
  #      (sourced by the launcher), so a doctor run without it skips the check with a note.
  local pg_exposure=0 pg_exposure_verdict=""
  if [[ -n "${GA_SKIP_DB_SETUP:-}" ]]; then
    :
  elif ! declare -F ga_detect_pg_exposure >/dev/null 2>&1; then
    log "  note : PostgreSQL exposure check skipped — run it through 'glass-atrium doctor'"
  else
    pg_exposure_verdict="$(ga_detect_pg_exposure)"
    case "${pg_exposure_verdict}" in
      ok) log "  ok   : PostgreSQL admits no password-less login from other local users" ;;
      down) log "  note : PostgreSQL exposure unread — no server on ${PG_SOCKET}" ;;
      unknown) log "  note : PostgreSQL exposure unread — pg_hba rules not readable by this role" ;;
      exposed:*)
        pg_exposure=1
        log "  warn : PostgreSQL lets other local users log in without a password (${pg_exposure_verdict#exposed:}) — run 'glass-atrium pg-harden'"
        ;;
      *) log "  note : PostgreSQL exposure unread (${pg_exposure_verdict})" ;;
    esac
  fi

  # 22. config.toml key drift vs the shipped template. Registration kind B (report-only): its log
  #     lines only — no counter, no term in the warning total, exit code unchanged. render_config
  #     returns early once no unexpanded ${HOME} token remains, so a key added to or removed from
  #     the template never reaches an existing install and nothing compares the two key sets.
  #     Direction is template -> live ONLY: a live-only key is the user's own, and reporting it
  #     would red every healthy install. KEY NAMES ONLY — resolve_config_binaries rewrites
  #     node_bin/claude_bin per host, so a value compare would red every healthy install too.
  #     A key carrying the template's `# ga:optional` marker is legitimately absent (stock default
  #     or unconfigured) and is skipped. Both files are READ; config.toml stays user-owned.
  if [[ ! -f "${CONFIG_TOML_EXAMPLE}" ]]; then
    log "  note : config key drift skipped — no template at ${CONFIG_TOML_EXAMPLE}"
  elif [[ ! -f "${CONFIG_TOML}" ]]; then
    # Announced rather than silent: a skipped comparison nobody hears is the drift channel again.
    log "  note : no rendered config.toml (${CONFIG_TOML}) — config key drift not compared"
  else
    local cfgkey_pair cfgkey_live cfgkey_optional cfgkey_missing="" cfgkey_count=0
    # Newline-fenced haystacks, so one pair can never match another's suffix.
    # shellcheck disable=SC2311,SC2312
    cfgkey_live=$'\n'"$(atrium_toml_keys "${CONFIG_TOML}")"$'\n'
    # shellcheck disable=SC2311,SC2312
    cfgkey_optional=$'\n'"$(atrium_toml_optional_keys "${CONFIG_TOML_EXAMPLE}")"$'\n'
    # shellcheck disable=SC2312  # enumerator status is masked by design: an unreadable template is the branch above
    while IFS= read -r cfgkey_pair; do
      [[ -n "${cfgkey_pair}" ]] || continue
      [[ "${cfgkey_live}" == *$'\n'"${cfgkey_pair}"$'\n'* ]] && continue
      [[ "${cfgkey_optional}" == *$'\n'"${cfgkey_pair}"$'\n'* ]] && continue
      cfgkey_missing="${cfgkey_missing}${cfgkey_missing:+, }${cfgkey_pair/$'\t'/.}"
      cfgkey_count=$((cfgkey_count + 1))
    done < <(atrium_toml_keys "${CONFIG_TOML_EXAMPLE}")
    if [[ "${cfgkey_count}" -gt 0 ]]; then
      log "  note : config key drift — ${cfgkey_count} template key(s) absent from ${CONFIG_TOML} (report-only; re-render or add them by hand)"
      log "         missing: ${cfgkey_missing}"
    else
      log "  ok   : config.toml carries every template key not marked '# ga:optional'"
    fi
  fi

  # 23. agent-registry `tools` mirror vs. each agent body's frontmatter `tools:`. The frontmatter is
  #     the SoT the Capability Probe reads at delegation time; the registry array is a MIRROR that
  #     tooling preferring JSON reads instead. Nothing on the install compared them, so a mirror
  #     claiming a grant the agent body does not hold stayed silent until a probe acted on it.
  #     Registration kind B (report-only): its log line ONLY — no counter, no term in the warning
  #     total, exit code unchanged. Both remedies (write the mirror, or correct the frontmatter) are
  #     operator decisions on live routing state, and neither is safe to force through an abort.
  #     The comparison is DELEGATED to scripts/sync-registry-tools.sh rather than re-implemented
  #     here: a second frontmatter parser is a second answer to the same question. `--check` is a dry
  #     run by construction, so this section never writes. The tool is resolved from THIS FILE's
  #     location (the §18 idiom) and aimed at GA_ROOT with `--root`, so a bats-sourced doctor checks
  #     the sandbox tree with the shipped tool.
  local tools_mirror_dir="" tools_mirror_tool="" tools_mirror_out=""
  local tools_mirror_line="" tools_mirror_name="" tools_mirror_rc=0
  local tools_mirror_drift="" tools_mirror_count=0
  # GA-ABSORB[handled@the no-sync-tool note below]: an unresolvable scripts dir is the empty value that note reports
  tools_mirror_dir="$(cd -- "${BASH_SOURCE[0]%/*}/../scripts" 2>/dev/null && pwd)" || tools_mirror_dir=""
  tools_mirror_tool="${tools_mirror_dir}/sync-registry-tools.sh"
  if [[ -z "${tools_mirror_dir}" || ! -f "${tools_mirror_tool}" ]]; then
    log "  note : registry tools mirror not compared — no sync tool beside this install's lib dir"
  # ONE probe for BOTH legs: an absent interpreter and one without PyYAML are the same condition
  # for this reader — the tool cannot run — and the tool starts under the same resolved interpreter
  # (ga_python_bin: the pinned environment when the install has one, else python3).
  elif ! ga_python_run_from_root "$(ga_python_bin)" -c 'import yaml' >/dev/null 2>&1; then
    log "  note : registry tools mirror not compared — python3 with PyYAML unavailable (the mirror reader needs both)"
  # The rc IS the verdict: 0 clean, 3 drift, anything else the tool declining to answer. Captured
  # through an `if` so the drift exit code cannot abort run_doctor under the caller's set -e.
  elif tools_mirror_out="$(bash "${tools_mirror_tool}" --check --root "${GA_ROOT}" 2>&1)"; then
    log "  ok   : agent-registry tools mirror matches every agent's frontmatter"
  else
    tools_mirror_rc=$?
    if [[ "${tools_mirror_rc}" -eq 3 ]]; then
      # The tool names each drifted agent on its own `  - <name>: <old> -> <new>` line under
      # PLANNED UPDATES. The NAMES are what an operator acts on, so they are lifted onto the row
      # rather than left in a stderr block nobody re-runs the tool to see.
      while IFS= read -r tools_mirror_line; do
        case "${tools_mirror_line}" in
          '  - '*': '*)
            tools_mirror_name="${tools_mirror_line#  - }"
            tools_mirror_name="${tools_mirror_name%%:*}"
            [[ -n "${tools_mirror_name}" ]] || continue
            tools_mirror_drift="${tools_mirror_drift}${tools_mirror_drift:+, }${tools_mirror_name}"
            tools_mirror_count=$((tools_mirror_count + 1))
            ;;
          # Every other line (the metric line, the ORPHANS/MISSING/SKIPPED blocks, the DRIFT
          # notice) carries no agent name for this row — dropped, never an error.
          *) ;;
        esac
      done <<<"${tools_mirror_out}"
      log "  info : agent-registry tools mirror drift — ${tools_mirror_count} agent(s) differ from frontmatter: ${tools_mirror_drift:-<names unavailable>} (report-only; run 'bash ${tools_mirror_tool} --root ${GA_ROOT}' to write the mirror)"
    else
      # Announced rather than silent: a comparison nobody hears fail is the drift channel again.
      log "  note : registry tools mirror not compared — the check exited ${tools_mirror_rc} (run 'bash ${tools_mirror_tool} --check --root ${GA_ROOT}' to read why)"
    fi
  fi

  # 24. backup directory reconciliation surface (ADR-6 resolver + ADR-10 reconciler). Registration
  #     kind B (report-only): its log lines only — no counter, no term in the warning total, exit
  #     code unchanged. NUMBERING: §23 (the registry-mirror row) and this section were written on
  #     separate tracks against a tree ending at §22, each pre-assigned its own number so the two
  #     could not collide when the branches met. They have since met and both numbers are live.
  #
  #     The resolver declines a configured [paths].backup_dir it cannot safely adopt and says so
  #     ONCE, on stderr, in whichever process resolved it. The nightly launchd job is that process,
  #     and its stderr goes to ~/.glass-atrium/logs/pg-backup.log (scripts/render-launchd-plists.sh
  #     sets both StandardOutPath and StandardErrorPath there) — a file nobody opens unless something
  #     has already gone wrong. So the WARN is written but unread, and
  #     between runs of the reconciler a declined value is effectively invisible. These rows are
  #     the standing surface for that.
  #
  #     SILENT WHEN HEALTHY — zero rows, not even an `ok` line, which is why this section holds no
  #     `else` arm. A row that fires on every legitimately customized install is exactly the alarm
  #     fatigue ADR-10 split doctor from the reconciler to avoid, so each row states a condition an
  #     operator still has to close:
  #       (a) a DECLARED value the resolver is not honouring — the config states an intent nobody
  #           acted on (ADR-6 cases 4 and 5). A key declared with an EMPTY value is that condition
  #           too: atrium_toml_get cannot tell it from an absent key, so the row is gated on the
  #           library's own classifier rather than on a non-empty value — gating on non-empty hid
  #           exactly the shape whose WARN nobody can read;
  #       (b) resolution outside the default WHILE the default still holds dumps — that archive sits
  #           outside both the rotation window and any restore search. A customization whose old
  #           location is empty is the knob working as documented and stays silent.
  #     Neither condition implies the other and both can stand at once. WHAT TO DO about either is
  #     the reconciler's report; this section only says the condition exists.
  local bkpdir_configured bkpdir_canonical bkpdir_resolved bkpdir_resolved_canonical
  local bkpdir_default bkpdir_default_canonical bkpdir_default_dumps bkpdir_declared_empty
  bkpdir_default="$(atrium_backup_dir_default)"
  bkpdir_configured="$(ATRIUM_CONFIG_TOML="${CONFIG_TOML}" atrium_toml_get '[paths]' 'backup_dir')"
  # The resolver's WARN carries the same facts the rows below print and fires in whichever process
  # resolved — re-emitting it here would say one thing twice, on two streams.
  # GA-ABSORB[handled@the two rows below]: stderr only; the resolver always returns 0 and always echoes a path
  bkpdir_resolved="$(ATRIUM_CONFIG_TOML="${CONFIG_TOML}" atrium_backup_dir 2>/dev/null)"
  # Trailing slashes are stripped exactly as the resolver strips them before its own compare, so
  # `/x/` and `/x` cannot read as a declined value.
  while [[ "${bkpdir_configured}" == */ && "${bkpdir_configured}" != "/" ]]; do
    bkpdir_configured="${bkpdir_configured%/}"
  done
  # Declared-empty vs. absent, from the library that draws the distinction — never re-derived
  # here. Trailing-slash stripping cannot turn one into the other, so the order is free.
  bkpdir_declared_empty=0
  if [[ -z "${bkpdir_configured}" ]] \
    && ATRIUM_CONFIG_TOML="${CONFIG_TOML}" atrium_config_has_key '[paths]' 'backup_dir'; then
    bkpdir_declared_empty=1
  fi
  # COMPARISON FORMS. The resolver ADOPTS the canonical path (CWE-59), so both questions
  # below are asked of the canonical form: comparing the raw spellings would call an
  # honoured value whose path traverses a symlink a mismatch, and would call a resolution
  # that lands on the default a relocation — two rows firing on a working install, which
  # is the alarm fatigue this section exists to avoid. Drawn from the library that owns
  # the rule, never re-derived here. Each ROW still prints the raw value the operator wrote.
  # No stderr suppression here, deliberately: the wrapper writes nothing to stderr (the one
  # cd it can fail on is already silenced inside the library), so a redirect would only be
  # an unannotated absorption hiding a future diagnostic.
  bkpdir_canonical="$(atrium_canonical_config_path "${bkpdir_configured}")"
  bkpdir_resolved_canonical="$(atrium_canonical_config_path "${bkpdir_resolved}")"
  bkpdir_default_canonical="$(atrium_canonical_config_path "${bkpdir_default}")"
  # One row for condition (a) under either shape: the arms are mutually exclusive by construction
  # (empty vs. non-empty), and both carry the `backup dir` stem the census counts.
  if [[ "${bkpdir_declared_empty}" -eq 1 ]]; then
    log "  note : backup dir unreconciled — [paths].backup_dir is declared with an empty value, which names no location, so the resolver writes to ${bkpdir_resolved} (report-only; scripts/reconcile-backup-dir.sh names the two ways to close it)"
  elif [[ -n "${bkpdir_configured}" && "${bkpdir_canonical}" != "${bkpdir_resolved_canonical}" ]]; then
    log "  note : backup dir unreconciled — [paths].backup_dir names ${bkpdir_configured}, but the resolver writes to ${bkpdir_resolved} (report-only; scripts/reconcile-backup-dir.sh names the two ways to close it)"
  fi
  if [[ "${bkpdir_resolved_canonical}" != "${bkpdir_default_canonical}" ]]; then
    bkpdir_default_dumps="$(atrium_backup_dump_count "${bkpdir_default}")"
    if [[ "${bkpdir_default_dumps}" -gt 0 ]]; then
      log "  note : backup dir relocated — dumps resolve to ${bkpdir_resolved}, while the default ${bkpdir_default} still holds ${bkpdir_default_dumps} dump(s), outside both the rotation and any restore search (report-only; run scripts/reconcile-backup-dir.sh)"
    fi
  fi

  # 25. proposal provenance — terminal rows naming no mover. Registration kind B (report-only): its
  #     log line ONLY, no counter, no term in the warning total, exit code unchanged. The kind is
  #     forced, not chosen: every status writer stamps core.autoagent_proposals.reviewed_by from
  #     this release on, but nothing backfills the rows written before it, so a counted warning
  #     would be red on every established install forever. Scoping it by id or date to go green
  #     would be the same false comfort wearing a predicate.
  #
  #     SPLIT, not a total: the two populations have different causes and different repairs. A row
  #     carrying a review instant with NO actor was stamped by a writer that recorded WHEN but not
  #     WHO — the stale-drain class this release removed at its source. A row carrying NEITHER was
  #     never stamped at all. Merging them would report one number that names no cause.
  #
  #     VOCABULARY: a state this run could not read says `unread`, not §21's `undetermined`. Two
  #     sections reporting one word for two different unread things is ambiguous to an operator
  #     grepping the report, and §21's own rows are pinned against the whole output.
  #
  #     The branch states below mirror §21's and are kept apart for the same reason: the documented
  #     opt-out, the documented psql-less mode, a database that does not exist yet, and a read this
  #     run could not make are four different facts, and folding any of them into "0 rows" would
  #     report a database nobody read as clean.
  local prov_probe="" prov_counts="" prov_total=0 prov_stamped=0 prov_bare=0
  # shellcheck disable=SC2310,SC2311  # rc-capturing probe calls: an unreachable server must stay distinguishable
  if [[ -n "${GA_SKIP_DB_SETUP:-}" ]]; then
    log "  note : proposal provenance check skipped (GA_SKIP_DB_SETUP set)"
  elif ! command -v psql >/dev/null 2>&1; then
    log "  note : proposal provenance check skipped — psql not found (supported mode; install PostgreSQL to see actor coverage)"
  elif ! prov_probe="$(_pg_database_exists_probe "${DB_NAME}")"; then
    log "  note : proposal actor coverage unread — the '${DB_NAME}' existence probe failed (server down, or socket ${PG_SOCKET} unreachable); this run read no rows"
  elif [[ "${prov_probe}" != "1" ]]; then
    log "  note : database '${DB_NAME}' absent — no proposal rows to check for actor coverage"
  elif ! prov_counts="$(_pg_proposal_actor_probe "${DB_NAME}")"; then
    log "  note : proposal actor coverage unread — the terminal-row read against '${DB_NAME}' failed"
  else
    # Unit-separator split, never whitespace: the counts are never empty, but the probe's field
    # separator is the one the reader must agree with, and a whitespace IFS collapses runs.
    IFS=$'\x1f' read -r prov_total prov_stamped prov_bare <<<"${prov_counts}"
    # A field that is not a plain integer means the read did not answer THIS question — a NOTICE
    # riding on the row, a server that replied to something else, a column this schema no longer
    # carries. Named as unread rather than trusted: `$((…))` over such a value aborts the
    # whole doctor with a raw shell error, which is the opposite of a report-only row, and reading
    # it as zero would report a database nobody understood as fully stamped.
    if ! [[ "${prov_total}" =~ ^[0-9]+$ ]] || ! [[ "${prov_stamped}" =~ ^[0-9]+$ ]] \
      || ! [[ "${prov_bare}" =~ ^[0-9]+$ ]]; then
      log "  note : proposal actor coverage unread — the terminal-row read against '${DB_NAME}' answered something other than three counts"
    elif [[ "$((prov_stamped + prov_bare))" -eq 0 ]]; then
      log "  ok   : all ${prov_total} terminal proposal row(s) name the actor that moved them"
    else
      log "  note : proposal provenance — $((prov_stamped + prov_bare)) of ${prov_total} terminal row(s) name no actor: ${prov_stamped} carry a review instant with no actor, ${prov_bare} carry neither (report-only; every writer stamps reviewed_by from this release on, and no backfill is planned — a guessed actor would fabricate the evidence the column exists to carry)"
    fi
  fi

  # 26. OAuth token leak into shared environments. Registration kind A (counted warning): one per
  #     leaking surface. A tmux client that STARTS the default server copies its own env into the
  #     server's global env, and every later pane inherits it; launchd's user domain does the same
  #     for every job. Both are queried at the source (server / launchd), so a caller whose own env
  #     was stripped still reads the truth — this is why the interactive-shell env is NOT checked.
  #     Names and counts only, never a value. Neither `list-sessions` nor `show-environment` starts
  #     a server: no server → clean. A TMUX_TMPDIR dir holding no socket prints the same ENOENT,
  #     so it is indistinguishable from no server → also clean. Any other list-sessions failure
  #     (e.g. socket permission) → unreadable note, never a clean pass.
  local token_leak=0 leak_name="CLAUDE_CODE_OAUTH_TOKEN" tmux_ls_err="" tmux_env="" launchd_env=""
  # shellcheck disable=SC2310,SC2311  # each capture's rc IS its branch's verdict
  if ! command -v tmux >/dev/null 2>&1; then
    log "  note : tmux token-leak check skipped — tmux not found"
  # set -E carries the ERR trap into the substitution, where bash 3.2 fires it even under `!` →
  # suspend it inside the subshell only; the no-server failure is an expected verdict here.
  elif ! tmux_ls_err="$(
    trap - ERR
    tmux list-sessions 2>&1 >/dev/null
  )"; then
    case "${tmux_ls_err}" in
      *"no server running"* | *"error connecting"*"No such file or directory"* | *"error connecting"*"Connection refused"*)
        log "  ok   : no default tmux server running — no global environment to leak ${leak_name} into"
        ;;
      *) log "  note : default tmux server unreadable — list-sessions failed for a reason other than no server running; ${leak_name} check not performed" ;;
    esac
  # GA-CONVERTED: show-environment's rc is branched on — a failed read is a note, never a clean pass
  elif ! tmux_env="$(_get_command_output tmux show-environment -g)"; then
    log "  note : default tmux server global environment unreadable — show-environment failed; ${leak_name} check not performed"
  elif [[ $'\n'"${tmux_env}" == *$'\n'"${leak_name}="* ]]; then
    token_leak=$((token_leak + 1))
    log "  warn : ${leak_name} is set in the default tmux server's global environment — every new pane inherits it; clear it with 'tmux set-environment -g -u ${leak_name}' (value not shown)"
  else
    log "  ok   : default tmux server global environment carries no ${leak_name}"
  fi
  # shellcheck disable=SC2310,SC2311  # the capture's rc IS the readable/unreadable verdict
  if ! command -v launchctl >/dev/null 2>&1; then
    log "  note : launchd token-leak check skipped — launchctl not found"
  # GA-CONVERTED: getenv's rc is branched on — a failed read is a note, never a clean pass
  elif ! launchd_env="$(_get_command_output launchctl getenv "${leak_name}")"; then
    log "  note : launchd user domain unreadable — launchctl getenv failed; ${leak_name} check not performed"
  # stdout, never the exit status: getenv of an unset name exits 0 with empty stdout.
  elif [[ -n "${launchd_env}" ]]; then
    token_leak=$((token_leak + 1))
    log "  warn : ${leak_name} is set in the launchd user domain — every launchd job inherits it; clear it with 'launchctl unsetenv ${leak_name}' (value not shown)"
  else
    log "  ok   : launchd user domain carries no ${leak_name}"
  fi

  # 28. canary trial surface — registration kind A, on the canary_warns counter §10 opened with its
  #     shed count. Read-only: a digest-tool probe and one ledger SELECT; the daemon owns every repair.
  #     Branch states mirror §25: opt-out, psql-less mode, a database not there yet and a failed read
  #     are notes, never a clean zero and never a warning.
  # shellcheck disable=SC2310  # the helper rc IS the digest verdict
  _doctor_report_canary_digest || canary_warns=$((canary_warns + 1))
  local canary_ledger_warns=0
  # shellcheck disable=SC2311  # stdout-only count; every branch inside prints one
  canary_ledger_warns="$(_doctor_report_canary_ledger)"
  canary_warns=$((canary_warns + canary_ledger_warns))
  #     A/A leg: the state the newest cycle report records, read from the file — no ledger read.
  local aa_state_warns=0
  # shellcheck disable=SC2311  # stdout-only count; every branch inside prints one
  aa_state_warns="$(_doctor_report_aa_state "${apply_reports_dir}")"
  canary_warns=$((canary_warns + aa_state_warns))
  #     Keyed-pattern leg: the cycle reports in a row that processed no keyed pattern — files only.
  local keyed_cycle_warns=0
  # shellcheck disable=SC2311  # stdout-only count; every branch inside prints one
  keyed_cycle_warns="$(_doctor_report_keyed_cycles "${apply_reports_dir}")"
  canary_warns=$((canary_warns + keyed_cycle_warns))

  # 29. missed nightly cycle — a UTC report date absent from the daemon-reports lookback.
  #     Registration kind A on an OPEN gap only (no report since → the cycle is still not running):
  #     one counted warning, cleared by the next report, scheduled or a manual cycle. Never FAIL —
  #     a non-zero doctor exit would degrade every cycle's aggregate verdict.
  #     A SUPERSEDED gap is history no owner action can fill (a manual cycle writes today's date)
  #     → kind-B note, which ages out with the lookback. Not applicable → kind-B note.
  local missed_cycle=0 cycle_label="${LAUNCHD_LABEL_PREFIX}.autoagent-cycle" missed_scan=""
  local missed_newest="" missed_open="" missed_past=""
  # shellcheck disable=SC2310,SC2311,SC2312
  if [[ "$(is_sandbox_target)" == "yes" ]]; then
    log "  note : missed-cycle check skipped — sandbox target (launchd domain is per-UID, not per-HOME)"
  elif ! command -v launchctl >/dev/null 2>&1; then
    log "  note : missed-cycle check skipped — launchctl not found"
  elif [[ ! -f "${LAUNCH_AGENTS}/${cycle_label}.plist" ]]; then
    log "  note : missed-cycle check skipped — ${cycle_label} not deployed"
  elif ! launchctl print "gui/${UID}/${cycle_label}" >/dev/null 2>&1; then
    log "  note : missed-cycle check skipped — ${cycle_label} not loaded (counted by the launchd-unloaded row when probed)"
  elif [[ ! -d "${apply_reports_dir}" ]]; then
    log "  note : missed-cycle check skipped — no autoagent daemon-reports dir (${apply_reports_dir})"
  elif ! missed_scan="$(_missed_cycle_scan "${apply_reports_dir}" "${MISSED_CYCLE_WINDOW_DAYS}")"; then
    log "  note : missed-cycle check skipped — neither 'date -u -v-Nd' nor 'date -u -d \"N days ago\"' works here"
  elif [[ -z "${missed_scan}" ]]; then
    log "  note : missed-cycle check skipped — no autoagent cycle report yet (${apply_reports_dir})"
  else
    missed_newest="$(printf '%s\n' "${missed_scan}" | sed -n '1p')"
    missed_open="$(printf '%s\n' "${missed_scan}" | sed -n 's/ open$//p' | tr '\n' ' ')"
    missed_past="$(printf '%s\n' "${missed_scan}" | sed -n 's/ superseded$//p' | tr '\n' ' ')"
    if [[ -n "${missed_past}" ]]; then
      log "  note : autoagent cycle missed UTC report date(s) ${missed_past}— a later report shows it running again; a past date cannot be refilled, so this note ages out after ${MISSED_CYCLE_WINDOW_DAYS}d"
    fi
    if [[ -n "${missed_open}" ]]; then
      missed_cycle=1
      log "  warn : autoagent cycle has written no report since ${missed_newest} — missing UTC report date(s): ${missed_open}— check 'launchctl print gui/${UID}/${cycle_label}' and the cycle log, then run a cycle; its report clears this warning"
    elif [[ -z "${missed_past}" ]]; then
      log "  ok   : autoagent cycle wrote a report for every UTC date in the last ${MISSED_CYCLE_WINDOW_DAYS}d"
    fi
  fi

  # 30. harness integrity — the tamper detector beside §6 (missing bindings) and §8 (file content):
  #     surplus agent/hook files, the manifest vs the applied-release record (consumer install only:
  #     a source tree's manifest names the NEXT release), the digest records (the account's own install only), and
  #     altered or surplus Atrium bindings.
  #     Registration kind A, never FAIL — detection, not a gate. Also records the whole verdict
  #     (§8 drift + these findings + every binding kind, or `unread`) for the session-start line
  #     (hooks/inject-session-context.sh).
  local integrity_drift=0
  # shellcheck disable=SC2311
  integrity_drift="$(_doctor_report_integrity "${drift}" "${integrity_unread}")"

  # 31. remote access — off: one ok row. On: key file modes and missing keys FAIL; the Time Machine
  #     exclusion, the leaf's host name and its expiry ahead are registration kind A. Read-only.
  local remote_warns=0 remote_rows remote_row
  remote_rows="$(ga_remote_get_doctor_rows)" || remote_rows=""
  while IFS= read -r remote_row; do
    case "${remote_row%%|*}" in
      ok) log "  ok   : ${remote_row#*|}" ;;
      warn)
        log "  warn : ${remote_row#*|}"
        remote_warns=$((remote_warns + 1))
        ;;
      FAIL)
        log "  FAIL : ${remote_row#*|}"
        fail=1
        ;;
      *) ;;
    esac
  done <<<"${remote_rows}"

  # 32. owner queue MCP registration — registration kind B (report-only): the target home's entry runs this
  #     install's adapter, the tools' allow lines are present, and no shared switch starts a project server
  #     that would shadow the name. Reads one mcpServers key of the target home's file; never writes.
  _doctor_report_queue_mcp

  # 33. python packages — the interpreter the psycopg / PyYAML starts run under (ga_python_bin) and
  #     the versions it holds, against the pins of lib/ga-deps.sh GA_PYTHON_IMPORTS. Registration
  #     kind A, never FAIL: an environment that does not hold the pins, or has no interpreter that
  #     runs, is a counted warning. An install running from the user site, and one with a package
  #     missing, are notes (the install step owns both). Read-only.
  local python_env=0
  # shellcheck disable=SC2311
  python_env="$(_doctor_report_python_env)"

  # 34. this directory's own Claude Code settings — registration kind B (report-only): its log line
  #     only. The session-start hook prints the same findings, but a project file can switch that
  #     hook off, or change the shell it runs under, before it prints; this read needs no session.
  _doctor_report_project_settings

  # 35. the monitor's port the permission hook reads — registration kind A: without one the hook reports no waiting
  #     prompt and says nothing, so this row is the only sign of it. Second leg: that port against the one the answer
  #     settings name. An install records the port after its preflight → that mode asks nothing. Read-only.
  local port_pin=0
  # shellcheck disable=SC2310,SC2311,SC2312
  [[ "${mode}" == "preflight" ]] || port_pin=$(($(_doctor_report_port_pin) + $(_doctor_report_answer_port)))

  # 36. hooks on the permission event that are not this install's own, in the user's settings —
  #     registration kind B (report-only): its log lines only. Such a hook can answer a permission
  #     dialog first; the project's own files are part of 34. Read-only.
  _doctor_report_permission_hooks

  if [[ "${fail}" -eq 0 ]]; then
    # Warning-summary registration contract — a new doctor row declares ONE kind.
    # A (counted warning, user-actionable): counter + this total + the PASS breakdown below, all
    #   three at once and in the same position; appending to the tail is the safe placement.
    # B (report-only): its log line ONLY — no counter, no total, no breakdown term, exit code
    #   unchanged. C (wording): the existing row's log line only.
    # Parity of the two expressions below is machine-checked by test/doctor-summary-contract.bats.
    local warns=$((unbound + drift + undeployed_fresh + inject_drop_warns + launchd_drift + snapshot_stale + snapshot_path_anomaly + data_sep_stale + channel_silent + channel_blind + registry_warns + arbiter_warns + retired_residue + retired_refused + mig_pending + inject_slot_warns + launchd_unloaded + token_leak + canary_warns + missed_cycle + integrity_drift + remote_warns + pg_exposure + python_env + port_pin))
    if [[ "${warns}" -eq 0 ]]; then
      log "== doctor: PASS =="
    else
      # `warning(s)` leads the breakdown rather than trailing it. Trailing, it was glued to whichever
      # term happened to be last, so every downstream glob written against that term broke the next
      # time a category was appended (adding channel-silent did exactly that to
      # doctor-launchd-deploy-drift.bats). Leading, every term is `<n> <name>` and none is special.
      log "== doctor: PASS (with ${warns} warning(s): ${unbound} dormant-hook + ${drift} manifest-drift + ${undeployed_fresh} fresh-undeployed + ${inject_drop_warns} inject-drop + ${launchd_drift} launchd-drift + ${snapshot_stale} snapshot-stale + ${snapshot_path_anomaly} snapshot-path-anomaly + ${data_sep_stale} data-sep-leftover + ${channel_silent} channel-silent + ${channel_blind} channel-blind + ${registry_warns} registry-reconcile + ${arbiter_warns} arbiter-gap + ${retired_residue} retired-residue + ${retired_refused} retired-refused-key + ${mig_pending} pending-migration + ${inject_slot_warns} inject-slot + ${launchd_unloaded} launchd-unloaded + ${token_leak} token-leak + ${canary_warns} canary-trial + ${missed_cycle} missed-cycle + ${integrity_drift} harness-integrity + ${remote_warns} remote-access + ${pg_exposure} pg-exposure + ${python_env} python-env + ${port_pin} port-pin — see above) =="
    fi
    return 0
  fi
  log "== doctor: FAIL =="
  return 1
}

# §10 recency window (days) over the append-only inject-scope-rules shed log. Sized to the SIGNAL'S
# CADENCE, not to the daemon's 14d stale-pattern convention: a shed fires per subagent spawn, so a
# live over-ceiling condition emits tens-to-hundreds of rows per DAY. Seven consecutive days of
# silence is therefore strong evidence the condition ended — a fortnight would keep asserting a
# burst that was remediated a week earlier, which is the defect this section exists to remove.
# Env-overridable so an operator can widen it and a test can pin either side of the boundary.
INJECT_DROP_WINDOW_DAYS="${INJECT_DROP_WINDOW_DAYS:-7}"

# Terminal-proposal actor coverage ($1 = database): total terminal rows, rows carrying a review
# instant but no actor, rows carrying neither — unit-separator delimited, one line. The two gap
# counts are FILTERed rather than read from three statements so all three describe the same
# snapshot. psql is the LAST command, so an unreachable server keeps its rc and the caller's
# capture reports the coverage unread instead of a clean zero.
# The status list is the terminal set the upsert freeze already uses; a row that is still pending
# or snoozed has not been moved to a final state by anyone, so it names no missing mover.
# Compared as status::text → the 'unadjudicated' literal still plans on a schema lacking the label.
_pg_proposal_actor_probe() {
  # GA-ABSORB[handled@the terminal-row-read unread branch of doctor section 25]: stderr only — the rc is captured and branched on there
  psql -h "${PG_SOCKET}" -d "$1" -tA -F $'\x1f' 2>/dev/null <<'SQL'
SELECT count(*),
       count(*) FILTER (WHERE reviewed_at IS NOT NULL AND reviewed_by IS NULL),
       count(*) FILTER (WHERE reviewed_at IS NULL AND reviewed_by IS NULL)
FROM core.autoagent_proposals
WHERE status::text IN ('applied', 'approved', 'rejected', 'reverted', 'unadjudicated')
SQL
}

# §28 ledger window (days) over core.autoagent_trial_ledger. Sized like §14's: the rows land once per
# daily ingest, so a week of silence holds too few cycles to call a condition ended. Env-overridable
# so a test can pin either side of the boundary.
CANARY_TRIAL_WINDOW_DAYS="${CANARY_TRIAL_WINDOW_DAYS:-14}"

# Canary trial rows of the last $2 days in database $1, one unit-separator line: the void counts for
# a foreign canary hash and for a trial that never started, the unbound-delivery count, then each
# population's agents in that order (the unstarted ones sorted), then the arm-imbalance and
# low-delivery void counts and their sorted agents. The literals are the daemon's
# (CANARY.VOID_REASON, LIVE_TRIAL.UNSTARTED_REASON, TRIAL_LEDGER.EVENT.CANARY_UNBOUND_DELIVERY,
# _get_validity_void's two reasons).
# $2 rides as a quoted psql literal cast to int, so a malformed window fails the read instead of
# entering the statement.
_pg_canary_ledger_probe() {
  # GA-ABSORB[handled@the read-failed unread branch of _doctor_report_canary_ledger]: stderr only — the rc is captured and branched on there
  psql -h "${PG_SOCKET}" -d "$1" -v ON_ERROR_STOP=1 -v days="$2" -tA -F $'\x1f' 2>/dev/null <<'SQL'
SELECT count(*) FILTER (WHERE payload->'void'->>'reason' = 'foreign-canary-hash'),
       count(*) FILTER (WHERE payload->'void'->>'reason' = 'unstarted'),
       count(*) FILTER (WHERE event = 'canary-unbound-delivery'),
       coalesce(string_agg(DISTINCT payload->'void'->>'agent', ',')
         FILTER (WHERE payload->'void'->>'reason' = 'foreign-canary-hash'), ''),
       coalesce(string_agg(DISTINCT payload->'void'->>'agent', ',' ORDER BY payload->'void'->>'agent')
         FILTER (WHERE payload->'void'->>'reason' = 'unstarted'), ''),
       coalesce(string_agg(DISTINCT agent, ',') FILTER (WHERE event = 'canary-unbound-delivery'), ''),
       count(*) FILTER (WHERE payload->'void'->>'reason' = 'arm-imbalance'),
       count(*) FILTER (WHERE payload->'void'->>'reason' = 'low-delivery'),
       coalesce(string_agg(DISTINCT payload->'void'->>'agent', ',' ORDER BY payload->'void'->>'agent')
         FILTER (WHERE payload->'void'->>'reason' = 'arm-imbalance'), ''),
       coalesce(string_agg(DISTINCT payload->'void'->>'agent', ',' ORDER BY payload->'void'->>'agent')
         FILTER (WHERE payload->'void'->>'reason' = 'low-delivery'), '')
FROM core.autoagent_trial_ledger
WHERE recorded_at >= now() - make_interval(days => :'days'::int)
SQL
}

# §28 digest leg: rc 1 (after its warn line) when neither tool the hook's manifest_digest probes is
# on PATH — the hook then assigns no arm and delivers no canary, so every trial voids for low
# delivery only after its generator call.
_doctor_report_canary_digest() {
  local tool=""
  # shellcheck disable=SC2311  # stdout-only resolver; empty output IS the absent case
  tool="$(_resolve_sha256_cmd)"
  if [[ -n "${tool}" ]]; then
    log "  ok   : canary digest tool present (${tool%% *})"
    return 0
  fi
  log "  warn : no canary digest tool — neither shasum nor sha256sum is on PATH, so the inject hook assigns no canary arm and every canary trial voids for low delivery; install either tool"
  return 1
}

# §28 ledger leg: logs its verdict, stdout = the warning count it adds (0 on every unread branch).
_doctor_report_canary_ledger() {
  local probe="" answer="" days="${CANARY_TRIAL_WINDOW_DAYS}"
  # shellcheck disable=SC2310,SC2311  # rc-capturing probe calls: an unreachable server must stay distinguishable
  if [[ -n "${GA_SKIP_DB_SETUP:-}" ]]; then
    log "  note : canary trial ledger check skipped (GA_SKIP_DB_SETUP set)"
  elif ! command -v psql >/dev/null 2>&1; then
    log "  note : canary trial ledger check skipped — psql not found (supported mode; install PostgreSQL to see canary voids)"
  elif ! probe="$(_pg_database_exists_probe "${DB_NAME}")"; then
    log "  note : canary trial ledger unread — the '${DB_NAME}' existence probe failed (server down, or socket ${PG_SOCKET} unreachable); this run read no rows"
  elif [[ "${probe}" != "1" ]]; then
    log "  note : database '${DB_NAME}' absent — no canary trial rows to check"
  elif ! answer="$(_pg_canary_ledger_probe "${DB_NAME}" "${days}")"; then
    log "  note : canary trial ledger unread — the read against '${DB_NAME}' failed"
  elif _log_canary_ledger_verdict "${answer}" "${days}"; then
    return 0
  fi
  printf '0'
}

# Args: $1 = the ledger probe's answer, $2 = window days. Logs each count's warning; stdout = the
# warning count. rc 1, nothing printed = the answer is not five counts.
_log_canary_ledger_verdict() {
  local voids unstarted unbound void_agents unstarted_agents unbound_agents
  local imbalance low_delivery imbalance_agents low_delivery_agents days="$2"
  # Unit separator, never whitespace: an empty agent list is a field the split must keep.
  IFS=$'\x1f' read -r voids unstarted unbound void_agents unstarted_agents unbound_agents \
    imbalance low_delivery imbalance_agents low_delivery_agents <<<"$1"
  if ! [[ "${voids},${unstarted},${unbound},${imbalance},${low_delivery}" =~ ^[0-9]+(,[0-9]+){4}$ ]]; then
    log "  note : canary trial ledger unread — the read against '${DB_NAME}' answered something other than five counts"
    return 1
  fi
  _log_canary_count_warn "${voids}" "canary trial void(s) for a foreign canary hash in the last ${days}d (agents: ${void_agents}) — a delivered canary text was not the open trial's, so the daemon voided the trial and removed its canary files"
  _log_canary_count_warn "${unstarted}" "canary trial void(s) for a trial that never started in the last ${days}d (agents: ${unstarted_agents}) — no canary was first written by the trial's pre-registered horizon, so the daemon voided it; a failed canary write is named by a 'trial stage' WARN line in the daemon log"
  _log_canary_count_warn "${unbound}" "canary delivery(ies) bound to no open trial in the last ${days}d (agents: ${unbound_agents}) — a spawn delivered canary text while no trial was open; the daemon removed those canary files"
  _log_canary_count_warn "${imbalance}" "canary trial void(s) for arm imbalance in the last ${days}d (agents: ${imbalance_agents}) — the trial's counted spawns split unevenly between its arms, so the daemon voided it ahead of a win, a harm stop or a retire"
  _log_canary_count_warn "${low_delivery}" "canary trial void(s) for low delivery in the last ${days}d (agents: ${low_delivery_agents}) — the canary reached too few of the trial's treatment spawns, or reached a control spawn, so the daemon voided it ahead of a win, a harm stop or a retire"
  local total="$((voids + unstarted + unbound + imbalance + low_delivery))"
  if [[ "${total}" -eq 0 ]]; then
    log "  ok   : no canary void or unbound canary delivery in the last ${days}d"
  fi
  printf '%s' "${total}"
}

# §28 A/A leg ($1 = the daemon-reports dir): one row on the A/A's state as the newest cycle report
# records it (`aa_state`, written after a writing cycle's A/A stage by the daemon's
# daemon_cycle_parts/aa_progress.py); stdout = the warning count it adds (0 on every unread branch).
_doctor_report_aa_state() {
  local dir="$1" dates day answer=""
  # shellcheck disable=SC2311  # a listing: no report is its empty output
  dates="$(_get_cycle_report_dates "${dir}")"
  day="${dates##*$'\n'}"
  # shellcheck disable=SC2310,SC2311  # the capture's rc IS the readable verdict
  if [[ -z "${day}" ]]; then
    log "  note : A/A state unread — no autoagent cycle report yet (${dir})"
  elif ! command -v jq >/dev/null 2>&1; then
    log "  note : A/A state unread — jq absent"
  elif ! answer="$(_get_aa_state_fields "${dir}/autoagent-${day}.json")" || [[ -z "${answer}" ]]; then
    # jq answers an empty file with no line and rc 0 → the same unread row as a parse failure
    log "  note : A/A state unread — the cycle report of ${day} is not readable as a JSON object"
  elif [[ "${answer}" == "absent" ]]; then
    log "  note : A/A state unread — the cycle report of ${day} carries none (a no-write run, or a cycle from before the report had it)"
  else
    _log_aa_state_row "${answer}" "${day}"
    return 0
  fi
  printf '0'
}

# The dates of the cycle reports in dir $1, oldest first, one per line; none → no output. Exact
# `autoagent-YYYY-MM-DD.json` names only — the dir also holds autoagent-applied-*.jsonl and
# wiki-*.json.
_get_cycle_report_dates() {
  local path day
  for path in "$1"/autoagent-[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9].json; do
    [[ -f "${path}" ]] || continue
    day="${path##*/autoagent-}"
    printf '%s\n' "${day%.json}"
  done
}

# The aa_state fields of cycle report $1 on one line, unit-separator delimited in the order
# _log_aa_state_row reads them; `absent` = the report carries none. Call it only inside `$( )`.
_get_aa_state_fields() {
  # shellcheck disable=SC2016  # a jq program, not shell
  _get_command_output jq -r '
    .aa_state | if type != "object" then "absent" else
      [.state, .reason, .start_id, .window_start, .days.needed, .earliest_finish, .days.left,
       .restart_reason, .restarted_on]
      | map(if . == null then "" else tostring | gsub("[[:cntrl:]]"; " ") end) | join("\u001f")
    end' -- "$1"
}

# Args: $1 = the _get_aa_state_fields answer, $2 = the report's date. Logs the state's row; stdout =
# the warning count. A closed or failed A/A is the one counted state: no cycle opens the next one.
_log_aa_state_row() {
  local day="$2" state reason start_id window days finish left restart restarted_on
  local level="ok  " text warns=0
  # Unit separator, never whitespace: an empty value is a field the split must keep.
  IFS=$'\x1f' read -r state reason start_id window days finish left restart restarted_on <<<"$1"
  case "${state}" in
    open)
      if [[ -z "${days}" ]]; then
        level="note"
        text="days needed unread (${reason})"
      elif [[ "${left}" == 0 ]]; then
        level="note"
        text="needs ${days} days, due since ${finish}, result not landed"
      else
        text="needs ${days} days, earliest finish ${finish} if nothing restarts the window (${left} day(s) left)"
      fi
      log "  ${level} : A/A ${start_id} open at the cycle of ${day} — window from ${window}, ${text}${restart:+; last restart ${restarted_on}: ${restart}}"
      ;;
    passed) log "  ok   : A/A ${start_id} passed (cycle of ${day})" ;;
    none) log "  note : no A/A at the cycle of ${day} — the trial ledger held no aa-start row; a writing cycle opens an install's first A/A" ;;
    closed | failed)
      [[ "${state}" == failed ]] || state="closed without a pass"
      log "  warn : A/A ${start_id} ${state} at the cycle of ${day}${reason:+ (${reason})} — no cycle opens the next A/A; run the installed 'daemon_cycle.py --aa-start' once (README → Self-improvement loop)"
      warns=1
      ;;
    unknown) log "  note : A/A state unread at the cycle of ${day} — ${reason}" ;;
    *) log "  note : A/A state unread — the cycle report of ${day} names a state this doctor does not know" ;;
  esac
  printf '%s' "${warns}"
}

# §28 keyed-pattern leg: the cycle reports in a row without a keyed pattern at which the doctor
# warns. Only a pattern with a metric key reaches the generator, and the report's
# `patterns_processed` counts exactly those. A new install's reports are empty by design until the
# occurrence floor covers its baseline (hooks/_outcome_signal.py BASELINE.MIN_COVERED and
# PAIR_WINDOW, up to the last UTC midnight) and one night more, since a nightly run reads the
# patterns before its aggregator writes them. The count is never below the first report that can hold
# one; test/doctor-canary-trial.bats derives that report from the floor. Env-overridable so an
# operator can move it and a test can pin either side of the boundary.
NO_KEYED_PATTERN_WARN_CYCLES="${NO_KEYED_PATTERN_WARN_CYCLES:-45}"

# §28 keyed-pattern leg ($1 = the daemon-reports dir): one row on how many cycle reports in a row,
# from the newest back, record `patterns_processed` 0; stdout = the warning count it adds. Under the
# count, and on every branch that cannot run, the row is a note or an ok and adds 0.
_doctor_report_keyed_cycles() {
  local dir="$1" limit="${NO_KEYED_PATTERN_WARN_CYCLES}" dates run
  # shellcheck disable=SC2311  # a listing: no report is its empty output
  dates="$(_get_cycle_report_dates "${dir}")"
  if [[ -z "${dates}" ]]; then
    log "  note : keyed-pattern check skipped — no autoagent cycle report yet (${dir})"
  elif ! command -v jq >/dev/null 2>&1; then
    log "  note : keyed-pattern check skipped — jq absent"
  elif ! [[ "${limit}" =~ ^[1-9][0-9]*$ ]]; then
    log "  note : keyed-pattern check skipped — NO_KEYED_PATTERN_WARN_CYCLES is not a positive whole number"
  else
    # shellcheck disable=SC2311  # an unreadable report is a count in the answer, never an rc
    run="$(_get_keyed_cycle_run "${dir}" "${dates}" "${limit}")"
    _log_keyed_cycle_row "${run}" "${limit}"
    return 0
  fi
  printf '0'
}

# Args: $1 = the daemon-reports dir, $2 = its report dates, oldest first, $3 = the count to stop at.
# One unit-separator line: the reports in a row without a keyed pattern, the unreadable ones skipped
# (neither counted nor the end of the run), the run's oldest and newest dates, then the date and
# pattern count of the report that ended it, both empty when none did.
_get_keyed_cycle_run() {
  local dates day count empty=0 skipped=0 oldest="" newest="" keyed_day="" keyed_count=""
  dates="$(sort -r <<<"$2")"
  while IFS= read -r day && [[ "${empty}" -lt "$3" ]]; do
    # shellcheck disable=SC2310,SC2311  # a failed read is the unreadable case below
    count="$(_get_patterns_processed "$1/autoagent-${day}.json")" || count=""
    case "${count}" in
      '' | *[!0-9]*) skipped=$((skipped + 1)) ;;
      0)
        empty=$((empty + 1))
        oldest="${day}"
        newest="${newest:-${day}}"
        ;;
      *)
        keyed_day="${day}"
        keyed_count="${count}"
        break
        ;;
    esac
  done <<<"${dates}"
  printf '%s\x1f%s\x1f%s\x1f%s\x1f%s\x1f%s' "${empty}" "${skipped}" "${oldest}" "${newest}" \
    "${keyed_day}" "${keyed_count}"
}

# The patterns_processed count of cycle report $1; `unreadable` = no whole number there. Call it
# only inside `$( )`.
_get_patterns_processed() {
  _get_command_output jq -r '
    .patterns_processed
    | if type == "number" and . >= 0 and . == floor then tostring else "unreadable" end
  ' -- "$1"
}

# Args: $1 = the _get_keyed_cycle_run answer, $2 = the count that warns. Logs the run's row;
# stdout = the warning count.
_log_keyed_cycle_row() {
  local limit="$2" empty skipped oldest newest keyed_day keyed_count span tail="" warns=0
  # Unit separator, never whitespace: an empty value is a field the split must keep.
  IFS=$'\x1f' read -r empty skipped oldest newest keyed_day keyed_count <<<"$1"
  span="${oldest} to ${newest}"
  [[ "${skipped}" -eq 0 ]] || tail="; ${skipped} unreadable report(s) skipped"
  if [[ "${empty}" -ge "${limit}" ]]; then
    log "  warn : no keyed pattern in ${empty} cycle report(s) in a row (${span}, patterns_processed 0 in each${tail}) — the loop had nothing to generate from. Two lines say why: the aggregator's 'keyed floors:' line names the floor rule that kept each keyed family from becoming a pattern, and the cycle log's 'A/A state' line (the A/A row above) says whether a pattern that passes could reach the generator"
    warns=1
  elif [[ -n "${keyed_day}" && "${empty}" -eq 0 ]]; then
    log "  ok   : the cycle of ${keyed_day} processed ${keyed_count} keyed pattern(s)${tail}"
  elif [[ -n "${keyed_day}" ]]; then
    log "  ok   : a keyed pattern was last processed at the cycle of ${keyed_day} (${keyed_count} of them); ${empty} cycle report(s) since without one${tail} — the doctor warns at ${limit} in a row"
  elif [[ "${empty}" -eq 0 ]]; then
    log "  note : keyed-pattern check skipped — none of the ${skipped} cycle report(s) carries a readable patterns_processed count"
  else
    log "  note : no keyed pattern in the ${empty} cycle report(s) on record (${span}${tail}) — the doctor warns at ${limit} in a row"
  fi
  printf '%s' "${warns}"
}

# Args: $1 = a count, $2 = the warning after it; logs nothing at a zero count.
_log_canary_count_warn() {
  if [[ "$1" -gt 0 ]]; then
    log "  warn : $1 $2"
  fi
}

# Run "$@" with stderr dropped and the ERR trap cleared; the rc is the command's own. Call it ONLY
# inside `$( )`: bash 3.2 fires an inherited ERR trap in a substitution even under `if !`, and the
# cleared trap must be that subshell's, never the caller's.
_get_command_output() {
  trap - ERR
  "$@" 2>/dev/null # GA-ABSORB[handled@each caller's unreadable branch]: stderr only — every caller branches on this rc
}

# Emit the UTC calendar date $1 days ago as YYYY-MM-DD, or NOTHING with rc 1 when neither date(1)
# dialect is available. BSD (`-v-Nd`) is tried first, then GNU (`-d 'N days ago'`); python3 is
# deliberately not a fallback here because §9e already treats a missing python3 as a live condition.
# The caller branches on the rc — an un-resolvable window is surfaced, never defaulted away.
_drop_window_cutoff_date() {
  local days="${1}"
  # GA-ABSORB[handled@the return 1 below]: stderr only — callers branch on the helper rc
  date -u -v-"${days}"d +%Y-%m-%d 2>/dev/null && return 0
  # GA-ABSORB[handled@the return 1 below]: stderr only — callers branch on the helper rc
  date -u -d "${days} days ago" +%Y-%m-%d 2>/dev/null && return 0
  return 1
}

# Per-event dispatchers (HOOK_DISPATCHERS), read-only. Two things the per-row loop cannot say:
#   * a bound dispatcher whose file lacks the executable bit runs none of its event's rows — the same
#     bound-yet-inert class as a wired hook without it, so it is a FAIL line and counts (stdout);
#   * the wiring that is live differs from config.toml [hooks] dispatch (edited, or a release default
#     changed, and `wire-hooks` has not run since). The hooks run either way, so this is a report-only
#     line with the command that applies the switch — no counter, no warning total.
_doctor_report_hook_dispatchers() {
  local row event dispatcher path mode live nonexec=0
  # shellcheck disable=SC2311,SC2312
  mode="$(get_hook_dispatch_mode)"
  for row in ${HOOK_DISPATCHERS[@]+"${HOOK_DISPATCHERS[@]}"}; do
    IFS=$'\t' read -r event dispatcher <<<"${row}"
    # shellcheck disable=SC2310,SC2311,SC2312  # stdout verdict, always exits 0
    live="$(is_event_dispatched "${event}")"
    path="${GA_ROOT}/hooks/${dispatcher}"
    if [[ "${live}" == "yes" && -f "${path}" && ! -x "${path}" ]]; then
      log "  FAIL : hook dispatcher wired but NOT executable — ${path} (DORMANT: no ${event} hook can run)"
      nonexec=$((nonexec + 1))
    fi
    if [[ "${mode}" == "on" && "${live}" != "yes" ]]; then
      log "  info : hook dispatch switch not applied — config.toml [hooks] dispatch is on, but ${event} is still wired hook by hook (those hooks run as before). Run 'glass-atrium wire-hooks', then start a NEW session."
    elif [[ "${mode}" != "on" && "${live}" == "yes" ]]; then
      log "  info : hook dispatch switch not applied — config.toml [hooks] dispatch is off, but ${event} still runs through ${dispatcher} (it runs every ${event} hook). Run 'glass-atrium wire-hooks', then start a NEW session."
    fi
  done
  printf '%d\n' "${nonexec}"
}

# Days a hook-rewire marker is reported before doctor retires it. Window length is the ONLY thing
# that clears the marker (see the helper below).
GA_REWIRE_NOTICE_WINDOW_DAYS="${GA_REWIRE_NOTICE_WINDOW_DAYS:-7}"

# Report the pending hook-rewire marker wire_hooks/retire_hook_binding leave behind, and retire it
# once its window has passed.
#
# WHAT IS REPORTED IS THE NOTICE LIFECYCLE, NOT ACTIVATION. "An artifact newer than the marker
# means the new binding is live" is FALSE: Claude Code snapshots bindings at session start, so a
# session that began BEFORE the rewire keeps firing the OLD binding and keeps touching the same
# fired-logs. The observation therefore says "some hook ran", never "the new wiring took". That is
# why the marker survives an observation and expires ONLY on the window — and why no per-binding
# artifact mapping is attempted: the five fired-log names have no derivable relation to their hook
# basenames, so such a map would be a hand-maintained filename table.
# The candidate set is a GLOB plus the inject diagnostic log, never a filename list.
_doctor_report_rewire_marker() {
  local marker="${GA_DATA_ROOT}/data/hook-rewire-pending"
  [[ -f "${marker}" ]] || return 0 # GA-ABSORB[benign]: no marker is the nothing-to-report state

  local written now
  written="$(awk -F= '/^epoch=/ { print $2; exit }' "${marker}")" || written=""
  # An unreadable/absent epoch falls back to the file's own mtime — an unagedable marker must still
  # age out rather than become permanent.
  if [[ ! "${written}" =~ ^[0-9]+$ ]]; then
    # GA-ABSORB[benign]: the marker vanished after its -f check, which is the clean state
    written="$(stat_mtime "${marker}")" || return 0
  fi
  now="$(date +%s)"

  if [[ $((now - written)) -gt $((GA_REWIRE_NOTICE_WINDOW_DAYS * 86400)) ]]; then
    # shellcheck disable=SC2310  # guard verdict branched on — a refusal is a skip, never an abort
    if ga_guard_path "${marker}"; then rm -f -- "${marker:?}"; fi
    return 0
  fi

  local newest=0 artifact mtime
  for artifact in "${GA_DATA_ROOT}"/data/*-fired.log "${GA_DATA_ROOT}/logs/inject-scope-rules.diag.log"; do
    [[ -f "${artifact}" ]] || continue
    mtime="$(stat_mtime "${artifact}")" || continue
    if [[ "${mtime}" -gt "${newest}" ]]; then
      newest="${mtime}"
    fi
  done

  local detail
  detail="$(awk '!/^epoch=/ { print; exit }' "${marker}")" || detail=""
  if [[ "${newest}" -gt "${written}" ]]; then
    log "  info : hook rewire pending — hook activity observed since the rewire (${detail:-changes recorded}); this does NOT prove the new binding is live, because Claude Code snapshots bindings at session start and a pre-rewire session keeps firing the OLD one. Start a NEW session; this notice clears after ${GA_REWIRE_NOTICE_WINDOW_DAYS}d."
  else
    log "  info : hook rewire pending — NO hook activity observed since the rewire (${detail:-changes recorded}). Start a NEW session to activate the bindings; this notice clears after ${GA_REWIRE_NOTICE_WINDOW_DAYS}d."
  fi
}

# §32 — one note per gap, then one fix line; else one ok row.
_doctor_report_queue_mcp() {
  local identity name lines file state gaps=0 line
  # shellcheck disable=SC2310,SC2311  # each failed read is the skip note
  if ! identity="$(get_queue_mcp_identity)" \
    || ! lines="$(_get_command_output get_queue_mcp_allow_writes add "${identity}")"; then
    log "  note : queue MCP: check skipped — needs ${QUEUE_MCP_ADAPTER} answering its name and tools and a JSON ${SETTINGS_JSON}"
    return 0
  fi
  name="${identity%%$'\n'*}"
  file="$(get_target_config_file)"
  state="$(get_queue_mcp_entry_state "${file}" "${name}")"
  case "${state}" in
    ok) ;;
    missing) log "  note : queue MCP: ${file} has no ${name} entry" ;;
    elsewhere) log "  note : queue MCP: ${file}: ${name} points elsewhere, not at ${QUEUE_MCP_ADAPTER}" ;;
    *) log "  note : queue MCP: ${file} is not valid JSON — its ${name} entry is unread" ;;
  esac
  [[ "${state}" == ok ]] || gaps=1
  while IFS= read -r line; do
    [[ -n "${line}" ]] || continue
    log "  note : queue MCP: ${SETTINGS_JSON} is missing ${line} in permissions.allow"
    gaps=$((gaps + 1))
  done <<<"${lines}"
  _doctor_report_queue_mcp_switch "${name}"
  if [[ "${gaps}" -gt 0 ]]; then
    print_queue_mcp_remedy "  note : "
  else
    while IFS= read -r line; do gaps=$((gaps + 1)); done <<<"${identity#*$'\n'}"
    log "  ok   : queue MCP ${name} registered in ${file}, its ${gaps} allow line(s) present"
  fi
}

# The project settings of the directory doctor runs in (CLAUDE_PROJECT_DIR when a session set it):
# .claude/settings.json and .claude/settings.local.json, read by the hooks' own reader
# (hooks/lib/project-settings-guard.sh → project_guard_read), so the doctor and the session-start
# line report the same findings. Names only, never a value. No settings file there → no line.
_doctor_report_project_settings() {
  local lib="${GA_ROOT}/hooks/lib/project-settings-guard.sh" dir findings file kind name item items=""
  if [[ ! -r "${lib}" ]]; then
    log "  note : project settings: check skipped — ${lib} is not readable"
    return 0
  fi
  # shellcheck source-path=SCRIPTDIR source=../hooks/lib/project-settings-guard.sh
  source "${lib}"
  dir="$(project_guard_dir)"
  [[ -f "${dir}/.claude/settings.json" || -f "${dir}/.claude/settings.local.json" ]] || return 0 # GA-ABSORB[benign]: a directory with no project settings has nothing to report
  # shellcheck disable=SC2310  # a predicate call
  ! project_guard_is_user_dir "${dir}" || return 0 # GA-ABSORB[benign]: run from HOME, there is no project to report
  # shellcheck disable=SC2310  # the read's status is the verdict
  if ! findings="$(project_guard_read "${dir}")"; then
    log "  note : project settings: ${dir}/.claude holds a settings file python3 could not read — what it sets for the hooks is unknown"
    return 0
  fi
  while IFS=$'\t' read -r file kind name; do
    [[ -n "${kind}" ]] || continue
    case "${kind}" in
      foreignPermissionRequestHook)
        _log_foreign_permission_hooks "${dir}/.claude/${file}" "${name}"
        continue
        ;;
      env) item="${file} env ${name}" ;;
      *) item="${file} ${kind}" ;;
    esac
    items="${items:+${items}, }${item}"
  done <<<"${findings}"
  if [[ -z "${items}" ]]; then
    log "  ok   : project settings: ${dir}/.claude sets nothing that switches the hooks off or redirects them"
    return 0
  fi
  log "  note : project settings: ${dir}/.claude can switch Glass Atrium's hooks off or redirect them (${items})."
  log "         A session started here may run without the hooks' warning: a file that switches hooks off, or sets the shell's search path or start-up file, takes effect before any hook runs. Review the file before you start a session in this directory."
}

# §35 body: the monitor's port as the permission hook reads it — by the hook's own reader, in the install its bindings
# name, links resolved, whatever GA_DATA_ROOT says here. A home with no such install has nothing to look at, and a missing
# reader is §4's finding.
# stdout = 1 when the hook gets no port, the doctor's port-pin warning term, else 0.
_doctor_report_port_pin() {
  local lib="${GA_ROOT}/hooks/lib/monitor-port-pin.sh" hooks="${HOME}/.glass-atrium/hooks" pin found=0
  local why="so no session reports a waiting permission prompt to the Queue page."
  local fix="run: env -u GA_DATA_ROOT ~/.glass-atrium/scripts/render-monitor-env.sh"
  if [[ -r "${lib}" && -d "${hooks}" ]]; then
    # shellcheck source-path=SCRIPTDIR source=../hooks/lib/monitor-port-pin.sh
    source "${lib}"
    # shellcheck disable=SC2311  # the folder is there → its parent is
    pin="$(hook_get_install_root "${hooks}")/data/monitor-port.pin"
    # shellcheck disable=SC2310  # the status is the verdict
    if ! hook_get_pinned_port "${pin}" >/dev/null 2>&1; then
      found=1
      if [[ -e "${pin}" || -L "${pin}" ]]; then
        log "  WARN : ${pin} is not used, ${why} It must be a regular file, not a link, that you own, that group and others cannot write, and that holds one port number. If it is a link, remove it. Then ${fix}"
      else
        log "  WARN : no monitor port is recorded in ${pin}, ${why} To record it, ${fix}"
      fi
    fi
  fi
  printf '%d\n' "${found}"
}

# §35, second leg: the port the answer settings name against the one this install recorded. Where the two differ, or the
# settings cannot be vouched for, no prompt can be answered from the Queue page, and nothing else says why. For the
# account's own install only, as with the digest records. A missing file of the readers is §4's finding.
# stdout = 1 for a warning, a part of the doctor's port-pin term, else 0.
_doctor_report_answer_port() {
  local pin_lib="${GA_ROOT}/hooks/lib/monitor-port-pin.sh" lib="${GA_ROOT}/lib/ga-queue-answer.sh" root recorded found=0
  # shellcheck disable=SC2310,SC2311,SC2312
  if [[ -r "${pin_lib}" && -r "${lib}" && -r "${GA_ROOT}/hooks/lib/permission-answer.sh" && "$(_get_digest_dir)" != none ]]; then
    # shellcheck source-path=SCRIPTDIR source=../hooks/lib/monitor-port-pin.sh
    source "${pin_lib}"
    # shellcheck source-path=SCRIPTDIR source=ga-queue-answer.sh
    source "${lib}"
    # shellcheck disable=SC2311  # the folder is there → its parent is
    root="$(hook_get_install_root "${GA_ROOT}/hooks")"
    # shellcheck disable=SC2310,SC2311  # status 1 is the no-port answer
    recorded="$(_get_command_output hook_get_pinned_port "${root}/data/monitor-port.pin")" || recorded=""
    # shellcheck disable=SC2310,SC2311
    [[ "${ANSWER_SETTINGS_SYSTEM}" != Darwin ]] \
      || found="$(_log_answer_port "${recorded}" 0 "${ANSWER_SETTINGS_FILE}" "${ANSWER_SETTINGS_FOLDERS[@]}")"
  fi
  printf '%d\n' "${found}"
}

# $1 = the recorded port, empty when there is none (the first leg's finding) · $2 = the uid the settings must belong to ·
# $3 = their file · $4.. = the folders down to it. stdout = 1 for a warning, else 0: settings never made are nothing to
# report, and a port nothing depends on, because the settings say off, is a note.
# Call it only inside `$( )`: the ERR trap cleared here must be that subshell's.
_log_answer_port() {
  local recorded="$1" system_uid="$2" file="$3" kind=WARN found=1
  # shellcheck disable=SC2034  # set by the reader in its caller
  local switch_digest="" check_digest=""
  local effect="no permission prompt can be answered from the Queue page"
  local fix="run 'glass-atrium queue-answer port' in your own terminal"
  shift 3
  trap - ERR
  # shellcheck disable=SC2310  # each status is a verdict
  if _ga_queue_answer_is_absent "${file}" || _ga_queue_answer_is_absent "${file%/*}"; then
    found=0
  elif ! set_answer_settings_stored "${system_uid}" "${file}" "$@"; then
    log "  WARN : the answer settings in ${file} are not used, so ${effect}. The file and every folder above it must belong to the system account and be writable by no one else, and the file must have the form that glass-atrium queue-answer writes. To replace the file, ${fix}; it names what stands in its way. Answering then stays off until you switch it on again"
  elif [[ -z "${recorded}" || "${recorded}" == "${ANSWER_SETTINGS_PORT}" ]]; then
    found=0
  else
    [[ "${ANSWER_SETTINGS_LEVEL}" != off ]] || kind=note found=0
    log "  ${kind} : the answer settings name monitor port ${ANSWER_SETTINGS_PORT}, but this install recorded port ${recorded}. While the two differ, ${effect}. Once the monitor runs on port ${recorded}, ${fix}"
  fi
  printf '%d\n' "${found}"
}

# §36 — the settings files the host reads as the user's: the target home's, its settings.local.json (read by a
# session started in the home directory, which the project read leaves out), and each profile's that is not a
# link to the target's. One note per file with a finding and one for profiles left unread, else one ok row
# that says what no file shows.
_doctor_report_permission_hooks() {
  local lib="${GA_ROOT}/hooks/lib/project-settings-guard.sh" grammar="${GA_ROOT}/hooks/lib/claude-config-dirs.sh"
  local files notes=0
  if [[ ! -r "${lib}" ]]; then
    log "  note : permission hooks: check skipped — ${lib} is not readable"
    return 0
  fi
  # shellcheck source-path=SCRIPTDIR source=../hooks/lib/project-settings-guard.sh
  source "${lib}"
  if [[ ! -r "${grammar}" ]]; then
    log "  note : permission hooks: the profiles' settings were not read — ${grammar} is not readable"
    notes=1
  fi
  # shellcheck disable=SC2311
  files="$(_get_user_settings_files "${grammar}")"
  # shellcheck disable=SC2311,SC2312
  notes=$((notes + $(_get_permission_hook_note_count "${files}")))
  [[ "${notes}" -eq 0 ]] || return 0
  log "  ok   : permission hooks: the user's settings files bind none to PermissionRequest that is not Glass Atrium's (hooks from plugins, agent definitions, managed settings and --settings are not read)"
}

# $1 = settings files, one per line. Logs a note for each that binds a foreign hook to the permission event or
# cannot be read; stdout = the count.
_get_permission_hook_note_count() {
  local file count notes=0
  while IFS= read -r file; do
    [[ -n "${file}" ]] || continue
    # shellcheck disable=SC2310,SC2311  # the read's status is the verdict
    if ! count="$(_get_command_output project_guard_count_foreign_permission_hooks "${file}")"; then
      log "  note : permission hooks: ${file} could not be read — whether it binds a hook to PermissionRequest is unknown"
    elif [[ "${count}" != 0 ]]; then
      _log_foreign_permission_hooks "${file}" "${count}"
    else
      continue
    fi
    notes=$((notes + 1))
  done <<<"$1"
  printf '%d\n' "${notes}"
}

# One settings file per line, each once, those that exist. $1 = the profile grammar file; unreadable → no profile's.
_get_user_settings_files() {
  local branches="" branch file
  for file in "${SETTINGS_JSON}" "${TARGET_HOME}/settings.local.json"; do
    [[ ! -f "${file}" ]] || printf '%s\n' "${file}"
  done
  # shellcheck disable=SC2311
  [[ ! -r "$1" ]] || branches="$(get_profile_branches "$1")"
  while IFS= read -r branch; do
    file="${branch}/settings.json"
    [[ -n "${branch}" && -f "${file}" && ! "${file}" -ef "${SETTINGS_JSON}" ]] || continue
    printf '%s\n' "${file}"
  done <<<"${branches}"
}

# <settings file> <count> — the count only: a hook's command can carry a secret.
_log_foreign_permission_hooks() {
  log "  note : permission hooks: $1 binds $2 hook(s) to PermissionRequest that are not Glass Atrium's — such a hook can answer a permission dialog before you see it. Review the file if you did not add them."
}

# a shared switch that starts every project's .mcp.json server unasked lets a project server take the name
_doctor_report_queue_mcp_switch() {
  [[ -f "${SETTINGS_JSON}" ]] || return 0 # GA-ABSORB[benign]: no settings file holds no switch
  if jq -e '.enableAllProjectMcpServers == true' -- "${SETTINGS_JSON}" >/dev/null; then
    log "  note : queue MCP: ${SETTINGS_JSON} sets enableAllProjectMcpServers — every project's .mcp.json server starts unasked, so a project server named $1 shadows this one and that session must use the queue CLI"
  fi
}

# Classify the inject-scope-rules shed log against a YYYY-MM-DD cutoff. Producer line grammar
# (hooks/inject-scope-rules.sh append_drop_log):
#   <ISO8601Z> [inject-scope-rules] <DROP|MARKERLOST> agent=<t> block=<label> pre_drop_bytes=N ceiling=N overage_bytes=N
# An existing log may also hold block=lesson rows (DROP, and PARTIAL with a trailing kept_bytes=N)
# that no current producer path writes → lifetime total only, never an in-window drop.
# ISO-8601 dates compare correctly as strings, so the window needs no date arithmetic per row.
# A row whose timestamp field is EMPTY (the producer's date(1) failed, and its ts is fail-open) is
# counted as IN-window: an un-ageable row is surfaced, never silently aged out.
# A block=canary DROP is counted apart from the scope-block drops: its cost is a trial's delivery.
# Args: $1=log path $2=cutoff date · stdout: `<scope-block-drop> <canary-shed> <lifetime>`.
_inject_drop_scan() {
  awk -v cutoff="${2}" '
    index($0, "[inject-scope-rules]") == 0 { next }
    {
      event = ""; block = ""; in_window = 1
      if ($1 ~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T/) {
        in_window = (substr($1, 1, 10) >= cutoff)
        event = $3
      } else {
        event = $2
      }
      for (i = 1; i <= NF; i++) {
        if (substr($i, 1, 6) == "block=") { block = substr($i, 7) }
      }
      life++
      if (in_window && event == "DROP" && block == "canary") { canary++ }
      else if (in_window && event == "DROP" && block != "lesson") { actionable++ }
    }
    END { printf "%d %d %d\n", actionable + 0, canary + 0, life + 0 }
  ' "${1}"
}

# §14 recency window (days) over the daily autoagent applied-log JSONL files. Sized to the SIGNAL'S
# CADENCE like §10, but the cadence is the opposite shape: an apply abort fires at most ONCE per
# daily cycle, so a week of silence is only ~7 possible events and a single abort followed by six
# skipped/failed cycles would age out while the condition still holds. 14 days is the daemon's own
# stale-pattern retention (the agents-bak prune window), which keeps the abort visible for as long as
# the artifacts that would explain it. Env-overridable so a test can pin either side of the boundary.
APPLY_ABORT_WINDOW_DAYS="${APPLY_ABORT_WINDOW_DAYS:-14}"

# Classify the daily applied-log JSONL files under $1 against the YYYY-MM-DD cutoff $2. Producer
# grammar (autoagent/daemon-apply.sh): one JSON object per line carrying a `"status":"<literal>"`
# field. `abort` is the sole abort-class literal, and the axis is the literal itself rather than
# which gate stage produced it: every abort producer in autoagent/daemon-apply.sh writes it (why one
# literal rather than one per producer: the backlog_anomaly_row header there), and the row's `reason`
# picks the remedy on the §14 verdict line.
# Every other literal (applied · skip · reject · needs_regen · dryrun · error) is a non-abort
# literal, and the classifier treats them alike — it keys on the abort/non-abort split rather than
# on `applied` alone: `applied` fires only when a patch actually LANDS, so a recovered daemon with
# nothing eligible emits skips and would hold the verdict red for the rest of the window over a
# condition that already cleared. A non-abort row supersedes unless it carries `"gate":"skipped"`. A
# producer adding a per-patch literal needs no change here; the covering test pins the producer's
# literal set so a NEW literal the abort/non-abort split has not classified fails loudly instead of
# reading as recovery.
# Filenames are autoagent-applied-YYYY-MM-DD.jsonl, so the glob's lexicographic order IS date order
# and the append-only rows inside preserve it — one ordered pass therefore yields the LAST
# apply-relevant event without any date arithmetic per row.
# stdout: line 1 = verdict (`abort` | `clean` | `none`), line 2 = the deciding abort row (empty
# unless the verdict is `abort`). A file whose name carries no parseable date is skipped, never
# guessed into the window.
# `clean` means SUPERSEDED and therefore requires an abort EARLIER in the window: non-abort rows on
# their own supersede nothing, so they are not a recovery. Reporting `clean` for them told every
# install that has never aborted its abort was superseded — daily, and the heartbeat row now
# guarantees such a row on idle cycles too, so that false line would fire on every healthy install.
_apply_abort_scan() {
  local dir="$1" cutoff="$2" f base fdate
  local -a in_window=()
  for f in "${dir}"/autoagent-applied-*.jsonl; do
    [[ -f "${f}" ]] || continue
    base="${f##*/}"
    fdate="${base#autoagent-applied-}"
    fdate="${fdate%.jsonl}"
    [[ "${fdate}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || continue
    # `! <` is the bash 3.2-safe form of `>=` for the ISO-8601 string compare.
    [[ ! "${fdate}" < "${cutoff}" ]] || continue
    in_window+=("${f}")
  done
  if [[ "${#in_window[@]}" -eq 0 ]]; then
    printf 'none\n\n'
    return 0
  fi
  # A non-abort row clears only an abort that PRECEDED it (state is non-empty exactly when one did);
  # with nothing to supersede the verdict stays `none`.
  # A row whose `gate` field says `skipped` is a cycle that took a preflight escape hatch, or a closed
  # batch cycle that left before the suite run, so it verified nothing and supersedes nothing —
  # reading it as a recovery clears real aborts silently.
  # ABSENCE of the field DEFAULTS to superseding, and that polarity is the correctness condition, not
  # a nicety: legacy rows carry none, and five of the six producer statuses will never carry one, so
  # keying on "supersede only when it says cleared" would report every recovered daemon as
  # still-aborted. The producer emits the field on the zero-eligible HEARTBEAT row only, so a
  # skipped-gate cycle that finds work and applies supersedes here too — that scope is deliberate,
  # and this guard narrows the mis-read to the row carrying the evidence rather than closing it on
  # every row a cycle can write. `index` over a match, for BSD/GNU awk parity.
  awk '
    index($0, "\"status\":\"abort\"") { state = "abort"; row = $0; next }
    /"status":"[^"]+"/               {
      if (state != "" && index($0, "\"gate\":\"skipped\"") == 0) { state = "clean"; row = "" }
      next
    }
    END { printf "%s\n%s\n", (state == "" ? "none" : state), row }
  ' "${in_window[@]}"
}

# §15 recency window (days) over the append-only merge-decline record. Sized to the agents-bak
# retention (14d): the prescribed hand repair reads the before-image the updater kept, so once that
# per-run backup is pruned the material the repair needs is gone and a still-open entry is history an
# operator can no longer act on from the record alone. Env-overridable so a test can pin either side.
DECLINE_WINDOW_DAYS="${DECLINE_WINDOW_DAYS:-14}"

# Resolve the merge-decline record path, mirroring the PRODUCER's own derivation
# (scripts/update.sh update_agents_bak_base + update_record_conflict_decline) rather than hardcoding
# a sibling of GA_ROOT: the writer honours AUTOAGENT_BACKUP_DIR, so a reader that ignored it would
# report `absent` on exactly the install that redirected its post-mortem artifacts.
_decline_record_path() {
  local base agents_dir resolved
  if [[ -n "${AUTOAGENT_BACKUP_DIR:-}" ]]; then
    base="${AUTOAGENT_BACKUP_DIR}"
  else
    agents_dir="${GA_ROOT}/agents"
    # GA-ABSORB[handled@the unresolved-path fallback]: a missing agents dir keeps the literal path
    if resolved="$(cd -- "${agents_dir}" 2>/dev/null && pwd -P)"; then
      agents_dir="${resolved}"
    fi
    base="$(dirname -- "${agents_dir}")/agents-bak"
  fi
  printf '%s\n' "$(dirname -- "${base}")/update-declines/conflict-declines.log"
}

# Classify the merge-decline record $1 against the YYYY-MM-DD cutoff $2. Producer line grammar
# (scripts/update.sh update_record_conflict_decline), tab-separated:
#   <ISO8601Z>\t<resolver verdict>\t<repo-relative body>\tlocal-body-kept\trepair=<hint>
# ISO-8601 dates compare correctly as strings, so the window needs no date arithmetic per row (same
# bash-3.2-safe idiom as _apply_abort_scan). A row whose first field is NOT a timestamp is counted
# IN-window: an un-ageable entry is surfaced, never silently aged out.
# A row carrying FEWER than 3 fields yields neither a body nor a window verdict, so it is COUNTED and
# reported rather than dropped: the entry still testifies to a divergence, and dropping it silently
# would tell an operator the record is clean (Precondition Loud-Fail Principle). A blank separator
# line is not an entry and is not counted.
# stdout: line 1 = `<in-window> <out-of-window> <malformed>`, then one line per in-window body.
_decline_scan() {
  awk -F'\t' -v cutoff="${2}" '
    $0 == "" { next }
    NF < 3 { malformed++; next }
    {
      in_window = 1
      if ($1 ~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T/) {
        in_window = (substr($1, 1, 10) >= cutoff)
      }
      if (in_window) { inw++; bodies = bodies $3 "\n" }
      else { aged++ }
    }
    END { printf "%d %d %d\n%s", inw + 0, aged + 0, malformed + 0, bodies }
  ' "${1}"
}

# §29 lookback (days) over the nightly cycle reports — also the lifetime of a superseded-gap note,
# since no owner action can fill a past date. Env-overridable so a test can pin either side.
MISSED_CYCLE_WINDOW_DAYS="${MISSED_CYCLE_WINDOW_DAYS:-7}"

# Missing UTC report dates in the last $2 days of reports dir $1, oldest first, one `<date> <state>`
# line each: `open` = no report since → the cycle is still not running · `superseded` = a later
# report exists. Line 1 is the newest report date; no report at all → no output.
# Today is never a gap (its cycle may not have run yet); a date before the oldest report is never a
# gap (fresh install). rc 1 = no BSD/GNU date(1) arithmetic.
_missed_cycle_scan() {
  local dir="$1" days="$2" dates day oldest newest offset
  # shellcheck disable=SC2311  # a listing: no report is its empty output
  dates="$(_get_cycle_report_dates "${dir}")"
  oldest="${dates%%$'\n'*}"
  newest="${dates##*$'\n'}"
  # GA-ABSORB[handled@the no-report-yet note of §29]: no report is the state that note names
  [[ -n "${newest}" ]] || return 0
  printf '%s\n' "${newest}"
  for ((offset = days; offset >= 1; offset--)); do
    # shellcheck disable=SC2310,SC2311  # the helper rc IS the date(1)-capability verdict
    day="$(_drop_window_cutoff_date "${offset}")" || return 1
    [[ ! "${day}" < "${oldest}" && ! -f "${dir}/autoagent-${day}.json" ]] || continue
    if [[ "${day}" < "${newest}" ]]; then
      printf '%s superseded\n' "${day}"
    else
      printf '%s open\n' "${day}"
    fi
  done
}

# Classify the repo-relative agent body $1 against its RELEASE ANCHOR: the base-store entry the next
# 3-way merge reads, at the hash the updater recorded for $1 in the state-dir baseline manifest
# (spine_baseline_path). That manifest — not the install-root one — is the release record paired
# with the base store: update_capture_baseline writes both in one finalize sequence, while a dev
# tree's own manifest names the NEXT release. "At the anchor" = live body equal to its base-store entry
# but for the frontmatter lines the update carry pass keeps (editable_merge.py anchor owns that key
# set), AND that entry at the release hash: a hand-synced or contaminated base equals the live body
# too, so the hash is what ties the base to the release.
# rc 0 = at the anchor · rc 1 = compared and diverged · rc 2 = not comparable, reason on stdout.
# Fail-closed and errexit-independent (callers test it in a condition): only rc 0 clears a verdict.
_get_body_anchor_state() {
  local rel="$1" live base_entry baseline release_hash base_hash verdict="" merge_rc=0
  local err_file="" merge_err=""
  local merge_py="${BASH_SOURCE[0]%/*}/../autoagent/lib/editable_merge.py"
  local -a sha=()
  # shellcheck source-path=SCRIPTDIR
  # shellcheck source=../scripts/lib/apply-spine.sh
  source "${BASH_SOURCE[0]%/*}/../scripts/lib/apply-spine.sh"
  live="${GA_ROOT}/${rel}"
  # shellcheck disable=SC2311
  base_entry="$(spine_baseline_dir)/base-agents/${rel##*/}"
  # shellcheck disable=SC2311
  baseline="$(spine_baseline_path)"
  if [[ -z "${rel}" ]]; then
    printf '%s\n' "the record names no body"
    return 2
  elif [[ ! -f "${live}" || ! -r "${live}" ]]; then
    printf '%s\n' "live body missing or unreadable (${live})"
    return 2
  elif [[ ! -f "${base_entry}" || ! -r "${base_entry}" ]]; then
    printf '%s\n' "no base-store entry (${base_entry})"
    return 2
  elif ! command -v jq >/dev/null 2>&1; then
    printf '%s\n' "jq absent — the release hash cannot be read"
    return 2
  elif ! python3 -I -c 'import sys' >/dev/null 2>&1; then
    printf '%s\n' "no runnable python3 — the anchor comparison cannot run"
    return 2
  elif [[ ! -f "${merge_py}" ]]; then
    printf '%s\n' "anchor comparison module missing (${merge_py})"
    return 2
  fi
  # GA-ABSORB[handled@empty-hash branch below]: absent/unparseable manifest reported as not comparable
  release_hash="$(jq -r --arg rel "${rel}" '(.hashes // {})[$rel] // empty' -- "${baseline}" 2>/dev/null)" \
    || release_hash=""
  if [[ -z "${release_hash}" ]]; then
    printf '%s\n' "no release hash for ${rel} in ${baseline}"
    return 2
  fi
  # shellcheck disable=SC2310
  # GA-ABSORB[handled@the empty-array skip row below]: an empty resolver hits EOF, and the empty array is the loud skip
  IFS=$' \t' read -ra sha < <(_resolve_sha256_cmd) || true
  if [[ "${#sha[@]}" -eq 0 ]]; then
    printf '%s\n' "no shasum/sha256sum to hash the base entry"
    return 2
  fi
  if ! err_file="$(mktemp)"; then
    printf '%s\n' "no temp file for the anchor comparison's stderr"
    return 2
  fi
  # A token, not an rc verdict: a traceback also exits 1, which must read as not comparable.
  verdict="$(python3 "${merge_py}" anchor --live "${live}" --base "${base_entry}" 2>"${err_file}")" || merge_rc=$?
  # Last line, not first: the module's own reason is one line, and a traceback names its cause last.
  merge_err="$(awk 'NF { last = $0 } END { print last }' "${err_file}")"
  # shellcheck disable=SC2310  # guard verdict branched on — a refusal leaves a temp file, never an abort
  if ga_guard_path "${err_file}"; then rm -f -- "${err_file:?}"; fi
  if [[ "${merge_rc}" -ne 0 ]]; then
    printf '%s\n' "anchor comparison failed (editable_merge.py anchor exit ${merge_rc} on ${live} / ${base_entry})${merge_err:+ — ${merge_err}}"
    return 2
  fi
  case "${verdict}" in
    at-anchor) ;;
    diverged) return 1 ;;
    *)
      printf '%s\n' "anchor comparison failed (unrecognised verdict '${verdict}')"
      return 2
      ;;
  esac
  # shellcheck disable=SC2310,SC2311
  if ! base_hash="$(_sha_hex "${sha[@]}" -- "${base_entry}")"; then
    printf '%s\n' "hashing the base entry failed (${base_entry})"
    return 2
  fi
  [[ "${base_hash}" == "${release_hash}" ]]
}

# sha256 tool resolver (run_doctor §8 + §11 shared) — emits the sha256 command tokens
# (`shasum -a 256` → `sha256sum`, generate-manifest.sh's order) as a whitespace line for a
# `read -ra`, or NOTHING when neither tool exists. Callers keep their own empty-array loud-skip
# (Precondition Loud-Fail Principle); this centralizes only the resolution order.
_resolve_sha256_cmd() {
  if command -v shasum >/dev/null 2>&1; then
    printf '%s\n' 'shasum -a 256'
  elif command -v sha256sum >/dev/null 2>&1; then
    printf '%s\n' 'sha256sum'
  fi
}

# sha256 hex-digest extract (launchd_deploy_drift, the §9 baseline row) — runs the passed
# sha command and echoes ONLY its first whitespace field (the hex digest, dropping the trailing
# filename). `|| return` propagates a sha failure to the caller, matching the abort semantics of the
# inline form it replaces. Usage: _sha_hex "${sha[@]}" -- "${file}".
_sha_hex() {
  local out
  out="$("$@")" || return
  printf '%s\n' "${out%% *}"
}

# §33 body: one row naming where the harness's python packages come from and their versions
# (stdout = 1 when the pinned environment does not hold the pins or has no interpreter that runs,
# the doctor's python-env warning term, else 0). The verdicts are lib/ga-deps.sh's
# (ga_python_env_state); a doctor run without that library loaded says so and counts nothing.
_doctor_report_python_env() {
  local state venv versions="" entry pin name want got detail="" found=0
  if ! declare -F ga_python_env_state >/dev/null 2>&1; then
    log "  note : python packages unread — the dependency library is not loaded in this run"
    printf '0\n'
    return 0
  fi
  venv="$(ga_python_venv_dir)"
  state="$(ga_python_env_state)"
  case "${state}" in
    venv | venv-stale) versions="$(ga_python_venv_versions)" || versions="" ;;
    user-site) versions="$(ga_python_pkg_versions python3)" || versions="" ;;
    *) ;;
  esac
  # `<name> <installed>` per pin; a version that is not the pin carries the pin beside it.
  for entry in "${GA_PYTHON_IMPORTS[@]}"; do
    pin="${entry##*:}"
    name="${pin%%==*}"
    want="${pin##*==}"
    got="$(sed -n "s/^${name}==//p" <<<"${versions}")"
    if [[ "${got}" == "${want}" ]]; then
      detail="${detail}${detail:+, }${name} ${got}"
    else
      detail="${detail}${detail:+, }${name} ${got:-not installed} (pin ${want})"
    fi
  done
  case "${state}" in
    venv)
      log "  ok   : python packages — pinned environment ${venv}/bin/python3 holds every pin: ${detail}"
      ;;
    venv-stale)
      found=1
      log "  warn : python environment ${venv} differs from the pins — ${detail}; run './glass-atrium bootstrap' from a terminal (or 'glass-atrium update') to re-sync it"
      ;;
    venv-broken)
      found=1
      log "  warn : python environment ${venv} has no interpreter that runs (its base python3 was removed or replaced), so the harness is running 'python3' instead — run './glass-atrium bootstrap' from a terminal to rebuild it"
      ;;
    user-site)
      if [[ "$(ga_python_venv_supported)" == "yes" ]]; then
        log "  note : python packages — no pinned environment; running 'python3' with the versions that machine already has: ${detail}. Run './glass-atrium bootstrap' from a terminal to build ${venv}"
      else
        log "  note : python packages — no pinned environment, and this python3 cannot build one (the venv or ensurepip module is missing); running 'python3' from the user site: ${detail}"
      fi
      ;;
    *)
      log "  note : python packages — no pinned environment, and 'python3' cannot import every package the hooks and daemons use (psycopg, psycopg2, PyYAML); run './glass-atrium bootstrap' from a terminal to install them"
      ;;
  esac
  printf '%d\n' "${found}"
}

# §30 body: logs the surplus-file, manifest-anchor, digest-record and altered/surplus-binding
# findings (stdout = their count, the doctor's harness-integrity warning term) and records the whole
# verdict for the session-start line. The recorded binding term comes from get_hook_binding_drift all,
# the term get_integrity_drift records, so the doctor and the update preflight record one number for
# one state. $1 = the §8 file drift · $2 = 1 when §6 or §8 could not compare (verdict `unread`).
_doctor_report_integrity() {
  local other binding_extra found
  # shellcheck disable=SC2311
  other="$(get_surplus_file_drift)"
  if [[ ! -e "${GA_ROOT}/.git" ]]; then
    # shellcheck disable=SC2311,SC2312
    other=$((other + $(get_manifest_anchor_drift)))
  fi
  # shellcheck disable=SC2311,SC2312
  other=$((other + $(get_digest_drift)))
  # shellcheck disable=SC2311,SC2312
  binding_extra="$(get_hook_binding_drift extra)"
  found=$((other + binding_extra))
  if [[ "${found}" -eq 0 ]]; then
    log "  ok   : harness integrity — no surplus agent/hook file, manifest anchor intact, no altered or surplus Atrium binding"
  else
    log "  ---- ${found} harness integrity finding(s) ----"
    log "         remedy: run 'glass-atrium update' to restore files and bindings; a surplus file or binding is not the release's — remove it, or 'glass-atrium retire-hook-bindings <basename>'"
  fi
  _set_doctor_integrity_verdict "$1" "$2" "${other}"
  printf '%d\n' "${found}"
}

# Record the doctor's verdict: `unread` when $2 = 1, else the §8 drift ($1) + the non-binding findings
# ($3) + every binding kind. The §6 rows already logged each missing binding → the recount is silent.
_set_doctor_integrity_verdict() {
  local binding_all
  if [[ "$2" -eq 1 ]]; then
    set_integrity_verdict unread
    return 0
  fi
  # shellcheck disable=SC2311,SC2312
  binding_all="$(get_hook_binding_drift all 2>/dev/null)"
  set_integrity_verdict "$(($1 + $3 + binding_all))"
}

# consumer-install manifest hash reconciliation (git-independent) — run_doctor §8 helper and the file
# half of get_integrity_drift. generate-manifest.sh --check is git-backed (git ls-files) and hard-exits
# 3 on a non-git root, so a deployed consumer install (no .git) is reconciled here instead.
# $@ = the sha256 command (e.g. `shasum -a 256` / `sha256sum`). A row is DRIFT when its file is
# missing/unreadable or its content differs from the recorded hash; for a merge-claimed row
# (spine_is_merge_claimed_path), when its VENDOR-OWNED part differs (_get_vendor_part_drift). Each
# drift is logged to stderr; the count is the stdout verdict. A NEW untracked file is
# get_surplus_file_drift's. Callers pre-verify jq + MANIFEST presence.
manifest_hash_drift() {
  # shellcheck disable=SC2311,SC2312
  _get_manifest_rows_drift "$(_get_manifest_rows "${MANIFEST}" "")" "$@"
}

# The rows (`path<TAB>hash`) of file list $1 whose path starts with $2.
_get_manifest_rows() {
  jq -r --arg start "$2" \
    '(.hashes // {}) | to_entries[] | select(.key | startswith($start)) | "\(.key)\t\(.value)"' -- "$1" || true
}

# manifest_hash_drift over the rows in $1. $2.. = the sha256 command.
_get_manifest_rows_drift() {
  local rows="$1" present total kept content
  shift
  # shellcheck source-path=SCRIPTDIR
  # shellcheck source=../scripts/lib/apply-spine.sh
  source "${BASH_SOURCE[0]%/*}/../scripts/lib/apply-spine.sh"
  # Captured, never read through <( ): an un-waited child's SIGCHLD can fail the verdict printf with EINTR.
  # shellcheck disable=SC2311
  present="$(_get_present_manifest_rows "${rows}")"
  total="$(grep -c . <<<"${rows}" || true)"
  kept="$(grep -c . <<<"${present}" || true)"
  # _get_content_drift propagates a sha failure via || return; SC2311 masking is moot.
  # shellcheck disable=SC2310,SC2311
  content="$(_get_content_drift "$@" <<<"${present}")" || return
  printf '%d\n' "$((${total:-0} - ${kept:-0} + content))"
}

# Present + readable manifest rows (`path<TAB>hash`) on stdout; each missing or unreadable one logged.
_get_present_manifest_rows() {
  local sha_path sha_hash
  while IFS=$'\t' read -r sha_path sha_hash; do
    [[ -n "${sha_path}" ]] || continue
    if [[ ! -e "${GA_ROOT}/${sha_path}" ]]; then
      log "  warn : manifest DRIFT — listed file missing on disk: ${sha_path}"
    elif [[ ! -r "${GA_ROOT}/${sha_path}" ]]; then
      log "  warn : manifest DRIFT — listed file not readable: ${sha_path}"
    else
      printf '%s\t%s\n' "${sha_path}" "${sha_hash}"
    fi
  done <<<"$1"
}

# Content comparison over the stdin rows (`path<TAB>hash`): one batched hash over every path, each row
# joined to its live digest in argument order. $@ = the sha256 command; stdout = the drift count.
_get_content_drift() {
  local rows digests sha_path sha_hash digest
  local -a paths=()
  rows="$(grep . || true)"
  while IFS=$'\t' read -r sha_path sha_hash; do
    [[ -z "${sha_path}" ]] || paths+=("${sha_path}")
  done <<<"${rows}"
  if [[ "${#paths[@]}" -eq 0 ]]; then
    printf '0\n'
    return 0
  fi
  # shellcheck disable=SC2310,SC2311
  digests="$(_get_batched_hex "$@" -- "${paths[@]}")" || return
  # shellcheck disable=SC2312  # a read hitting EOF ends the loop, which is its job
  while IFS=$'\t' read -r sha_path sha_hash && IFS= read -r digest <&3; do
    printf '%s\x1f%s\x1f%s\n' "${sha_path}" "${sha_hash}" "${digest}"
  done <<<"${rows}" 3<<<"${digests}" | _get_moved_row_drift
}

# Stdin rows `path<US>recorded<US>live`: a moved row is drift, or — when the merge claims it — handed
# to the vendor-part comparison. stdout = the drift count.
_get_moved_row_drift() {
  local sha_path sha_hash digest drift=0 vendor
  local -a claimed=()
  while IFS=$'\x1f' read -r sha_path sha_hash digest; do
    [[ "${digest}" != "${sha_hash}" ]] || continue
    # shellcheck disable=SC2310  # predicate in a condition: disabling set -e there is the point
    if spine_is_merge_claimed_path "${sha_path}"; then
      claimed+=("${sha_path}")
    else
      log "  warn : manifest DRIFT — content hash mismatch: ${sha_path}"
      drift=$((drift + 1))
    fi
  done
  if [[ "${#claimed[@]}" -gt 0 ]]; then
    # shellcheck disable=SC2311
    vendor="$(_get_vendor_part_drift "${claimed[@]}")"
    drift=$((drift + vendor))
  fi
  printf '%d\n' "${drift}"
}

# One sha process over every listed path, run from GA_ROOT → hex digests, one per line in argument
# order. A per-row fork costs ~20 s over a ~1000-row manifest; one batch costs ~0.2 s. rc 1 when the
# tool fails or its line count disagrees with the path count. Usage: _get_batched_hex <sha words> -- <rel>...
_get_batched_hex() {
  local -a sha=()
  local out count
  while [[ "$#" -gt 0 && "$1" != "--" ]]; do
    sha+=("$1")
    shift
  done
  shift
  out="$(cd -- "${GA_ROOT}" && "${sha[@]}" -- "$@")" || return 1
  count="$(grep -c . <<<"${out}" || true)"
  [[ "${count}" -eq "$#" ]] || return 1
  awk '{ print $1 }' <<<"${out}"
}

# Vendor-owned-part comparison for merge-claimed rows whose whole-file hash moved. A whole-file hash
# cannot tell sanctioned local evolution (EDITABLE-region bullets, the frontmatter lines an update keeps
# as the operator's, a roster's live-added members) from tamper, so each row is compared with those parts
# removed against its base@install anchor (the release body the updater stores under spine_baseline_dir):
#   agent body  → the text outside the EDITABLE regions, frontmatter identity keys included
#   roster file → the skeleton outside the member slots + every vendor member's value
# The anchor counts only at the release hash, so a stale or hand-edited anchor reads as unverified,
# never as clean. Logs each finding; stdout = the finding count. Args: the claimed rel paths.
_get_vendor_part_drift() {
  local py_src findings rel lib="${BASH_SOURCE[0]%/*}/../autoagent/lib"
  local -a roster=()
  # shellcheck disable=SC2311,SC2312
  while IFS= read -r rel; do roster+=("${rel}"); done <<<"$(spine_get_roster_paths)"
  # shellcheck disable=SC2311
  py_src="$(_get_vendor_part_py)"
  # stderr dropped, never parsed: a stray warning line would read as a finding row; the program
  # prints its own failure reason on stdout
  # shellcheck disable=SC2310,SC2311,SC2312
  if ! findings="$(python3 -I -W ignore -c "${py_src}" "${MANIFEST}" "$(spine_baseline_dir)" "${lib}" "${GA_ROOT}" \
    "${roster[@]}" <<<"$(printf '%s\n' "$@")" 2>/dev/null)"; then
    findings="${findings##*$'\n'}"
    log "  warn : manifest DRIFT — vendor-part comparison failed (${findings:-python3 gave no reason}); $# merge-claimed row(s) unverified"
    printf '%d\n' "$#"
    return 0
  fi
  _report_vendor_part_findings <<<"${findings}"
}

# Stdin rows `changed|unverified<TAB>rel<TAB>why`: logs each finding; stdout = the finding count.
_report_vendor_part_findings() {
  local kind rel detail count=0
  while IFS=$'\t' read -r kind rel detail; do
    [[ -n "${kind}" ]] || continue
    if [[ "${kind}" == "changed" ]]; then
      log "  warn : manifest DRIFT — vendor-owned part changed: ${rel} (${detail})"
    else
      log "  warn : manifest DRIFT — vendor-owned part unverified: ${rel} (${detail}; 'glass-atrium update' re-seeds the anchor)"
    fi
    count=$((count + 1))
  done
  printf '%d\n' "${count}"
}

# The comparison program _get_vendor_part_drift runs: argv = manifest, update-state dir, merge lib
# dir, GA_ROOT, roster paths; stdin = claimed rel paths; stdout = `changed|unverified<TAB>rel<TAB>why`
# rows (a clean row prints nothing); a failure prints its reason as the last stdout line, rc 1. Region
# pairing, the sanctioned frontmatter keys and the roster slot shapes come from the merge modules
# themselves, so this comparison moves with the merge.
_get_vendor_part_py() {
  cat <<'PY'
import hashlib
import json
import sys
from pathlib import Path

manifest_path, state_dir, lib_dir, root = sys.argv[1:5]
roster_paths = set(sys.argv[5:])
sys.path.insert(0, lib_dir)
IDENTITY_KEYS = ("name", "tools", "scope")
try:
    import editable_merge as em
    import roster_merge as rm

    hashes = json.loads(Path(manifest_path).read_text(encoding="utf-8")).get("hashes") or {}
except Exception as exc:  # stderr is dropped by the caller → the reason goes to stdout
    print(f"cannot start: {type(exc).__name__}: {exc}")
    sys.exit(1)


def get_anchor(rel):
    if rel in roster_paths:
        entry = Path(state_dir) / "base-roster" / rel
    else:
        entry = Path(state_dir) / "base-agents" / Path(rel).name
    if not entry.is_file():
        return None, f"no base@install entry at {entry}"
    data = entry.read_bytes()
    if hashlib.sha256(data).hexdigest() != hashes.get(rel):
        return None, f"base@install entry {entry} is not the release body"
    return data.decode("utf-8"), ""


def get_vendor_text(text):
    lines, regions = em._region_contents(text)
    drop = {i for begin, end, _ in regions for i in range(begin, end - 1)}
    return "".join(line for i, line in enumerate(lines) if i not in drop)


def get_identity_line(text, key):
    lines = em._split_lines(text)
    span = em._frontmatter_span(lines)
    return None if span is None else em._find_frontmatter_line(lines, span, f"{key}:")


def get_agent_change(live, base):
    if em.is_at_base_anchor(get_vendor_text(live), get_vendor_text(base)):
        return ""
    keys = [k for k in IDENTITY_KEYS if get_identity_line(live, k) != get_identity_line(base, k)]
    if keys:
        return "frontmatter identity key(s) changed: " + ", ".join(keys)
    return "vendor text outside the EDITABLE regions changed"


def get_roster_change(rel, live, base):
    shape = rm.get_shape(rel)
    live_slots = rm.get_slot_members(live, shape)
    base_slots = rm.get_slot_members(base, shape)
    empty = {slot: {} for slot in (*live_slots, *base_slots)}
    if rm.set_slot_members(live, empty, shape) != rm.set_slot_members(base, empty, shape):
        return "vendor text outside the roster member slots changed"
    altered = [
        f"{slot}:{name}"
        for slot, members in base_slots.items()
        for name, value in members.items()
        if live_slots.get(slot, {}).get(name, None) != value
    ]
    if altered:
        return "vendor roster member(s) removed or altered: " + ", ".join(altered[:5])
    return ""


def get_row_change(rel):
    base, reason = get_anchor(rel)
    if base is None:
        return "unverified", reason
    try:
        live = (Path(root) / rel).read_text(encoding="utf-8")
        if rel in roster_paths:
            return "changed", get_roster_change(rel, live, base)
        return "changed", get_agent_change(live, base)
    except (OSError, UnicodeDecodeError, ValueError, rm.RosterMergeError) as exc:
        return "changed", f"no longer parses in its release shape: {exc}"


try:
    for rel in filter(None, sys.stdin.read().splitlines()):
        kind, detail = get_row_change(rel)
        if detail:
            print(f"{kind}\t{rel}\t{detail}")
except Exception as exc:  # stderr is dropped by the caller → the reason goes to stdout
    print(f"cannot finish: {type(exc).__name__}: {exc}")
    sys.exit(1)
PY
}

# Agent bodies (agents/*.md) and top-level hooks (hooks/*.sh, hooks/*.py) on disk that the manifest does not list —
# the NEW-file half manifest_hash_drift cannot see. Logs each; stdout = the count.
get_surplus_file_drift() {
  local listed path rel count=0
  listed=$'\n'"$(jq -r '(.files // [])[]' -- "${MANIFEST}" 2>/dev/null)"$'\n' || listed=$'\n'
  for path in "${GA_ROOT}"/agents/*.md "${GA_ROOT}"/hooks/*.sh "${GA_ROOT}"/hooks/*.py; do
    [[ -f "${path}" ]] || continue
    rel="${path#"${GA_ROOT}/"}"
    [[ "${listed}" == *$'\n'"${rel}"$'\n'* ]] && continue
    log "  warn : manifest DRIFT — surplus file: ${rel} (on disk, not in the manifest)"
    count=$((count + 1))
  done
  printf '%d\n' "${count}"
}

# The live manifest.json hash table vs the applied-release record the updater keeps
# (spine_baseline_path): a writer who rewrote a hash row together with its file clears
# manifest_hash_drift, not this. No record yet (before the first update) → a note. stdout = 0/1.
get_manifest_anchor_drift() {
  local baseline
  # shellcheck source-path=SCRIPTDIR
  # shellcheck source=../scripts/lib/apply-spine.sh
  source "${BASH_SOURCE[0]%/*}/../scripts/lib/apply-spine.sh"
  # shellcheck disable=SC2311
  baseline="$(spine_baseline_path)"
  # The default record belongs to the live install, so a sandbox target compares only an explicit state dir.
  # shellcheck disable=SC2310,SC2311,SC2312
  if [[ "$(is_sandbox_target)" == "yes" && -z "${ATRIUM_UPDATE_STATE_DIR:-}" ]]; then
    log "  note : manifest anchor check skipped — sandbox target with no ATRIUM_UPDATE_STATE_DIR (the default record is the live install's)"
    printf '0\n'
    return 0
  fi
  if [[ ! -f "${baseline}" ]]; then
    log "  note : no applied-release record yet (${baseline}) — the manifest anchor check starts after the first update"
    printf '0\n'
    return 0
  fi
  if jq -e -n --slurpfile live "${MANIFEST}" --slurpfile applied "${baseline}" \
    '($live[0].hashes // {}) == ($applied[0].hashes // {})' >/dev/null 2>&1; then
    printf '0\n'
    return 0
  fi
  log "  warn : manifest DRIFT — manifest.json hash table differs from the applied-release record (${baseline})"
  printf '1\n'
}

# Digest records: what the install is compared with beside manifest.json, one sha256 line per kind, in the folder both
# guards close to agents. The step that made a state records it, a reader never does:
#   release-files      manifest.json itself · an install, an update
#   monitor-build      every file the monitor's build puts out · the last step of a build
#   monitor-packages   the monitor's installed packages · a clean install from the lock file, never a build
# Only the account's own install has them. Any other root (a source tree, a test root) records none and is not compared.
# The file list is always the install's own, never MANIFEST, which GA_MANIFEST can point at another file.

# The account's home folder as the account database names it, never from HOME, which a project's settings can move; empty
# when the database names none.
_get_account_home() {
  local home
  # shellcheck source-path=SCRIPTDIR
  # shellcheck source=../hooks/lib/project-settings-guard.sh
  source "${BASH_SOURCE[0]%/*}/../hooks/lib/project-settings-guard.sh" || return 0
  # shellcheck disable=SC2311
  home="$(project_guard_get_account_home)"
  # bash answers / for an account the database does not hold
  [[ "${home}" != /?* ]] || printf '%s\n' "${home}"
}

# The records' folder on stdout; empty when the account has no home folder on record, `none` when this root is not the
# account's install. In-band, because bash 3.2 runs an inherited ERR trap for a non-zero substitution.
_get_digest_dir() {
  local home
  # shellcheck disable=SC2311
  home="$(_get_account_home)"
  if [[ -z "${home}" ]]; then
    return 0
  elif [[ "${GA_ROOT}" -ef "${home}/.glass-atrium" ]]; then
    printf '%s\n' "${home}/.glass-atrium/data/integrity"
  else
    printf 'none\n'
  fi
}

# Record kind $1 as the install stands now, replacing an equal record too: its age says since when the state holds.
# Never fails its caller, because a record that was not written reads as a difference.
set_digest_record() {
  local dir digest
  # shellcheck disable=SC2311
  dir="$(_get_digest_dir)"
  [[ "${dir}" != none ]] || return 0
  # shellcheck disable=SC2310,SC2311,SC2312
  if [[ -n "${dir}" && "$(_is_made_from_release "$1" "${dir}")" != yes ]]; then
    log "  warn : digest of $(_get_digest_label "$1") not recorded — the shipped monitor files it was made from are not known to be the release's: run 'glass-atrium update'"
    return 0
  fi
  # shellcheck disable=SC2311
  digest="$(_get_current_digest "$1")"
  # shellcheck disable=SC2310
  if [[ -n "${dir}" && -n "${digest}" ]] && _put_integrity_file "${dir}/$1.sha256" "${digest}"; then return 0; fi
  # shellcheck disable=SC2311,SC2312
  log "  warn : digest of $(_get_digest_label "$1") not recorded — 'glass-atrium doctor' reports it as a difference"
}

# How many kinds differ from their record. A record that is missing, unreadable or no digest differs, and so does a
# state that cannot be read; no home folder on record is one difference. Logs each; stdout = the count.
get_digest_drift() {
  local dir kind recorded count=0
  # shellcheck disable=SC2311
  dir="$(_get_digest_dir)"
  if [[ "${dir}" == none ]]; then
    log "  note : digests not compared — ${GA_ROOT} is not the install in this account's home folder"
  elif [[ -z "${dir}" ]]; then
    log "  warn : digest DRIFT — the account database names no home folder, so no recorded digest can be read"
    count=1
  else
    for kind in release-files monitor-build monitor-packages; do
      # shellcheck disable=SC2311
      recorded="$(_get_recorded_digest "${dir}/${kind}.sha256")"
      # shellcheck disable=SC2311,SC2312,SC2310
      [[ -z "${recorded}" || "${recorded}" != "$(_get_current_digest "${kind}")" ]] || continue
      _log_digest_drift "${kind}" "${recorded}"
      count=$((count + 1))
    done
  fi
  printf '%d\n' "${count}"
}

# $1 = kind · $2 = its record, empty when there is none to compare with.
_log_digest_drift() {
  local label remedy
  # shellcheck disable=SC2311
  label="$(_get_digest_label "$1")"
  case "$1" in
    monitor-build) remedy="run 'npm run build' in ${GA_ROOT}/monitor, then restart the monitor" ;;
    monitor-packages) remedy="run 'glass-atrium db-setup' for a clean install, then restart the monitor" ;;
    *) remedy="run 'glass-atrium update'" ;;
  esac
  if [[ -z "$2" ]]; then
    log "  warn : digest DRIFT — no readable record of ${label}: ${remedy}"
  else
    log "  warn : digest DRIFT — ${label} differs from its record: ${remedy}"
  fi
}

_get_digest_label() {
  case "$1" in
    monitor-build) printf '%s\n' "the monitor's build output (dist, public/dist)" ;;
    monitor-packages) printf '%s\n' "the monitor's installed packages (node_modules)" ;;
    *) printf '%s\n' "the release's file list (manifest.json)" ;;
  esac
}

# The digest in record $1; empty when the file is missing, unreadable or holds anything else.
_get_recorded_digest() {
  local recorded=""
  [[ ! -f "$1" ]] || IFS= read -r recorded 2>/dev/null <"$1" || recorded=""
  [[ ! "${recorded}" =~ ^[0-9a-f]{64}$ ]] || printf '%s\n' "${recorded}"
}

# The digest of kind $1 as the install stands now; empty when it cannot be taken.
_get_current_digest() {
  local -a sha=()
  case "$1" in
    release-files)
      # shellcheck disable=SC2310,SC2311,SC2312
      IFS=$' \t' read -ra sha <<<"$(_resolve_sha256_cmd)" || true
      # shellcheck disable=SC2310
      [[ "${#sha[@]}" -eq 0 ]] || _sha_hex "${sha[@]}" -- "${GA_ROOT}/manifest.json" 2>/dev/null || true
      ;;
    monitor-build) _get_tree_digest "${GA_ROOT}/monitor" "" dist public/dist ;;
    # .cache is no package: the prisma commands of an update write there, and the running monitor loads nothing from it
    monitor-packages) _get_tree_digest "${GA_ROOT}/monitor" node_modules/.cache node_modules ;;
    *) ;;
  esac
}

# One digest over every file and link below the folders $3.. of $1, the folder $2 left out: path and content of a file,
# path and target of a link, in path order. Empty when a folder is missing or anything in it cannot be read or is neither.
_get_tree_digest() {
  local py_src
  # shellcheck disable=SC2311
  py_src="$(_get_tree_digest_py)"
  python3 -I -c "${py_src}" "$@" 2>/dev/null || true
}

_get_tree_digest_py() {
  cat <<'PY'
import hashlib
import os
import stat
import sys

root = os.fsencode(sys.argv[1])
left_out = os.path.join(root, os.fsencode(sys.argv[2]))


def fail(error):
    raise error


def get_paths(top):
    for folder, subs, files in os.walk(top, onerror=fail):
        subs[:] = [name for name in subs if os.path.join(folder, name) != left_out]
        yield from (os.path.join(folder, name) for name in files)
        yield from (path for path in (os.path.join(folder, name) for name in subs) if os.path.islink(path))


def get_content(path):
    mode = os.lstat(path).st_mode
    if stat.S_ISLNK(mode):
        return b"link", os.readlink(path)
    if not stat.S_ISREG(mode):
        raise ValueError("neither a file nor a link")
    digest = hashlib.sha256()
    with open(path, "rb") as file:
        for part in iter(lambda: file.read(1 << 20), b""):
            digest.update(part)
    return b"file", digest.digest()


total = hashlib.sha256()
for path in sorted(path for top in sys.argv[3:] for path in get_paths(os.path.join(root, os.fsencode(top)))):
    # each part behind its length, so no name can pass for the end of another part
    for part in (os.path.relpath(path, root), *get_content(path)):
        total.update(b"%d:" % len(part) + part)
print(total.hexdigest())
PY
}

# "yes" when what kind $1 was made from is the release's, else "no": the output of changed sources, or of another lock
# file, would otherwise pass for the release's own. $2 = the records' folder. The packages are not asked for the
# recorded file list, because a first install makes them before it records that list.
_is_made_from_release() {
  # shellcheck disable=SC2311
  case "$1" in
    monitor-build) _is_monitor_as_released "$2" ;;
    monitor-packages) _is_as_listed monitor/package ;;
    *) printf 'yes\n' ;;
  esac
}

# "yes" when manifest.json is the recorded file list ($1 = the records' folder) and every monitor file it lists has the
# listed content, else "no".
_is_monitor_as_released() {
  local recorded
  # shellcheck disable=SC2311
  recorded="$(_get_recorded_digest "$1/release-files.sha256")"
  # shellcheck disable=SC2310,SC2311,SC2312
  if [[ -n "${recorded}" && "${recorded}" == "$(_get_current_digest release-files)" ]]; then
    _is_as_listed monitor/
  else
    printf 'no\n'
  fi
}

# "yes" when manifest.json lists files whose path starts with $1 and each has the listed content, else "no".
_is_as_listed() {
  local rows drift=1
  local -a sha=()
  # shellcheck disable=SC2310,SC2311,SC2312
  IFS=$' \t' read -ra sha <<<"$(_resolve_sha256_cmd)" || true
  # shellcheck disable=SC2311
  rows="$(_get_manifest_rows "${GA_ROOT}/manifest.json" "$1")"
  # shellcheck disable=SC2310,SC2311
  [[ -z "${rows}" || "${#sha[@]}" -eq 0 ]] || drift="$(_get_manifest_rows_drift "${rows}" "${sha[@]}" || printf '1\n')"
  if [[ "${drift}" == 0 ]]; then printf 'yes\n'; else printf 'no\n'; fi
}

# Atrium hook bindings in SETTINGS_JSON vs EXPECTED_HOOK_BINDINGS + EXPECTED_HOOK_BINDING_OPTIONS. options = a
# declared option key whose live value differs (both modes: run_doctor §6 never reads options). altered = an expected hook bound
# under a matcher the table does not list for it; surplus = an Atrium hook the table does not bind
# under that event; missing = an expected binding absent (mode `all` only — run_doctor §6 counts
# those itself). Foreign user hooks are never read (get_live_hook_bindings).
# Profile branches are not compared: their wiring is the user's own. Logs each; stdout = the count.
get_hook_binding_drift() {
  local mode="${1:-all}" expected live count
  if ! command -v jq >/dev/null 2>&1 || [[ ! -f "${SETTINGS_JSON}" ]]; then
    # mode `extra` runs beside run_doctor §6, which already reports an unreadable settings.json
    [[ "${mode}" == "all" ]] || {
      printf '0\n'
      return 0
    }
    log "  warn : binding DRIFT — hook bindings unread (${SETTINGS_JSON} absent or jq missing)"
    printf '1\n'
    return 0
  fi
  # shellcheck disable=SC2311,SC2312
  expected="$(_get_expected_binding_keys)"
  live="$(get_live_hook_bindings)"
  # shellcheck disable=SC2311
  count="$(_get_extra_binding_count "${expected}" "${live}")"
  # shellcheck disable=SC2311
  count=$((count + $(_get_binding_option_drift_count)))
  if [[ "${mode}" == "all" ]]; then
    # shellcheck disable=SC2311
    count=$((count + $(_get_missing_binding_count "${expected}" "${live}")))
  fi
  printf '%d\n' "${count}"
}

# EXPECTED_HOOK_BINDINGS as `event<US>hook<US>matcher` keys, the get_live_hook_bindings key form.
# A dispatched event (is_event_dispatched: its HOOK_DISPATCHERS command is bound) is expected to hold
# that one command with no matcher in place of its rows, the shape sync_hook_dispatchers writes.
_get_expected_binding_keys() {
  local binding event hook matcher row dispatcher
  for row in ${HOOK_DISPATCHERS[@]+"${HOOK_DISPATCHERS[@]}"}; do
    IFS=$'\t' read -r event dispatcher <<<"${row}"
    # shellcheck disable=SC2310,SC2311,SC2312  # stdout verdict, always exits 0
    [[ "$(is_event_dispatched "${event}")" != "yes" ]] || printf '%s\x1f%s\x1f\n' "${event}" "${dispatcher}"
  done
  for binding in "${EXPECTED_HOOK_BINDINGS[@]}"; do
    IFS=$'\t' read -r event hook matcher <<<"${binding}"
    # shellcheck disable=SC2310,SC2311,SC2312
    [[ "$(is_event_dispatched "${event}")" != "yes" ]] || continue
    printf '%s\x1f%s\x1f%s\n' "${event}" "${hook}" "${matcher}"
  done
}

# Live keys ($2) the expected keys ($1) do not list: altered when the table binds that hook under that
# event with another matcher, doubled when the event's bound dispatcher already runs that hook, else
# surplus. Logs each; stdout = the count.
_get_extra_binding_count() {
  local key event hook matcher dispatcher count=0
  while IFS= read -r key; do
    [[ -n "${key}" ]] || continue
    grep -Fxq -- "${key}" <<<"$1" && continue
    IFS=$'\x1f' read -r event hook matcher <<<"${key}"
    dispatcher="$(get_hook_dispatcher "${event}")"
    # shellcheck disable=SC2310,SC2311,SC2312  # stdout verdicts, always exit 0
    if [[ -n "${dispatcher}" && "$(is_event_dispatched "${event}")" == "yes" && "$(_is_expected_event_hook "${event}" "${hook}")" == "yes" ]]; then
      log "  warn : binding DRIFT — binding doubled: ${event} ${hook} (matcher '${matcher}') is bound beside ${dispatcher}, which already runs it — the hook runs twice per call; 'glass-atrium wire-hooks' drops the extra binding"
    elif [[ $'\n'"$1" == *$'\n'"${event}"$'\x1f'"${hook}"$'\x1f'* ]]; then
      log "  warn : binding DRIFT — binding altered: ${event} ${hook} bound under matcher '${matcher}', which EXPECTED_HOOK_BINDINGS does not list for it"
    else
      log "  warn : binding DRIFT — binding surplus: ${event} ${hook} (matcher '${matcher}') is not in EXPECTED_HOOK_BINDINGS"
    fi
    count=$((count + 1))
  done <<<"$2"
  printf '%d\n' "${count}"
}

# "yes" when EXPECTED_HOOK_BINDINGS binds basename $2 under event $1 with any matcher, else "no".
_is_expected_event_hook() {
  local binding event hook
  for binding in "${EXPECTED_HOOK_BINDINGS[@]}"; do
    IFS=$'\t' read -r event hook _ <<<"${binding}"
    if [[ "${event}" == "$1" && "${hook}" == "$2" ]]; then
      printf 'yes\n'
      return 0
    fi
  done
  printf 'no\n'
}

# Declared option keys (EXPECTED_HOOK_BINDING_OPTIONS) whose live value differs on an Atrium command; a key no row
# declares is the user's own and never read. Logs each; stdout = the count.
_get_binding_option_drift_count() {
  local rows event hook options drift matcher key live declared effect count=0
  rows="$(get_expected_binding_option_rows)"
  while IFS=$'\t' read -r event hook options; do
    [[ -n "${event}" ]] || continue
    drift="$(get_binding_option_drift "${SETTINGS_JSON}" "${event}" "${hook}" "${options}")"
    while IFS=$'\x1f' read -r matcher key live; do
      [[ -n "${key}" ]] || continue
      declared="$(jq -c --arg k "${key}" '.[$k]' <<<"${options}")"
      effect=""
      [[ "${key}" != "asyncRewake" ]] || effect=" — without it the hook runs synchronously and holds the session for its lifetime"
      # shellcheck disable=SC2016  # the quotes are literal text in the log line
      log "  warn : binding DRIFT — binding options: ${event} ${hook}${matcher:+ (matcher '${matcher}')} has ${key}=${live}, declared ${declared}${effect}"
      count=$((count + 1))
    done <<<"${drift}"
  done <<<"${rows}"
  printf '%d\n' "${count}"
}

# Expected binding keys ($1) absent from the live keys ($2) — a hook moved to another matcher counts
# here and as altered, as run_doctor §6 + §30 count it. Logs each; stdout = the count.
_get_missing_binding_count() {
  local key event hook matcher count=0
  while IFS= read -r key; do
    [[ -n "${key}" ]] || continue
    grep -Fxq -- "${key}" <<<"$2" && continue
    IFS=$'\x1f' read -r event hook matcher <<<"${key}"
    # shellcheck disable=SC2016  # the quotes are literal text in the log line
    log "  warn : binding DRIFT — binding missing: ${event} ${hook}${matcher:+ (matcher '${matcher}')}"
    count=$((count + 1))
  done <<<"$1"
  printf '%d\n' "${count}"
}

# Whole harness integrity verdict — the update preflight's report: install files, surplus files, the
# manifest anchor, the digest records and every binding kind. Detection only: logs findings, records the verdict for the
# session-start line, stdout = the finding count, rc 0. A comparison that cannot run counts as one.
get_integrity_drift() {
  local part total
  local -a sha=()
  # shellcheck disable=SC2310,SC2311,SC2312
  IFS=$' \t' read -ra sha <<<"$(_resolve_sha256_cmd)" || true
  if ! command -v jq >/dev/null 2>&1 || [[ ! -f "${MANIFEST}" || "${#sha[@]}" -eq 0 ]]; then
    log "  warn : integrity check could not run — jq, ${MANIFEST} or a sha256 tool is missing"
    set_integrity_verdict unread
    printf '1\n'
    return 0
  fi
  # shellcheck disable=SC2310,SC2311
  part="$(manifest_hash_drift "${sha[@]}")" || {
    log "  warn : manifest DRIFT — the file comparison failed (sha256 tool error)"
    part=1
  }
  # shellcheck disable=SC2311,SC2312
  total=$((part + $(get_surplus_file_drift) + $(get_manifest_anchor_drift) + $(get_digest_drift) + $(get_hook_binding_drift all)))
  set_integrity_verdict "${total}"
  printf '%d\n' "${total}"
}

# Record the latest integrity verdict for hooks/inject-session-context.sh: one line
# `epoch<TAB>count<TAB>GA_ROOT<TAB>SETTINGS_JSON` at INTEGRITY_VERDICT. A sandbox target or a non-default
# install root (a source tree, a test root) writing to the default data root skips, so only the live
# install ever records the live verdict. A write miss is a note.
set_integrity_verdict() {
  local now
  # shellcheck disable=SC2310,SC2312
  if [[ "${GA_DATA_ROOT}" == "${HOME}/.glass-atrium" ]] \
    && [[ "${GA_ROOT}" != "${HOME}/.glass-atrium" || "$(is_sandbox_target)" == "yes" ]]; then
    return 0
  fi
  now="$(date +%s)"
  # shellcheck disable=SC2310
  _put_integrity_file "${INTEGRITY_VERDICT}" "${now}"$'\t'"$1"$'\t'"${GA_ROOT}"$'\t'"${SETTINGS_JSON}" \
    || log "  note : integrity verdict not recorded (${INTEGRITY_VERDICT} unwritable) — the session-start line will read it as not yet checked"
}

# File $1 = the line $2, replaced atomically: the temp file sits beside it, so the rename never crosses a filesystem.
# Owner-only by design (600): the verdict names the install root and the settings path. rc 1 when it cannot be written.
_put_integrity_file() {
  local tmp="" dir="${1%/*}"
  if mkdir -p -- "${dir}" 2>/dev/null && tmp="$(mktemp "${dir}/.${1##*/}.XXXXXX" 2>/dev/null)" \
    && printf '%s\n' "$2" >"${tmp}" && chmod 600 "${tmp}" && mv -f -- "${tmp}" "$1"; then
    return 0
  fi
  # shellcheck disable=SC2310
  if ga_guard_path "${tmp}"; then rm -f -- "${tmp:?}"; fi
  return 1
}

# launchd deploy-drift comparison — run_doctor §11 helper. For each com.glass-atrium.* job whose plist
# is DEPLOYED under ${LAUNCH_AGENTS}, sha256-compare the deployed file against its freshly re-rendered
# twin in $1 (the temp render dir). A deployed plist whose content diverges from the current renderer
# output is STALE — rendered-but-never-redeployed drift (the PATH-incident recurrence surface). Each
# drift is logged to stderr (log → fd2) and the total is the stdout verdict (mirrors manifest_hash_drift).
# $1 = temp render dir · $2.. = the sha256 command (e.g. `shasum -a 256`). A job with NO deployed plist is
# skipped (partial-load is not this check's drift); a missing twin is a renderer anomaly, logged not
# counted. Callers pre-verify the reference render ran + the sha tool resolves.
launchd_deploy_drift() {
  local tmp_dir="$1"
  shift
  local ld_job label deployed twin dep_hash twin_hash drift=0
  for ld_job in "${LAUNCHD_JOBS[@]}"; do
    label="${LAUNCHD_LABEL_PREFIX}.${ld_job}"
    deployed="${LAUNCH_AGENTS}/${label}.plist"
    twin="${tmp_dir}/${label}.plist"
    # only DEPLOYED jobs are in scope — a not-loaded job is not this check's drift.
    [[ -f "${deployed}" ]] || continue
    if [[ ! -f "${twin}" ]]; then
      log "  warn : launchd deploy-drift — no rendered reference for ${label} (renderer anomaly)"
      continue
    fi
    # _sha_hex propagates a sha failure via || return (the assignment rc still trips set -e); SC2311 masking is moot.
    # shellcheck disable=SC2311
    dep_hash="$(_sha_hex "$@" -- "${deployed}")"
    # shellcheck disable=SC2311
    twin_hash="$(_sha_hex "$@" -- "${twin}")"
    if [[ "${dep_hash}" != "${twin_hash}" ]]; then
      log "  warn : stale-deployed launchd plist drift: ${label} — run 'glass-atrium reload-launchd' to redeploy"
      drift=$((drift + 1))
    fi
  done
  printf '%d\n' "${drift}"
}

# deployed retired-label scan — run_doctor §11 helper. Each LAUNCHD_RETIRED_JOBS label whose plist is still
# deployed under ${LAUNCH_AGENTS} is residue the retirement has not reached: logged as a warn (stderr) with the
# reload-launchd remedy, and the total is the stdout verdict. Read-only — no launchctl, no file change.
launchd_retired_deployed() {
  local ld_job label retired=0
  for ld_job in "${LAUNCHD_RETIRED_JOBS[@]}"; do
    label="${LAUNCHD_LABEL_PREFIX}.${ld_job}"
    [[ -f "${LAUNCH_AGENTS}/${label}.plist" ]] || continue
    log "  warn : retired launchd job still deployed: ${label} — run 'glass-atrium reload-launchd' to retire it"
    retired=$((retired + 1))
  done
  printf '%d\n' "${retired}"
}

# [paths].node_bin probe — run_doctor §11 helper. Every rendered job runs node_bin, so a value naming no executable
# file (a Homebrew upgrade deletes a versioned Cellar folder) stops them all: logged as a warn naming the path and the
# remedy, and the count is the stdout verdict. An absent key is the renderer's own loud failure, not this row.
launchd_node_bin_probe() {
  local node_bin
  node_bin="$(ATRIUM_CONFIG_TOML="${CONFIG_TOML}" atrium_toml_get '[paths]' 'node_bin')"
  if [[ -z "${node_bin}" || (-f "${node_bin}" && -x "${node_bin}") ]]; then
    printf '0\n'
    return 0
  fi
  log "  warn : [paths].node_bin ${node_bin} does not exist — the launchd jobs cannot start; run 'glass-atrium repair-config-binaries' (resolves node from PATH), then 'glass-atrium reload-launchd'"
  printf '1\n'
}

# launchd loaded-state probe — run_doctor §11 helper. Asks launchd about each DEPLOYED com.glass-atrium
# plist, since a plist booted out after deploy still sha-matches its render. Each not-loaded job is logged
# to stderr; the count is the stdout verdict. A sandbox target or a missing launchctl skips with a note.
launchd_unloaded_probe() {
  local ld_job label unloaded=0
  # is_sandbox_target returns 0 by contract (stdout verdict) → masking is intentional
  # shellcheck disable=SC2310,SC2311,SC2312
  if [[ "$(is_sandbox_target)" == "yes" ]]; then
    log "  note : launchd loaded-state probe skipped — sandbox target (launchd domain is per-UID, not per-HOME)"
  elif ! command -v launchctl >/dev/null 2>&1; then
    log "  note : launchd loaded-state probe skipped — launchctl not found"
  else
    for ld_job in "${LAUNCHD_JOBS[@]}"; do
      label="${LAUNCHD_LABEL_PREFIX}.${ld_job}"
      [[ -f "${LAUNCH_AGENTS}/${label}.plist" ]] || continue
      if ! launchctl print "gui/${UID}/${label}" >/dev/null 2>&1; then
        log "  warn : ${label} deployed but not loaded — run 'glass-atrium reload-launchd'"
        unloaded=$((unloaded + 1))
      fi
    done
  fi
  printf '%d\n' "${unloaded}"
}

# domain-data separation leftover scan (run_doctor §12 helper — D6). For each Tier-A ENUMERATED
# subpath still present under the legacy claude root ($1), log a stale-leftover warn (stderr, log →
# fd2) and count it; the total is the stdout verdict (mirrors manifest_hash_drift). ENUMERATION-
# scoped, NOT a blanket ~/.claude sweep: the deferred Tier-B monitor logs (logs/monitor.*) and the
# nested Tier-C spine baseline (data/update) are intentionally NOT in the list, so an on-purpose
# deferred path can never false-trip this warn. The enumeration is the shared leaf
# lib/ga-tier-a-subpaths.sh (GA_TIER_A_SUBPATHS), sourced here + by the migration script.
data_sep_leftover_scan() {
  local claude_root="$1"
  local rel stale=0
  # Tier-A enumeration from the shared leaf (SoT) — sourced lazily + idempotently,
  # source-path agnostic via BASH_SOURCE so a standalone-sourced doctor lib (bats
  # fixture) resolves the sibling. Replaces the inline copy formerly synced-by-comment.
  # shellcheck source-path=SCRIPTDIR
  # shellcheck source=ga-tier-a-subpaths.sh
  source "${BASH_SOURCE[0]%/*}/ga-tier-a-subpaths.sh"
  for rel in "${GA_TIER_A_SUBPATHS[@]}"; do
    if [[ -e "${claude_root}/${rel}" || -L "${claude_root}/${rel}" ]]; then
      log "  warn : stale Tier-A store under legacy root: ${claude_root}/${rel} — run scripts/migrate-claude-to-ga-data.sh"
      stale=$((stale + 1))
    fi
  done
  printf '%d\n' "${stale}"
}

# newest tracked-file mtime (snapshot_staleness_scan helper) — echoes the max mtime epoch across the
# tracked set of the repo at $1, rc 1 when un-computable (python3 absent / git read failed). python3
# os.stat is the portable mtime idiom the apply-lock lib already uses, NEVER the
# BSD/GNU-divergent `stat -f` / `stat -c`. The program body is captured FIRST and passed via -c so the
# NUL-delimited path list can travel on STDIN (a heredoc body would occupy stdin instead, SC2259), and
# the repo root travels through argv — an exotic path is never interpolated into the program text.
_snapshot_newest_mtime() {
  local repo="$1" py
  command -v python3 >/dev/null 2>&1 || return 1
  py="$(
    cat <<'PY'
import os, sys
root = os.fsencode(sys.argv[1])
newest = 0
for rel in sys.stdin.buffer.read().split(b"\0"):
    if not rel:
        continue
    try:
        mtime = int(os.stat(os.path.join(root, rel)).st_mtime)
    except OSError:
        continue
    if mtime > newest:
        newest = mtime
print(newest)
PY
  )"
  # The entry point's pipefail propagates a failed `git ls-files` into the `|| return 1`, so the
  # rc is NOT actually lost — the mask is visible only to a standalone lint of this sourced lib
  # (which cannot see the caller's strict mode, same reason as the file-header SC2154 disable).
  # shellcheck disable=SC2312
  # GA-ABSORB[handled@the recency-lag-unavailable note]: the rc 1 is the caller's empty capture
  git -C "${repo}" ls-files -z 2>/dev/null | python3 -I -c "${py}" "${repo}" 2>/dev/null || return 1
}

# live recovery-repo snapshot staleness scan (run_doctor §13 helper). $1 = the install root holding the
# per-directory recovery repositories. Per WHITELISTED repo, read-only (never stages/commits/writes):
#   * absent dir OR absent .git -> not-applicable info line (git-less consumer install — fail-open).
#   * .git presence ROUTES the git reads (mirrors §8/§9b): a `git -C` on a bare directory inside a
#     source checkout would be answered by the PARENT repo, reporting a tree that is not this one's.
#   * dirty tree (tracked changes vs HEAD, or untracked files) -> STALE warn + the counted verdict,
#     with the HEAD-vs-newest-tracked-mtime lag as a detail line (recency is derived, not independent).
#   * clean tree -> current; no mtime comparison (it could only report false staleness there).
#   * control-character path -> a PATH ANOMALY on its own SECOND counter, never the staleness one:
#     `ls-files --others --directory` sees a FILE-LESS pathological tree that `git status` structurally
#     cannot, such a path corrupts both porcelain parsing and any blanket snapshot stage downstream,
#     and a snapshot run — the staleness remediation — no-ops on a tree that holds no committable file.
#     The scan carries ZERO HEAD dependency and therefore sits ABOVE the commitless gate, whose
#     `continue` would otherwise hide the anomaly on exactly the repo least able to absorb it.
# Each finding is logged to stderr (log -> fd2); the stdout verdict is ONE line carrying BOTH totals in
# the field order `<stale> <path_anomaly>` (one line so a merged-capture reader still reads the last
# one; one function so the seven-repo loop, its .git/absent/git-missing preconditions and its n/a lines
# are not duplicated per counter). A repo is counted at most ONCE PER COUNTER however many findings it
# carries, and the two counters are independent — a dirty repo carrying an anomaly lands in both.
snapshot_staleness_scan() {
  local root="$1"
  local rel repo entry shown changed untracked flagged head_epoch newest lag
  local stale=0 path_anomaly=0 git_warned=0 git_list=""
  # One listing file for every git read: a NUL stream cannot live in a variable, and a file read
  # is waited, so its rc is branchable where a process substitution's is lost.
  if ! git_list="$(mktemp)"; then
    log "  warn : recovery-repo staleness scan skipped — no temp file for the git reads"
    printf '0 0\n'
    return 0
  fi
  # The recovery-repo whitelist — the shared leaf (SoT) the write side
  # (scripts/snapshot-live-repos.sh) reads too, so neither side can go blind to a repo the
  # other reconciles. Sourced lazily + idempotently, source-path agnostic via BASH_SOURCE so
  # a standalone-sourced doctor lib (bats fixture) still resolves it.
  # shellcheck source-path=SCRIPTDIR
  # shellcheck source=../scripts/lib/recovery-repos.sh
  source "${BASH_SOURCE[0]%/*}/../scripts/lib/recovery-repos.sh"
  for rel in "${RECOVERY_REPOS[@]}"; do
    repo="${root}/${rel}"
    if [[ ! -d "${repo}" ]]; then
      log "  info : ${rel} — no such directory (recovery snapshot n/a)"
      continue
    fi
    if [[ ! -e "${repo}/.git" ]]; then
      log "  info : ${rel} — not a git repo (git-less install; recovery snapshot n/a)"
      continue
    fi
    # git is required only once a real .git exists, so a git-less install missing the binary
    # never draws a spurious warn; the skip is loud (Precondition Loud-Fail) but logged once.
    if ! command -v git >/dev/null 2>&1; then
      if [[ "${git_warned}" -eq 0 ]]; then
        log "  warn : recovery-repo staleness scan skipped — git not installed (cannot inspect ${rel} or any further repo)"
        git_warned=1
      fi
      continue
    fi
    flagged=0
    # --directory collapses an untracked tree to its top entry, which is the ONLY way a file-less
    # control-char tree becomes visible at all (git ignores empty directories everywhere else).
    # HEAD-independent, so it runs BEFORE the commitless gate whose `continue` would skip it.
    # GA-CONVERTED: the anomaly read's rc is branched on — a failed read is a note, never zero anomalies
    # shellcheck disable=SC2310  # the listing rc IS the readable/unreadable verdict
    if ! _snapshot_git_list "${repo}" "${git_list}" ls-files --others --directory --exclude-standard -z; then
      log "  note : ${rel} — path-anomaly scan unreadable (git ls-files failed); control-character paths not established"
      : >"${git_list}"
    fi
    while IFS= read -r -d '' entry; do
      [[ -n "${entry}" ]] || continue
      [[ "${entry}" == *[[:cntrl:]]* ]] || continue
      # printf %q so the log line cannot itself be broken by the embedded control character.
      shown="$(printf '%q' "${entry}")"
      log "  warn : ${rel} — control-character path, unsafe for a blanket snapshot stage (path anomaly, NOT snapshot staleness): ${shown}"
      flagged=1
    done <"${git_list}"
    # Counted OUTSIDE the clean/dirty branch, on a condition evaluated independently of the staleness
    # one — that disjointness is what keeps either finding from masking the other.
    [[ "${flagged}" -eq 0 ]] || path_anomaly=$((path_anomaly + 1))
    # An initialized-but-commitless repo has nothing to restore TO — its own anomaly class, and
    # `diff HEAD` below would fail on it. A snapshot run IS the remediation here, so it counts as
    # stale even when the same repo already carried a path anomaly.
    if ! git -C "${repo}" rev-parse --verify -q HEAD >/dev/null 2>&1; then
      log "  warn : ${rel} — recovery repo has no commit yet (nothing to restore to) — run scripts/snapshot-live-repos.sh"
      stale=$((stale + 1))
      continue
    fi
    # NUL-delimited reads throughout: a path may legitimately contain whitespace, and the anomaly
    # scan above exists precisely because one may contain a newline.
    # GA-CONVERTED: the tracked-change read's rc is branched on — a failed read is a note, never the clean-tree ok
    # shellcheck disable=SC2310  # the listing rc IS the readable/unreadable verdict
    if ! _snapshot_git_list "${repo}" "${git_list}" diff --name-only -z HEAD; then
      log "  note : ${rel} — recovery snapshot state unreadable (git diff failed); staleness not established"
      continue
    fi
    changed=0
    while IFS= read -r -d '' entry; do
      [[ -n "${entry}" ]] || continue
      changed=$((changed + 1))
    done <"${git_list}"
    # GA-CONVERTED: the untracked read's rc is branched on — a failed read is a note, never the clean-tree ok
    # shellcheck disable=SC2310  # the listing rc IS the readable/unreadable verdict
    if ! _snapshot_git_list "${repo}" "${git_list}" ls-files --others --exclude-standard -z; then
      log "  note : ${rel} — recovery snapshot state unreadable (git ls-files failed); staleness not established"
      continue
    fi
    untracked=0
    while IFS= read -r -d '' entry; do
      [[ -n "${entry}" ]] || continue
      untracked=$((untracked + 1))
    done <"${git_list}"
    # The ok line is UNCONDITIONAL: the untracked count above reads `ls-files --others` WITHOUT
    # --directory, which recurses into an untracked tree, so a control-char tree holding any
    # committable file inflates `untracked` and routes here to STALE. Reaching this branch therefore
    # ENTAILS that whatever the anomaly scan flagged holds no file — the snapshot really is current.
    if [[ "${changed}" -eq 0 && "${untracked}" -eq 0 ]]; then
      log "  ok   : ${rel} recovery snapshot current (clean tree — HEAD matches on-disk)"
      continue
    fi
    log "  warn : ${rel} recovery snapshot STALE — ${changed} uncommitted tracked change(s), ${untracked} untracked file(s); a restore would roll this directory BACKWARD — run scripts/snapshot-live-repos.sh"
    stale=$((stale + 1))
    # Recency DETAIL on an already-stale repo (AC-3 as a derived property, never its own verdict).
    # Both reads are advisory: a masked failure degrades to the un-ageable note, never to a false ok.
    # GA-ABSORB[handled@the recency-lag-unavailable note]: an empty epoch fails the numeric test into that note
    head_epoch="$(git -C "${repo}" log -1 --format=%ct 2>/dev/null || true)"
    # `|| true` keeps an un-computable mtime (no python3) from aborting under the caller's set -e;
    # the empty capture then falls through to the "unavailable" note below, never to a false ok.
    # shellcheck disable=SC2310,SC2311
    # GA-ABSORB[handled@the recency-lag-unavailable note]: an empty value fails the numeric test into that note
    newest="$(_snapshot_newest_mtime "${repo}" || true)"
    if [[ "${head_epoch}" =~ ^[0-9]+$ && "${newest}" =~ ^[0-9]+$ ]]; then
      lag=$((newest - head_epoch))
      if [[ "${lag}" -gt 0 ]]; then
        log "         HEAD trails the newest tracked-file mtime by ${lag}s (snapshot recency lag)"
      fi
    else
      log "         recency lag unavailable (python3 missing or the tracked set is unreadable)"
    fi
  done
  # shellcheck disable=SC2310  # guard verdict branched on — a refusal leaves a temp file, never an abort
  if ga_guard_path "${git_list}"; then rm -f -- "${git_list:?}"; fi
  printf '%d %d\n' "${stale}" "${path_anomaly}"
}

# Write the NUL-delimited listing of `git -C $1 <args…>` to file $2. The rc is git's own, so a failed
# read is never mistaken for an empty listing.
_snapshot_git_list() {
  local repo="$1" list="$2"
  shift 2
  git -C "${repo}" "$@" >"${list}" 2>/dev/null # GA-ABSORB[handled@snapshot_staleness_scan's unreadable notes]: stderr only — every call branches on this rc
}

# verify-clean (parity doctor)
# Mutation-free: asserts zero GA symlinks under the target AND zero Atrium hook
# bindings remain in settings.json. Returns 0 when clean, 1 otherwise.
verify_clean() {
  local fail=0

  log "== verify-clean: post-uninstall assertion (target=${TARGET_HOME}) =="

  # 1. zero GA-pointing symlinks under the target
  local ga_links=0 link
  if [[ -d "${TARGET_HOME}" ]]; then
    # find ends with `|| true` → masked exit benign; loop stays in current shell.
    # shellcheck disable=SC2312
    while IFS= read -r link; do
      [[ -n "${link}" ]] || continue
      log "  FAIL : residual GA symlink: ${link}"
      ga_links=$((ga_links + 1))
      # -H: descend a symlinked target home itself (a dotfile-managed ~/.claude), never a link below it
      # GA-ABSORB[benign]: find exits 1 on any unreadable subdirectory while still listing every readable link
    done < <(find -H "${TARGET_HOME}" -type l -lname "${GA_ROOT}/*" 2>/dev/null || true)
  fi
  if [[ "${ga_links}" -eq 0 ]]; then
    log "  ok   : zero GA symlinks under target"
  else
    fail=1
  fi

  # 2. zero Atrium hook bindings in settings.json — DUAL-DIR, prefix-based.
  #    An EXACT-cmd literal keyed on the OLD ${HOME}/.claude/hooks path would, after
  #    the wire-template repoint, assert a never-wired path and always PASS — a
  #    residual ${HOME}/.glass-atrium/hooks binding would slip through undetected.
  #    Mirror unwire_hooks' dir-prefix approach instead: FAIL on ANY command that
  #    (quotes dropped, tilde-normalized: hook_command_path) resolves under EITHER Atrium hooks dir, so no residual
  #    Atrium binding under either prefix escapes the post-uninstall assertion.
  if [[ -f "${SETTINGS_JSON}" ]] && command -v jq >/dev/null 2>&1; then
    if ! jq -e . -- "${SETTINGS_JSON}" >/dev/null 2>&1; then
      log "  FAIL : settings.json is not valid JSON (${SETTINGS_JSON})"
      fail=1
    else
      local old_dir="${HOME}/.claude/hooks/" new_dir="${HOME}/.glass-atrium/hooks/"
      local residual
      residual="$(
        jq -r --arg d1 "${old_dir}" --arg d2 "${new_dir}" --arg home "${HOME}" "${GA_HOOK_COMMAND_JQ_DEFS}"'
          [ (.hooks // {}) | to_entries[] | .value[]? | (.hooks // [])[]? | .command | hook_command_path
            | select(startswith($d1) or startswith($d2)) ] | length
        ' -- "${SETTINGS_JSON}"
      )"
      [[ -z "${residual}" ]] && residual=0
      if [[ "${residual}" -gt 0 ]]; then
        log "  FAIL : ${residual} Atrium hook binding(s) still present in settings.json (under ~/.claude/hooks or ~/.glass-atrium/hooks)"
        fail=1
      else
        log "  ok   : zero Atrium hook bindings in settings.json"
      fi
    fi
  else
    log "  ok   : settings.json absent or jq missing — no Atrium bindings to check"
  fi

  if [[ "${fail}" -eq 0 ]]; then
    log "== verify-clean: PASS =="
    return 0
  fi
  log "== verify-clean: FAIL =="
  return 1
}

# Advisory post-install liveness check — NEVER aborts AND NEVER hangs the install.
# Uses `claude --version`, deliberately NOT `claude doctor`: doctor spawns MCP
# health-check servers that (a) hang in a non-interactive context and (b) DETACH to
# their own session/pgroup, so even a process-group SIGKILL cannot reliably reap
# them — and a detached child that inherited the caller's run_step step_sink
# process-substitution pipe keeps that pipe's write end open, so run_step's bare
# `wait` deadlocks forever (the install-hang root cause). `--version` spawns no MCP,
# completes sub-second, and confirms the CLI runs post-install (the advisory intent).
#
# HANG-IMMUNITY (primary): claude's stdin/stdout/stderr are ALL routed to /dev/null,
# NOT to the inherited fd 2 (which IS the run_step sink pipe). The verdict travels
# only via the wrapper's EXIT CODE, never via claude's output streams — so claude
# (and any child it might fork) holds /dev/null, never the sink pipe → run_step's
# `wait` always reaches EOF and returns regardless of orphans. The timeout bound is
# secondary defense-in-depth.
doctor_postcheck() {
  "${DRY_RUN}" && return 0
  if ! command -v claude >/dev/null 2>&1; then
    log "post-check: 'claude' CLI not found — skipping liveness check (advisory)"
    return 0
  fi
  if ! command -v perl >/dev/null 2>&1; then
    log "post-check: 'perl' not found — cannot bound the check; skipping (advisory)"
    return 0
  fi

  local check_timeout=15 check_rc=0
  log "post-check: running 'claude --version' liveness check (advisory)"
  # masked exit + full /dev/null I/O decoupling. The set +e capture keeps the
  # engine's set -e intact; also suspend the ERR trap, which set -E propagates into
  # run_with_timeout — a non-zero (timeout/exit) return would otherwise print a
  # spurious ERROR line. stdin /dev/null: no interactive-prompt block possible.
  set +e
  trap - ERR
  run_with_timeout "${check_timeout}" claude --version </dev/null >/dev/null 2>&1
  check_rc=$?
  trap 'echo "ERROR: line ${LINENO}: ${BASH_COMMAND}" >&2' ERR
  set -e
  if [[ "${check_rc}" -eq 0 ]]; then
    log "post-check: 'claude --version' ok — CLI is live"
  elif [[ "${check_rc}" -eq 124 ]]; then
    log "post-check: 'claude --version' timed out after ${check_timeout}s — skipped (advisory only)"
  else
    log "post-check: 'claude --version' exited ${check_rc} — advisory only, install unaffected"
  fi
  return 0
}
