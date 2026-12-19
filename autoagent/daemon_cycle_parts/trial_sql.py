"""The live trial's query texts: the open, held and decided trial statements over
core.autoagent_trial_ledger, the predicate naming a trial sized on an invalidated A/A start, and
the LIVE_TRIAL namespace that groups them with the two void reasons. Text only: every read that
executes one, and the event names bound into them, are in trial_ledger.py or daemon_cycle.py.

Split out of daemon_cycle.py, which re-exports every name here. Stdlib only, so it imports on an
install's python3 3.9. Nothing here reads a daemon_cycle global or the environment: a test's patch
of `daemon_cycle.X` and a reload of daemon_cycle reach only the code that stays in daemon_cycle.py.
"""

from __future__ import annotations

from types import SimpleNamespace


# open live trial = a live pre-registration with no <live trial key>:decision row; one statement
_OPEN_LIVE_TRIAL_FROM = (
    "FROM core.autoagent_trial_ledger p WHERE p.event = %s AND NOT EXISTS ("
    "SELECT 1 FROM core.autoagent_trial_ledger d WHERE d.dedupe_key = p.trial_key || ':decision')"
)
# pre-registration p sized on an A/A start holding an aa-invalidation row (its rows size
# nothing); binds the invalidation event as one parameter · text compare → a malformed id never
# faults the read
_AA_INVALIDATED_TRIAL_SQL = (
    "p.payload->>'aa_start_id' IN (SELECT i.payload->>'start_id' "
    "FROM core.autoagent_trial_ledger i WHERE i.event = %s)"
)
_OPEN_LIVE_TRIAL_SQL = (
    "SELECT p.agent, (p.payload->>'proposal_id')::bigint AS proposal_id " + _OPEN_LIVE_TRIAL_FROM
)
# held live trial: open, or won with its row pending (leaving pending ends it) · binds the event
_HELD_LIVE_TRIAL_SQL = (
    "SELECT p.agent, (p.payload->>'proposal_id')::bigint AS proposal_id "
    "FROM core.autoagent_trial_ledger p WHERE p.event = %s AND (NOT EXISTS ("
    "SELECT 1 FROM core.autoagent_trial_ledger d WHERE d.dedupe_key = p.trial_key || ':decision') "
    "OR EXISTS (SELECT 1 FROM core.autoagent_trial_ledger d, core.autoagent_proposals w "
    "WHERE d.dedupe_key = p.trial_key || ':decision' AND d.payload->'win' IS NOT NULL "
    "AND w.id = (p.payload->>'proposal_id')::bigint AND w.status = 'pending'))"
)
# per decided pre-registration: proposal id, outcome (one key per decision payload → min()), reason
# binds the win's reason, the pre-registration event, then the invalidation event
_DECIDED_TRIAL_SQL = (
    "SELECT (p.payload->>'proposal_id')::bigint AS proposal_id, k.outcome, "
    "CASE WHEN k.outcome = 'win' THEN %s::text "
    "ELSE decision.payload -> k.outcome ->> 'reason' END AS reason "
    "FROM core.autoagent_trial_ledger p "
    "JOIN core.autoagent_trial_ledger decision "
    "ON decision.dedupe_key = p.trial_key || ':decision' "
    "CROSS JOIN LATERAL (SELECT min(key) AS outcome "
    "FROM jsonb_object_keys(decision.payload) AS key) AS k "
    "WHERE p.event = %s AND jsonb_typeof(decision.payload) = 'object' "
    f"AND (NOT decision.payload ? 'win' OR {_AA_INVALIDATED_TRIAL_SQL})"
)
LIVE_TRIAL = SimpleNamespace(
    OPEN_SQL=_OPEN_LIVE_TRIAL_SQL,
    HELD_SQL=_HELD_LIVE_TRIAL_SQL,
    # open trials' pre-registration rows: id (canary salt) · recorded_at (unstarted origin) · :start
    CANARY_SQL=(
        "SELECT p.id, p.agent, p.trial_key, p.learning_pattern_id, p.payload, p.recorded_at, "
        "EXISTS ("
        "SELECT 1 FROM core.autoagent_trial_ledger s WHERE s.dedupe_key = p.trial_key || ':start') "
        + _OPEN_LIVE_TRIAL_FROM
        + " ORDER BY p.id"
    ),
    # a proposals-row predicate over the held statement; binds the event as one parameter
    IS_PROPOSAL_IN_TRIAL_SQL=(
        f"EXISTS (SELECT 1 FROM ({_HELD_LIVE_TRIAL_SQL}) AS held_trial "
        "WHERE held_trial.proposal_id = autoagent_proposals.id)"
    ),
    # an unstarted void's payload.void.reason; the doctor counts the void by this literal
    UNSTARTED_REASON="unstarted",
    # each held trial sized on an invalidated A/A start → its trial key; binds the
    # pre-registration event, the invalidation event, then the pre-registration event again
    INVALIDATED_SQL=(
        "SELECT p.trial_key FROM core.autoagent_trial_ledger p WHERE p.event = %s AND "
        + _AA_INVALIDATED_TRIAL_SQL
        + " AND (p.payload->>'proposal_id')::bigint IN (SELECT proposal_id FROM ("
        + _HELD_LIVE_TRIAL_SQL
        + ") AS held_trial)"
    ),
    # the payload.void.reason of a trial voided because its A/A start is invalidated
    AA_INVALIDATED_REASON="aa-invalidated",
    # open trial binding row: agent, trial key, pattern id, canary hash, commit and start instants
    BINDING_SQL=(
        "SELECT p.agent, p.trial_key, p.learning_pattern_id, p.payload->'canary'->>'text_sha256', "
        "p.recorded_at, (SELECT s.payload->>'started_at' FROM core.autoagent_trial_ledger s "
        "WHERE s.dedupe_key = p.trial_key || ':start' LIMIT 1) "
        + _OPEN_LIVE_TRIAL_FROM
        + " ORDER BY p.id"
    ),
    # one trial's recorded look payloads; the look dedupe key holds one row per look number
    LOOK_SQL=(
        "SELECT payload FROM core.autoagent_trial_ledger WHERE event = %s AND trial_key = %s"
    ),
)
