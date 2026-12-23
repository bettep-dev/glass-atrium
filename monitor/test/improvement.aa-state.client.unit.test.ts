// Render guards for the Learning page's A/A state row in public/src/screens/improvement.jsx.
// The row shows the `aa_state` object of the newest stored cycle report (written by
// autoagent/daemon_cycle_parts/aa_progress.py), read through the same answer the spend row reads.
// Protects three contracts: a report that carries no A/A state draws no row and never a guessed state,
// a state the page cannot read says so instead of showing part of it, and every value reaches the
// page as plain text.
//
// Runner: npx tsx --test test/improvement.aa-state.client.unit.test.ts

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { delimiter, dirname, resolve } from "node:path";

import { buildScreenSandbox } from "./client-sandbox.js";
import { collectElements, drawComponent, getPrintedText, getPadClasses, getPlainValue, recordElement, type RecordedElement } from "./recorded-elements.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const IMPROVEMENT_SRC = resolve(__dirname, "../public/src/screens/improvement.jsx");
const SHARED_SRC = resolve(__dirname, "../public/src/screens/improvement-shared.jsx");
const REPO_ROOT = resolve(__dirname, "../..");

// one stored cycle's A/A state, as getCycleAaStateI reads it out of the report's aa_state
interface CycleAaState {
  runDate: string | null;
  isReadable: boolean;
  state?: string;
  reason?: string | null;
  startId?: number | null;
  windowStart?: string | null;
  days?: { needed: number | null; left: number | null };
  earliestFinish?: string | null;
  restartReason?: string | null;
  restartedOn?: string | null;
  isRestartedThisCycle?: boolean;
}

interface CycleAaParts {
  label: string;
  state: { text: string; tone: string };
  notes: string[];
  facts: Array<[string, string | null, string]>;
}

interface AaSandbox {
  React: { createElement: unknown };
  window: { UI: Record<string, unknown> };
  getCycleAaStateI: (data: unknown) => CycleAaState | null;
  getCycleAaPartsI: (aa: CycleAaState) => CycleAaParts;
  CycleAaStateRowI: (props: { state?: unknown }) => RecordedElement | null;
  CycleCostRowI: (props: { state?: unknown }) => RecordedElement | null;
  CycleDecompositionRowI: (props: Record<string, unknown>) => RecordedElement;
  LoopOutputGroupI: (props: Record<string, unknown>) => RecordedElement;
  LoopOutputNotesI: () => RecordedElement;
}

const sandbox = await buildScreenSandbox<AaSandbox>(IMPROVEMENT_SRC, [SHARED_SRC]);
sandbox.React.createElement = recordElement;
function CardHead() {
  return null;
}
Object.assign(sandbox.window.UI, { CardHead });

const READY = { status: "ready" };

// The daemon's own record of each field set, as its cycle report stores it. A field or a `days` key the daemon
// does not write fails here, so no fixture outlives a rename in aa_progress.py.
const RECORD_SCRIPT = `
import json, sys
from daemon_cycle_parts.aa_progress import AA_PROGRESS, AaProgress, AaWindowDays
records = {}
for name, fields in json.loads(sys.argv[1]).items():
    if fields.get("days") and fields["days"].keys() != AaWindowDays.__required_keys__:
        sys.exit("the daemon writes other days keys: " + str(sorted(AaWindowDays.__required_keys__)))
    records[name] = AaProgress(**fields)._asdict()
print(json.dumps({"states": list(vars(AA_PROGRESS.STATE).values()), "records": records}))
`;

interface DaemonAnswer<Name extends string> {
  states: string[];
  records: Record<Name, Record<string, unknown>>;
}

function getDaemonAnswer<Name extends string>(fields: Record<Name, Record<string, unknown>>): DaemonAnswer<Name> {
  const stdout = execFileSync("python3", ["-B", "-c", RECORD_SCRIPT, JSON.stringify(fields)], {
    encoding: "utf8",
    env: { ...process.env, PYTHONPATH: [resolve(REPO_ROOT, "autoagent"), resolve(REPO_ROOT, "hooks")].join(delimiter) },
  });
  return JSON.parse(stdout) as DaemonAnswer<Name>;
}

