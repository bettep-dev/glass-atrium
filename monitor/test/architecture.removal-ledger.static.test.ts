// Removal ledger — measures that the names this work deleted really remain nowhere.
// The gauge is text, not the screen: render tests measure only 'not drawn', so they cannot see
// dead vocabulary whose declaration survives without being called.
//
// Follows the two rules and the widened root that the follow-up decision record added, as is:
//  · Discriminability — a token with a same-named declaration outside the removal unit is not put on the ledger (it would be red forever).
//  · Boundary pinning — a match is not a substring. Identifiers must not be preceded/followed by [A-Za-z0-9_$],
//    CSS classes and data attributes must not be preceded/followed by [-A-Za-z0-9_]. The hyphen must be in the boundary set
//    so that `arch-global-block` is not caught inside `arch-global-block-body`.
//  · Root — the full `git ls-files` set minus only this ledger file itself. Writing dead vocabulary down here is
//    this file's job, so it cannot count itself.
//
// Runner: npx tsx --test test/architecture.removal-ledger.static.test.ts

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative, resolve } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../..");
const LEDGER_PATH = relative(REPO_ROOT, resolve(__dirname, "architecture.removal-ledger.static.test.ts"));

type TokenKind = "identifier" | "attribute";

// Minimal shape needing boundary-pinned matching — ledger entries and exclusion entries share the same gauge.
interface NamedToken {
  name: string;
  kind: TokenKind;
}

interface LedgerToken extends NamedToken {
  // The AC that killed this name — the ledger carries the vocabulary of several pieces of work, so the failure title must name the work.
  ac: string;
}