const OPEN_FIELDS = {
  state: "open",
  start_id: 3,
  window_start: "2026-10-05T04:30:00+00:00",
  duration_rule: { days: 14, extended_days: 28, busiest_agents: 5, minimum_spawns: 200 },
};

const DAEMON = getDaemonAnswer({
  // an open A/A whose window a restart opened
  open: {
    ...OPEN_FIELDS,
    days: { needed: 28, basis: "spawn-counts", left: 26 },
    earliest_finish: "2026-11-02T04:30:00+00:00",
    restart_reason: "fingerprint-changed",
    restarted_on: "2026-10-05",
  },
  unreadDays: { ...OPEN_FIELDS, reason: "ConnectionError: PG unreachable", days: { needed: null, basis: "unread", left: null } },
  none: { state: "none" },
  closed: { state: "closed", reason: "invalidated: wrong roster", start_id: 3 },
});
const OPEN_STATE = DAEMON.records.open;

// the /api/health/daemon-payload answer for the newest autoagent report; `aaState` undefined = a report without the key
function getReport(aaState: unknown, runDate: unknown = "2026-10-07") {
  return { daemon: "autoagent", entries: [{ run_date: runDate, daemon_name: "autoagent", payload: { cycle_date: runDate, patterns_processed: 0, aa_state: aaState } }] };
}

const getReady = (aaState: unknown) => ({ status: "ready", data: getReport(aaState), error: null });

const OPEN_READ: CycleAaState = {
  runDate: "2026-10-07",
  isReadable: true,
  state: "open",
  reason: null,
  startId: 3,
  windowStart: "2026-10-05T04:30:00+00:00",
  days: { needed: 28, left: 26 },
  earliestFinish: "2026-11-02T04:30:00+00:00",
  restartReason: "fingerprint-changed",
  restartedOn: "2026-10-05",
  isRestartedThisCycle: false,
};

test("every A/A state the daemon writes is one the page reads", () => {
  assert.notDeepEqual(DAEMON.states, []);
  assert.deepEqual(
    DAEMON.states.map((state) => sandbox.getCycleAaStateI(getReport({ ...DAEMON.records.none, state }))?.state),
    DAEMON.states,
  );
});

test("an open A/A yields its state, window start, days, earliest finish and last restart", () => {
  assert.deepEqual(getPlainValue(sandbox.getCycleAaStateI(getReport(OPEN_STATE))), OPEN_READ);
});

// the fields a state does not use are written null, and an older writer may leave a key out → both read null
test("a state that carries only its name reads every other field null", () => {
  for (const aaState of [DAEMON.records.none, { state: "none" }]) {
    assert.deepEqual(getPlainValue(sandbox.getCycleAaStateI(getReport(aaState))), {
      runDate: "2026-10-07",
      isReadable: true,
      state: "none",
      reason: null,
      startId: null,
      windowStart: null,
      days: { needed: null, left: null },
      earliestFinish: null,
      restartReason: null,
      restartedOn: null,
      isRestartedThisCycle: false,
    });
  }
});

// no A/A state in the answer is not an A/A state of "none" → no row, never a guessed state
describe("an answer that carries no A/A state yields none", () => {
  const rows: Array<{ name: string; data: unknown }> = [
    { name: "no answer", data: null },
    { name: "an answer with no stored report", data: { daemon: "autoagent", entries: [] } },
    { name: "an answer that is not the payload shape", data: { rows: [] } },
    { name: "a report with no payload", data: { entries: [{ run_date: "2026-10-07", payload: null }] } },
    { name: "a payload that is a list", data: { entries: [{ run_date: "2026-10-07", payload: [{ aa_state: OPEN_STATE }] }] } },
    // every report written before the cycle recorded the A/A
    { name: "a report without the key", data: getReport(undefined) },
    // a no-write run reads no ledger
    { name: "a report whose A/A state is null", data: getReport(null) },
  ];
  for (const row of rows) {
    test(row.name, () => {
      assert.equal(sandbox.getCycleAaStateI(row.data), null);
    });
  }
});

// the report is data another process wrote: one field outside its shape and the whole state is unread, never shown in part
describe("an A/A state outside the shape the cycle writes is unreadable as a whole", () => {
  const rows: Array<{ name: string; aaState: unknown }> = [
    { name: "a state that is a string", aaState: "open" },
    { name: "a state that is a list", aaState: [OPEN_STATE] },
    { name: "no state name", aaState: { ...OPEN_STATE, state: undefined } },
    { name: "a state name this page does not know", aaState: { ...OPEN_STATE, state: "paused" } },
    { name: "a state name in another case", aaState: { ...OPEN_STATE, state: "Open" } },
    { name: "a state name that is a number", aaState: { ...OPEN_STATE, state: 1 } },
    { name: "a state name borrowed from the object prototype", aaState: { ...OPEN_STATE, state: "constructor" } },
    { name: "a reason that is an object", aaState: { ...OPEN_STATE, reason: { html: "<b>x</b>" } } },
    { name: "a start id that is a string", aaState: { ...OPEN_STATE, start_id: "3" } },
    { name: "a negative start id", aaState: { ...OPEN_STATE, start_id: -1 } },
    { name: "a window start that is a number", aaState: { ...OPEN_STATE, window_start: 1791174600 } },
    { name: "a window start that is not a timestamp", aaState: { ...OPEN_STATE, window_start: "last Monday" } },
    { name: "a window start with no such day", aaState: { ...OPEN_STATE, window_start: "2026-13-45T04:30:00+00:00" } },
    { name: "an earliest finish with trailing text", aaState: { ...OPEN_STATE, earliest_finish: "2026-11-02T04:30:00+00:00<script>" } },
    { name: "a days group that is a number", aaState: { ...OPEN_STATE, days: 28 } },
    { name: "a days group that is a list", aaState: { ...OPEN_STATE, days: [28, 26] } },
    { name: "a days-needed count that is a string", aaState: { ...OPEN_STATE, days: { needed: "28", left: 26 } } },
    { name: "a fractional days-needed count", aaState: { ...OPEN_STATE, days: { needed: 27.5, left: 26 } } },
    { name: "a days-needed count of zero", aaState: { ...OPEN_STATE, days: { needed: 0, left: 26 } } },
    { name: "a days-needed count no window runs", aaState: { ...OPEN_STATE, days: { needed: 1_000_000, left: 26 } } },
    { name: "a negative days-left count", aaState: { ...OPEN_STATE, days: { needed: 28, left: -2 } } },
    { name: "a restart reason that is a list", aaState: { ...OPEN_STATE, restart_reason: ["fingerprint-changed"] } },
    { name: "a restart date that is a timestamp", aaState: { ...OPEN_STATE, restarted_on: "2026-10-05T04:30:00+00:00" } },
    { name: "a restart flag that is a string", aaState: { ...OPEN_STATE, is_restarted_this_cycle: "false" } },
  ];
  for (const row of rows) {
    test(row.name, () => {
      assert.deepEqual(getPlainValue(sandbox.getCycleAaStateI(getReport(row.aaState))), { runDate: "2026-10-07", isReadable: false });
    });
  }
});

test("a text longer than a reason can be is cut to a bounded length, and control characters read as spaces", () => {
  const long = sandbox.getCycleAaStateI(getReport({ state: "unknown", reason: "x".repeat(5000) }));
  const controlled = sandbox.getCycleAaStateI(getReport({ state: "unknown", reason: "line one\nline\ttwo\u0000" }));

  assert.equal(long?.reason?.length, 300);
  assert.match(String(long?.reason), /^x+…$/);
  assert.equal(controlled?.reason, "line one line two");
});

test("a report date that is not a string leaves the state standing without a date", () => {
  assert.deepEqual(getPlainValue(sandbox.getCycleAaStateI(getReport(OPEN_STATE, 20261007))), { ...OPEN_READ, runDate: null });
});

const NOT_REPORTED = "The cycle report does not carry it";
const NO_RESTART = "No restart since the window opened";
const REOPEN = "The next A/A opens only by daemon_cycle.py --aa-start";