// Vocabulary of the global expansion block that B2-5 deleted — registry · container · the markup that container drew.
// If even one remains, the death is only half done (a surviving declaration lets the next work revive it).
const LEDGER_TOKENS: LedgerToken[] = [
  { name: "GLOBAL_DETAIL_BLOCKS", kind: "identifier", ac: "AC-B2-5d" },
  { name: "GlobalDetailRegion", kind: "identifier", ac: "AC-B2-5d" },
  { name: "getGlobalDetailBlocks", kind: "identifier", ac: "AC-B2-5d" },
  { name: "getGlobalBlockDetailId", kind: "identifier", ac: "AC-B2-5d" },
  { name: "arch-global-blocks", kind: "attribute", ac: "AC-B2-5d" },
  { name: "arch-global-block", kind: "attribute", ac: "AC-B2-5d" },
  { name: "arch-global-block-body", kind: "attribute", ac: "AC-B2-5d" },
  { name: "data-global-block", kind: "attribute", ac: "AC-B2-5d" },

  // The two rows above the map that B2-6a deleted — the queue strip and the health summary strip, plus the read functions only they called.
  // The two calls of `getStoreErrorAR` lived inside the queue effect that vanished with them, and `.arch-queue-fact` was
  // a class used only by the two strips' fact cells — the alert that moved is now one row of the alert lane.
  { name: "QueueStrip", kind: "identifier", ac: "AC-B2-6d" },
  { name: "getPendingCountAR", kind: "identifier", ac: "AC-B2-6d" },
  { name: "getTopSignalAR", kind: "identifier", ac: "AC-B2-6d" },
  { name: "getStoreErrorAR", kind: "identifier", ac: "AC-B2-6d" },
  { name: "QUEUE_PROPOSALS_LABEL", kind: "identifier", ac: "AC-B2-6d" },
  { name: "QUEUE_LEARNING_LABEL", kind: "identifier", ac: "AC-B2-6d" },
  { name: "arch-queue-strip", kind: "attribute", ac: "AC-B2-6d" },
  { name: "data-queue-source", kind: "attribute", ac: "AC-B2-6d" },
  { name: "arch-queue-fact", kind: "attribute", ac: "AC-B2-6d" },
  { name: "HealthStrip", kind: "identifier", ac: "AC-B2-6d" },
  { name: "getMapStripReadings", kind: "identifier", ac: "AC-B2-6d" },
  { name: "MAP_STRIP_CARD_IDS", kind: "identifier", ac: "AC-B2-6d" },
  { name: "arch-health-strip", kind: "attribute", ac: "AC-B2-6d" },
  { name: "data-health-fact", kind: "attribute", ac: "AC-B2-6d" },

  // The KPI aggregation that B2-6b deleted — with the strip gone, nothing drew that count. The screen-side
  // denominator was the table's row count, then with the table removed too (ADR-20) it became the part-entry count of the node detail panel, and that fact
  // is still measured by the AC-B2-4b check (now counting 'entries of the opened node'). The partition invariant of the card tone buckets is
  // measured directly in resolveCardFacts by the health-model unit test. What remained were three names nobody called.
  { name: "computeOverviewKpis", kind: "identifier", ac: "AC-B2-6b" },
  { name: "EMPTY_OVERVIEW_KPIS", kind: "identifier", ac: "AC-B2-6b" },
  { name: "getMapHealthKpis", kind: "identifier", ac: "AC-B2-6b" },

  // The live status table that ADR-20 deleted — the component · the two functions that built its rows' expansion-region ids ·
  // six table-only classes. The node carries the verdict, the node detail panel carries the remaining facts.
  // `getRowDetailId`/`toDetailIdPart` were only for the row's aria-controls — the panel has nothing to collapse,
  // so there is no region to point to by id, and the detail stands inside its own part entry, so its place decides it.
  // The three classes (`arch-live-table` · `-wrap` · `-scroll`) are listed separately: the hyphen is in the boundary set,
  // so a short name is not caught inside a long one; listing only one would stay green while the others remained.
  { name: "HealthPartTable", kind: "identifier", ac: "ADR-20" },
  { name: "getRowDetailId", kind: "identifier", ac: "ADR-20" },
  { name: "toDetailIdPart", kind: "identifier", ac: "ADR-20" },
  { name: "arch-live-table", kind: "attribute", ac: "ADR-20" },
  { name: "arch-live-table-wrap", kind: "attribute", ac: "ADR-20" },
  { name: "arch-live-table-scroll", kind: "attribute", ac: "ADR-20" },
  { name: "arch-row-toggle", kind: "attribute", ac: "ADR-20" },
  { name: "arch-row-caret", kind: "attribute", ac: "ADR-20" },
  { name: "arch-run-cell", kind: "attribute", ac: "ADR-20" },

  // Harness vocabulary that measured the table — column labels · table-shape reader · cell reader · expansion-control probe ·
  // row-appearance wait · row expand. If these names remained where the table vanished, the next work would read them
  // as the table still existing. The measured facts themselves moved to gauges that open the panel (merged-surface e2e).
  { name: "LIVE_TABLE_HEADERS", kind: "identifier", ac: "ADR-20" },
  { name: "getLiveTableShape", kind: "identifier", ac: "ADR-20" },
  { name: "getPartCells", kind: "identifier", ac: "ADR-20" },
  { name: "getRowExpansionProbe", kind: "identifier", ac: "ADR-20" },
  { name: "waitForDaemonRows", kind: "identifier", ac: "ADR-20" },
  { name: "expandHookRow", kind: "identifier", ac: "ADR-20" },

  // The table row builder that remained after the table was removed — it should have died with the table, but only tests
  // called it and kept it alive. A pin that confirms itself measures nothing: the gauge proves its own survival.
  // That the screen does not re-judge the verdict is measured on the ring tone table, the screen path reading /live's
  // effective_status (live-badge "verdicts come only from the server field" · daemon-binding AC-T4).
  { name: "getLiveDaemonRows", kind: "identifier", ac: "ADR-20" },

  // The description shortener and hard-coded purpose map that AC-12 deleted — the map stood as a constant and two accessor names that read it.
  // All three revive from a declaration alone without calls, and gauges measuring the screen cannot see uncalled declarations → the ledger is where absence lives.
  { name: "truncateText", kind: "identifier", ac: "AC-12" },
  { name: "TAB_PURPOSE", kind: "identifier", ac: "AC-12" },
  { name: "diagramPurposeAR", kind: "identifier", ac: "AC-12" },

  // The fixed-count flow that 39739 R1 deleted — the invariant table · the compute core and its cache · result/diff types ·
  // the drift banner and its two states · the harness's diff fixture. Only identifiers are listed: path and skill names are
  // legitimately held by manifest.json's retired entries and would never reach 0 (ADR-13 discriminability).
  { name: "ARCH_INVARIANTS", kind: "identifier", ac: "39739-R1" },
  { name: "computeArchDrift", kind: "identifier", ac: "39739-R1" },
  { name: "resetArchDriftCache", kind: "identifier", ac: "39739-R1" },
  { name: "ArchDriftResult", kind: "identifier", ac: "39739-R1" },
  { name: "ArchDriftDiff", kind: "identifier", ac: "39739-R1" },
  { name: "DriftBannerAR", kind: "identifier", ac: "39739-R1" },
  { name: "driftStale", kind: "identifier", ac: "39739-R1" },
  { name: "driftDiffs", kind: "identifier", ac: "39739-R1" },
  { name: "getDriftDiff", kind: "identifier", ac: "39739-R1" },

  // The banner trio and its two containers that 39731 S1 deleted — when the alert lane took the four facts in one box,
  // the places where each banner stood up its own box vanished entirely. The shell is listed too: if only the shell remained, the next work
  // would see it and revive the banners. The two classes were the outer box where the health alert stood and its inner row.
  { name: "AlertBannerAR", kind: "identifier", ac: "39731-S1" },
  { name: "MembershipBannerAR", kind: "identifier", ac: "39731-S1" },
  { name: "DualWriteBannerAR", kind: "identifier", ac: "39731-S1" },
  { name: "arch-health-alert-wrap", kind: "attribute", ac: "39731-S1" },
  { name: "arch-queue-error", kind: "attribute", ac: "39731-S1" },

  // The live strip that 39731 S4 deleted — the loading skeleton and the failure row, plus the shared atom that built that row.
  // A fetch failure is now one row of the alert lane, and loading comes from the map's own skeleton — if a row that
  // permanently took space above the map remained, the two would say the same thing in two places.
  { name: "LiveStrip", kind: "identifier", ac: "39731-S4" },
  { name: "StripAlertAR", kind: "identifier", ac: "39731-S4" },
  { name: "arch-live-strip", kind: "attribute", ac: "39731-S4" },
];

// Names that cannot be put on the ledger and why (ADR-13 discriminability) — if the same declaration lives outside the removal unit,
// the text count never reaches 0. The reason is kept as an assertion, not a comment, so the day the outside declaration disappears
// this place turns red and announces 'can now be put on the ledger'.
const DISCRIMINABILITY_EXCLUSIONS: { name: string; kind: TokenKind; declaredIn: string }[] = [
  // The map's learning-log constant died, but the improvement screen declares the same name as its own.
  // That death is measured not by text but by AC-B2-6c's request count of 0.
  { name: "LEARNING_LOG_URL", kind: "identifier", declaredIn: "monitor/public/src/screens/improvement.jsx" },
  // The tone attribute neither died with the strip nor with the table — the node detail panel's part entries
  // carry the verdict in the same vocabulary (ADR-20), and the harness's readiness anchor is still that very attribute.
  { name: "data-health-tone", kind: "attribute", declaredIn: "monitor/public/src/screens/architecture.jsx" },
];

// What was not deleted — names the moved alerts read. The opposite direction, measuring that the ledger did not over-delete.
const SURVIVING_TOKENS: LedgerToken[] = [
  { name: "HEALTH_STORE_LABELS_AR", kind: "identifier", ac: "AC-B2-6d" },
  { name: "getHealthStoreErrorsAR", kind: "identifier", ac: "AC-B2-6d" },
  // The card fold the KPI read — after the aggregation folded, this is exactly where the tone bucket invariant stands.
  { name: "resolveCardFacts", kind: "identifier", ac: "AC-B2-6b" },

  // Where the facts the table carried moved to (ADR-20) — the opposite direction, measuring no over-deletion.
  // The two data attributes that called rows live on and bind entries and details by name: the name must stay the same
  // for it to show the harness-measured facts moved; switching to other vocabulary would be a rewrite, not a move.
  { name: "NodePartHealth", kind: "identifier", ac: "ADR-20" },
  { name: "getHealthPartRows", kind: "identifier", ac: "ADR-20" },
  // The place that took over the verdict consumption the dead table row builder measured — if this name vanished, that fact would have nowhere to go.
  { name: "buildRingToneByNodeId", kind: "identifier", ac: "ADR-20" },
  { name: "HEALTH_ROW_DETAILS", kind: "identifier", ac: "ADR-20" },
  { name: "DaemonRunDetail", kind: "identifier", ac: "ADR-20" },
  { name: "data-node-health", kind: "attribute", ac: "ADR-20" },
  { name: "data-health-row", kind: "attribute", ac: "ADR-20" },
  { name: "data-daemon-row", kind: "attribute", ac: "ADR-20" },
  { name: "data-health-detail", kind: "attribute", ac: "ADR-20" },
  { name: "data-daemon-detail", kind: "attribute", ac: "ADR-20" },
  { name: "arch-part-entry", kind: "attribute", ac: "ADR-20" },
  { name: "arch-part-drill", kind: "attribute", ac: "ADR-20" },

  // Where the banner trio moved to (39731-S1) — the lane carrying the four facts, its rows, and the function that
  // assembles rows. If the names vanished, the facts the ring, alert and unreadable-surface tests measure would have nowhere to go.
  { name: "AlarmLaneAR", kind: "identifier", ac: "39731-S1" },
  { name: "AlarmRowAR", kind: "identifier", ac: "39731-S1" },
  { name: "getAlarmRows", kind: "identifier", ac: "39731-S1" },
  { name: "arch-alarm-lane", kind: "attribute", ac: "39731-S1" },
  { name: "arch-alarm-row", kind: "attribute", ac: "39731-S1" },
  { name: "data-alarm", kind: "attribute", ac: "39731-S1" },
];