const PARTS_ROWS: Array<{ name: string; aa: CycleAaState; expected: CycleAaParts }> = [
  {
    name: "an open A/A names its window start, the days it needs, the earliest finish with the days left, and its last restart",
    aa: OPEN_READ,
    expected: {
      label: "A/A state, 10-07",
      state: { text: "Open, A/A 3", tone: "info" },
      notes: [],
      facts: [
        ["Window from", "10-05 04:30", NOT_REPORTED],
        ["Days needed", "28", NOT_REPORTED],
        ["Earliest finish", "11-02 04:30, 26 days left", NOT_REPORTED],
        ["Last restart", "10-05, fingerprint-changed", NO_RESTART],
      ],
    },
  },
  {
    name: "a window no restart opened reads None for its last restart, and one day left reads in the singular",
    aa: { ...OPEN_READ, days: { needed: 14, left: 1 }, earliestFinish: "2026-10-19T04:30:00+00:00", restartReason: null, restartedOn: null },
    expected: {
      label: "A/A state, 10-07",
      state: { text: "Open, A/A 3", tone: "info" },
      notes: [],
      facts: [
        ["Window from", "10-05 04:30", NOT_REPORTED],
        ["Days needed", "14", NOT_REPORTED],
        ["Earliest finish", "10-19 04:30, 1 day left", NOT_REPORTED],
        ["Last restart", null, NO_RESTART],
      ],
    },
  },
  {
    name: "an open A/A with no day left warns, says since when its result is due and that none landed, and promises no finish",
    aa: { ...OPEN_READ, days: { needed: 14, left: 0 }, earliestFinish: "2026-10-19T04:30:00+00:00" },
    expected: {
      label: "A/A state, 10-07",
      state: { text: "Overdue, A/A 3", tone: "warn" },
      notes: [],
      facts: [
        ["Window from", "10-05 04:30", NOT_REPORTED],
        ["Days needed", "14", NOT_REPORTED],
        ["Due since", "10-19 04:30, result not landed", NOT_REPORTED],
        ["Last restart", "10-05, fingerprint-changed", NO_RESTART],
      ],
    },
  },
  {
    name: "a restart this cycle landed says so",
    aa: { ...OPEN_READ, restartedOn: "2026-10-07", isRestartedThisCycle: true },
    expected: {
      label: "A/A state, 10-07",
      state: { text: "Open, A/A 3", tone: "info" },
      notes: [],
      facts: [
        ["Window from", "10-05 04:30", NOT_REPORTED],
        ["Days needed", "28", NOT_REPORTED],
        ["Earliest finish", "11-02 04:30, 26 days left", NOT_REPORTED],
        ["Last restart", "This cycle, fingerprint-changed", NO_RESTART],
      ],
    },
  },
  {
    name: "a restart with no readable date names its reason alone, never a date it does not have",
    aa: { ...OPEN_READ, restartedOn: null },
    expected: {
      label: "A/A state, 10-07",
      state: { text: "Open, A/A 3", tone: "info" },
      notes: [],
      facts: [
        ["Window from", "10-05 04:30", NOT_REPORTED],
        ["Days needed", "28", NOT_REPORTED],
        ["Earliest finish", "11-02 04:30, 26 days left", NOT_REPORTED],
        ["Last restart", "fingerprint-changed", NO_RESTART],
      ],
    },
  },
  {
    // aa_progress.py DAYS_BASIS.UNREAD: the state stays open, the reason names the read that failed
    name: "an open A/A whose days could not be read keeps its window start and says why the days are missing",
    aa: { ...OPEN_READ, reason: "ConnectionError: PG unreachable", days: { needed: null, left: null }, earliestFinish: null },
    expected: {
      label: "A/A state, 10-07",
      state: { text: "Open, A/A 3", tone: "info" },
      notes: ["Days needed not read: ConnectionError: PG unreachable"],
      facts: [
        ["Window from", "10-05 04:30", NOT_REPORTED],
        ["Days needed", null, NOT_REPORTED],
        ["Earliest finish", null, NOT_REPORTED],
        ["Last restart", "10-05, fingerprint-changed", NO_RESTART],
      ],
    },
  },
  {
    name: "a passed A/A reads Passed and nothing else",
    aa: { ...OPEN_READ, state: "passed", days: { needed: null, left: null }, earliestFinish: null },
    expected: { label: "A/A state, 10-07", state: { text: "Passed, A/A 3", tone: "ok" }, notes: [], facts: [] },
  },
  {
    name: "a failed A/A says what opens the next one",
    aa: { ...OPEN_READ, state: "failed", days: { needed: null, left: null }, earliestFinish: null },
    expected: { label: "A/A state, 10-07", state: { text: "Failed, A/A 3", tone: "warn" }, notes: [REOPEN], facts: [] },
  },
  {
    name: "an A/A closed without a pass says what closed it and what opens the next one",
    aa: { ...OPEN_READ, state: "closed", reason: "result void", days: { needed: null, left: null }, earliestFinish: null },
    expected: {
      label: "A/A state, 10-07",
      state: { text: "Closed without a pass, A/A 3", tone: "warn" },
      notes: ["Closed by: result void", REOPEN],
      facts: [],
    },
  },
  {
    name: "an unknown state shows the reason the ledger could not be read",
    aa: { runDate: "2026-10-07", isReadable: true, state: "unknown", reason: "ConnectionError: PG unreachable", startId: null, windowStart: null, days: { needed: null, left: null }, earliestFinish: null, restartReason: null, restartedOn: null, isRestartedThisCycle: false },
    expected: {
      label: "A/A state, 10-07",
      state: { text: "Unknown", tone: "warn" },
      notes: ["The trial ledger could not be read: ConnectionError: PG unreachable"],
      facts: [],
    },
  },
  {
    name: "no A/A yet says what opens the first one, and a report with no readable date keeps the label without one",
    aa: { runDate: null, isReadable: true, state: "none", reason: null, startId: null, windowStart: null, days: { needed: null, left: null }, earliestFinish: null, restartReason: null, restartedOn: null, isRestartedThisCycle: false },
    expected: {
      label: "A/A state",
      state: { text: "No A/A yet", tone: "neutral" },
      notes: ["A writing cycle opens an install's first A/A"],
      facts: [],
    },
  },
];