// Boundary character sets — identifiers and CSS names differ. The hyphen is the fork.
const BOUNDARY: Record<TokenKind, string> = {
  identifier: "A-Za-z0-9_$",
  attribute: "-A-Za-z0-9_",
};

function getTokenPattern(token: NamedToken): RegExp {
  const literal = token.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const edge = BOUNDARY[token.kind];
  return new RegExp(`(?<![${edge}])${literal}(?![${edge}])`, "g");
}

// All tracked files — minus only the ledger itself. dist/ is ignored, so ls-files never emits it in the first place.
function getRootFiles(): string[] {
  return execFileSync("git", ["-C", REPO_ROOT, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\0")
    .filter((path) => path.length > 0 && path !== LEDGER_PATH);
}

/**
 * Emits the locations of all tokens in one tree walk — keeping file and line.
 * Emitting only counts would leave out of the failure message where to fix.
 * Re-reading the tree per token multiplies the scan by the token count → the walk is the outer loop.
 */
function getHitsByToken(tokens: NamedToken[], files: string[]): Map<NamedToken, string[]> {
  // Carry the hit arrays with the patterns — the walk never looks a location up again, so there is no 'not found' branch.
  const scans = tokens.map((token) => ({ token, pattern: getTokenPattern(token), hits: [] as string[] }));
  const hitsByToken = new Map<NamedToken, string[]>(scans.map(({ token, hits }) => [token, hits]));

  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(join(REPO_ROOT, file), "utf8");
    } catch {
      // Entries with no body to read, like symlinks and submodule slots — no text, so nothing to count.
      continue;
    }

    const present = scans.filter(({ token }) => text.includes(token.name));
    if (present.length === 0) continue;

    const lines = text.split("\n");
    for (const { pattern, hits } of present) {
      lines.forEach((line, index) => {
        pattern.lastIndex = 0;
        if (pattern.test(line)) hits.push(`${file}:${index + 1}`);
      });
    }
  }

  return hitsByToken;
}

const ROOT_FILES = getRootFiles();

test("ADR-13 the ledger scans the whole tracked tree, minus itself", () => {
  assert.ok(
    ROOT_FILES.length > 100,
    `the root set must be the tracked tree — read ${ROOT_FILES.length} files, which is a scan that found nothing to look at`,
  );

  // A count alone doesn't guard the widening — if the root reverted to `monitor/`, hundreds would still be
  // in this tree and the clause above would be green. ADR-13 widened the boundary, not the size, so measure that boundary directly:
  // at least one file outside the screen tree must enter the scan (today that is where `LiveStrip` lives).
  assert.ok(
    ROOT_FILES.some((path) => !path.startsWith("monitor/")),
    "the root set must reach past monitor/ — a dead name survives outside the screen's own tree, and that is why ADR-13 widened the root",
  );

  assert.ok(
    !ROOT_FILES.includes(LEDGER_PATH),
    "the ledger must exclude itself — it is the one file whose job is to name the dead vocabulary",
  );
});

// First measure that boundary pinning really discriminates — a gauge measuring by substring reads others' life and death as its own verdict,
// and a zero count built on such a gauge proves nothing. Measure both directions together: wrapped names are not caught,
// real uses are.
test("ADR-13 the ledger match is boundary-anchored, never a substring", () => {
  const cssToken: LedgerToken = { name: "arch-global-block", kind: "attribute", ac: "AC-B2-5d" };
  assert.equal(
    getTokenPattern(cssToken).test('className="arch-global-block-body"'),
    false,
    "a CSS name must not be read out of a longer name it prefixes — the hyphen belongs in the boundary class",
  );
  assert.equal(
    getTokenPattern(cssToken).test('className="arch-global-block"'),
    true,
    "the real use must still be caught, or the ledger is green by blindness",
  );

  const idToken: LedgerToken = { name: "HealthStrip", kind: "identifier", ac: "AC-B2-6d" };
  assert.equal(
    getTokenPattern(idToken).test("await waitForHealthStrip();"),
    false,
    "an identifier must not be read out of a longer identifier that contains it",
  );
  assert.equal(getTokenPattern(idToken).test("<HealthStrip state={s} />"), true, "the real use must still be caught");
});