describe("the A/A state reads in words, with the dates in the page's own form", () => {
  for (const row of PARTS_ROWS) {
    test(row.name, () => {
      assert.deepEqual(getPlainValue(sandbox.getCycleAaPartsI(row.aa)), row.expected);
    });
  }
});

// no stored state is not "no A/A" → the row is absent, never a row that names a state
describe("a read that holds no A/A state draws no row", () => {
  const rows: Array<{ name: string; state: unknown }> = [
    { name: "no state handed in", state: undefined },
    { name: "the read still in flight", state: { status: "loading", data: null, error: null } },
    { name: "no stored report", state: { status: "ready", data: { daemon: "autoagent", entries: [] }, error: null } },
    { name: "a report from before the cycle recorded the A/A", state: getReady(undefined) },
    { name: "a no-write run's report", state: getReady(null) },
  ];
  for (const row of rows) {
    test(row.name, () => {
      assert.equal(sandbox.CycleAaStateRowI({ state: row.state }), null);
    });
  }
});

test("the row sits on the chip row's text column and states an open A/A in visible words, with no hover-only fact", () => {
  const { Badge } = sandbox.window.UI;
  const row = sandbox.CycleAaStateRowI({ state: getReady(OPEN_STATE) });
  const chipRow = sandbox.CycleDecompositionRowI({ stats: {} });

  assert.ok(row, "the row renders");
  assert.deepEqual(getPadClasses(row), getPadClasses(chipRow));
  assert.equal(
    getPrintedText(row),
    "A/A state, 10-07 Open, A/A 3 Window from 10-05 04:30 Days needed 28 Earliest finish 11-02 04:30, 26 days left Last restart 10-05, fingerprint-changed",
  );
  const badges = collectElements(row, []).filter((el) => el.type === Badge);
  assert.deepEqual(badges.map((el) => ({ role: el.props.role, tone: el.props.tone, text: el.props.children })), [
    { role: "status", tone: "info", text: "Open, A/A 3" },
  ]);
  assert.deepEqual(collectElements(row, []).filter((el) => el.props.title !== undefined), []);
});

test("a closed A/A shows what closed it and what opens the next one as visible text", () => {
  const row = sandbox.CycleAaStateRowI({ state: getReady(DAEMON.records.closed) });

  assert.ok(row, "the row renders");
  assert.equal(getPrintedText(row), `A/A state, 10-07 Closed without a pass, A/A 3 Closed by: invalidated: wrong roster ${REOPEN}`);
});

// the reason is free text from the ledger read → it reaches the page as a text child, never as markup
test("a reason that holds markup is printed as the characters it holds", () => {
  const markup = '<img src=x onerror="alert(1)"> & <script>alert(2)</script>';
  const row = sandbox.CycleAaStateRowI({ state: getReady({ state: "unknown", reason: markup }) });

  assert.ok(row, "the row renders");
  const tree = collectElements(row, []);
  assert.ok(tree.some((el) => el.props.children === `The trial ledger could not be read: ${markup}`), getPrintedText(row));
  assert.deepEqual(tree.filter((el) => "dangerouslySetInnerHTML" in el.props), []);
  assert.deepEqual(tree.filter((el) => typeof el.type === "string" && !["div", "span"].includes(el.type)), []);
});

test("a value an open A/A does not carry reads Not loaded, and no restart reads None, each in the shared absent atom", () => {
  const { AbsentValue } = sandbox.window.UI;
  const row = sandbox.CycleAaStateRowI({
    state: getReady(DAEMON.records.unreadDays),
  });

  assert.ok(row, "the row renders");
  assert.deepEqual(
    collectElements(row, []).filter((el) => el.type === AbsentValue).map((el) => ({ kind: el.props.kind, title: el.props.title })),
    [
      { kind: "not-loaded", title: NOT_REPORTED },
      { kind: "not-loaded", title: NOT_REPORTED },
      { kind: "none", title: NO_RESTART },
    ],
  );
  assert.match(getPrintedText(row), /Days needed not read: ConnectionError: PG unreachable/);
});

// an A/A state the page cannot read is not an absent one → the row keeps its label and says so, never a state
test("an unreadable A/A state keeps the row's label and reads Not loaded, never a state", () => {
  const { AbsentValue, Badge } = sandbox.window.UI;
  const row = drawComponent(sandbox.CycleAaStateRowI({ state: getReady({ ...OPEN_STATE, state: "paused" }) }));

  assert.equal(getPrintedText(row), "A/A state, 10-07");
  const tree = collectElements(row, []);
  assert.deepEqual(tree.filter((el) => el.type === Badge), []);
  assert.deepEqual(
    tree.filter((el) => el.type === AbsentValue).map((el) => ({ kind: el.props.kind, title: el.props.title })),
    [{ kind: "not-loaded", title: "The cycle report's A/A state is not in a form this page reads" }],
  );
});

// a failed read is not an absent state → the row keeps its label and says so, on the chip row's column, with the reason on hover
test("a failed cycle-report read keeps the row's label and reads Not loaded, never a state", () => {
  const { AbsentValue } = sandbox.window.UI;
  const row = drawComponent(sandbox.CycleAaStateRowI({ state: { status: "error", data: null, error: "HTTP 503" } }));
  const chipRow = sandbox.CycleDecompositionRowI({ stats: {} });

  assert.deepEqual(getPadClasses(row), getPadClasses(chipRow));
  assert.equal(getPrintedText(row), "A/A state");
  assert.deepEqual(
    collectElements(row, []).filter((el) => el.type === AbsentValue).map((el) => ({ kind: el.props.kind, title: el.props.title })),
    [{ kind: "not-loaded", title: "HTTP 503" }],
  );
});

test("the loop group hands the A/A row the spend row's read, and draws it after the spend row", () => {
  const cycleReportState = getReady(OPEN_STATE);
  const tree = collectElements(
    sandbox.LoopOutputGroupI({ statsState: { status: "loading" }, cycleReportState, loopEventsState: READY, listState: READY }),
    [],
  );
  const rows = tree.filter((el) => el.type === sandbox.CycleCostRowI || el.type === sandbox.CycleAaStateRowI);

  assert.deepEqual(rows.map((el) => el.type), [sandbox.CycleCostRowI, sandbox.CycleAaStateRowI]);
  assert.deepEqual(rows.map((el) => el.props.state), [cycleReportState, cycleReportState]);
});

// design.md §5.3 / §12.8: what the row means opens from the head's focusable ⓘ, never from a hover-only title
test("the loop group's ⓘ says what the A/A state decides and that the finish date is a forecast", () => {
  const lines = collectElements(sandbox.LoopOutputNotesI(), []).filter((el) => el.type === "p");
  const line = lines.find((el) => (el.props.children as [RecordedElement])[0]?.props?.children === "A/A state");

  assert.ok(line, "the drawer carries an A/A state paragraph");
  const [, dash, sentence] = line.props.children as [RecordedElement, string, string];
  assert.equal(
    `${dash}${sentence}`,
    " — The loop suggests nothing until an A/A has passed. The earliest finish holds only if nothing restarts the window.",
  );
});