// Measure the three lists together in one tree walk — the ledger measures revival, exclusions the grounds for discriminability, survivors no over-deletion.
// Emitting a test per token would re-read the same tree once per token → keep one walk, and let the failure message carry the broken token.
test("the removal ledger, its exclusions and the survivors hold in one tracked-tree scan (AC-B2-5d · AC-B2-6d · AC-B2-6b · ADR-20 · AC-12 · 39739-R1 · 39731-S1 · 39731-S4)", () => {
  // Non-vacuity control — pin the size: measuring only non-emptiness would stay green even if an entry vanished.
  const ledgerCountByAc: Record<string, number> = {};
  for (const { ac } of LEDGER_TOKENS) ledgerCountByAc[ac] = (ledgerCountByAc[ac] ?? 0) + 1;
  assert.deepEqual(
    ledgerCountByAc,
    { "AC-B2-5d": 8, "AC-B2-6d": 14, "AC-B2-6b": 3, "ADR-20": 16, "AC-12": 3, "39739-R1": 9, "39731-S1": 5, "39731-S4": 3 },
    "ledger membership changed — a dropped token silently unpins its removal, and an unknown AC tag has no removal unit behind it",
  );
  assert.equal(DISCRIMINABILITY_EXCLUSIONS.length, 2, "exclusion list membership changed");
  assert.equal(SURVIVING_TOKENS.length, 21, "survivor list membership changed");

  const allNames = [...LEDGER_TOKENS, ...DISCRIMINABILITY_EXCLUSIONS, ...SURVIVING_TOKENS].map((t) => t.name);
  assert.equal(
    new Set(allNames).size,
    allNames.length,
    "a name is listed twice — a duplicate restores a count without restoring the check",
  );

  const hitsByToken = getHitsByToken([...LEDGER_TOKENS, ...DISCRIMINABILITY_EXCLUSIONS, ...SURVIVING_TOKENS], ROOT_FILES);
  const getHitsOrFail = (token: NamedToken): string[] => {
    const hits = hitsByToken.get(token);
    // Reading not-found as 0 hits makes 'not measured' the same value as 'deleted' — the revival clause below would be green on exactly that value.
    assert.ok(hits, `${token.name} was not scanned — the hit map does not hold this token`);
    return hits;
  };

  const resurrected = LEDGER_TOKENS.filter((token) => getHitsOrFail(token).length > 0).map(
    (token) => `${token.ac} ${token.name} still reads at: ${getHitsOrFail(token).join(", ")}`,
  );
  assert.deepEqual(resurrected, [], `removed names must be gone from the whole tracked tree:\n${resurrected.join("\n")}`);

  const listed = DISCRIMINABILITY_EXCLUSIONS.filter((excluded) =>
    LEDGER_TOKENS.some((token) => token.name === excluded.name),
  ).map((excluded) => excluded.name);
  assert.deepEqual(
    listed,
    [],
    `these names are on the ledger, but ADR-13 discriminability forbids it — their count can never reach zero: ${listed.join(", ")}`,
  );

  // Measure that the exclusion reasons are real — if the outside declaration disappears this clause turns red, and only then does it become a ledger candidate.
  const ungrounded = DISCRIMINABILITY_EXCLUSIONS.filter(
    (excluded) => !getHitsOrFail(excluded).some((hit) => hit.startsWith(`${excluded.declaredIn}:`)),
  ).map((excluded) => `${excluded.name} no longer reads in ${excluded.declaredIn}`);
  assert.deepEqual(
    ungrounded,
    [],
    `an exclusion without its outside declaration has no ground, and the token belongs on the ledger:\n${ungrounded.join("\n")}`,
  );

  const overDeleted = SURVIVING_TOKENS.filter((token) => getHitsOrFail(token).length === 0).map(
    (token) => `${token.ac} ${token.name} reads nowhere`,
  );
  assert.deepEqual(
    overDeleted,
    [],
    `these names survive this removal — the deletion went one name too far:\n${overDeleted.join("\n")}`,
  );
});
