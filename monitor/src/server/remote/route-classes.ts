// Route classes for the remote listener: the security reviewer's table, keyed by method and Fastify route path.
// Data, not logic → a class changes only with a new reviewer sign-off (the test recomputes the latest sign-off digest).

import { createHash } from "node:crypto";

/**
 * page = reachable from a registered device · agent = local sessions, hooks, scripts · remote-admin = Mac page only ·
 * remote-pre-auth = remote listener, no registered device · remote-device = remote listener, acts on the caller or reduces access ·
 * remote-cli = loopback only, the glass-atrium CLI (fixed header, no browser header), reduce-only.
 */
export type RouteClass = "page" | "agent" | "remote-admin" | "remote-pre-auth" | "remote-device" | "remote-cli";

export interface ReviewedRoute {
  readonly route: string;
  readonly cls: RouteClass;
  readonly reason: string;
}

export interface RouteClassSignoff {
  readonly reviewer: string;
  readonly stream: string;
  /** the reviewer's verdict CIDs this sign-off records */
  readonly cids: readonly string[];
  /** leading REVIEWED_ROUTES rows this sign-off covers */
  readonly rowCount: number;
  /** SHA-256 over the `route cls` lines of those rows, in order (getRouteClassDigest). */
  readonly sha256: string;
  /** first CID of the later sign-off that re-signed these rows → history only, even where its digest still matches the live table */
  readonly supersededBy?: string;
}

// the whole-table re-sign: class changes inside the first 94 rows broke every earlier digest
const RESIGN_CID = "2026-11-15T0140_lan-signin-routes_c18e";
// the devices row's reason re-signed in place (devices-row-resign-verdict.md): path, class and order kept → same digest
const DEVICES_RESIGN_CID = "2026-11-16T2200_lan-close_2f8b";
// row 109 appended (deploy65-route-rows-verdict.md) → the 108-row digest still verifies as its prefix
const PENDING_COUNT_CID = "2026-11-16T2025_deploy65-prep_a9e3";
// seven queue-owner rows' reasons re-signed in place (owner-rows-verdict.md): route, class and order kept → same digest
const OWNER_ROWS_CID = "2026-11-16T2215_owner-rows-verdict_e6b0";
// rows 110-115 appended (route-rows-verdict.md) → the 109-row digest still verifies as its prefix
const ONBOARDING_CID = "2026-11-17T0850_onboarding-build_3f9a";
// peers, relay, relay-signal and redact appended after row 109 of its own 113-row table, six reasons re-signed in place (route-rows-verdict.md)
// → here those four rows sit after row 115, so its 113-row digest is not a prefix of this table
const RELAY_ROWS_CID = "2026-11-17T1135_queue-mcp-2_e5f8";
// the access, setup and certificate reasons re-signed in place (route-rows-resign-verdict.md): route, class and order kept → same digest
const CLOSE_CID = "2026-11-19T0700_onboarding-close_8e2d";
// the on, trust, network-read and single html-export reasons re-signed in place (route-rows-sign-last-verdict.md): route, class and order kept → same digest
const SIGN_LAST_CID = "2026-11-19T0945_onboarding-close2_5b7c";
// the last re-sign's confirm, frame-deny and page-words points read and met (sign-unconditional verdict): no row changed
const UNCONDITIONAL_CID = "2026-11-19T1305_sign-unconditional_2a9e";
// the relay rows appended after row 115, the relay-signal and redact reasons re-signed as they stand (merged-table-verdict.md)
const MERGE_CID = "2026-11-19T1325_deploy69-prep_a6e3";
// the sign-in.js reason re-signed in place for its fragment read (steps-review-items.json → A10, A11): route, class and order kept → same digest
const FRAGMENT_READ_CID = "2026-11-19T1520_steps-finish_d9a2";
// the built sign-in.js read for the fragment read (c4-built-read verdict), read and met: no row changed
const BUILT_READ_CID = "2026-11-19T1640_steps-close_a1c7";
// the merged 119-row table signed with the fragment-read sign-in.js reason (merged-signoffs-verdict.md): no row changed
const FULL_TABLE_CID = "2026-11-19T1755_deploy70-prep_f1a8";
// the orders reason re-signed in place for the item thread (history-route-verdict.md): route, class and order kept → same digest
const ITEM_THREAD_CID = "2026-11-19T2050_queue-tidy_d81b";
// the owner-list and orders reasons re-signed in place for the relay row (relay-row-verdict.md): route, class and order kept → same digest
// same string as ITEM_THREAD_CID → the item-thread entry's supersededBy reads as its own first CID
const RELAY_ROW_CID = "2026-11-19T2050_queue-tidy_d81b";
// the changed sign-in.css re-read and the relay row's page rendering read on the merged tree (merged-signoffs-verdict.md): no row changed
const MERGED_TREE_CID = "2026-11-20T0000_deploy71-prep_c47e";
// the model-config GET and PUT reasons re-signed in place and PUT /api/model-config/agents appended as row 120 (route-sign-verdict.md) → the 119-row digest still verifies as its prefix
const MODELS_SERVER_CID = "2026-11-20T1030_models-server_9c2e";
// PUT /api/model-config/agents re-classed agent → page in place, its reason re-signed, once the Models screen calls it (route-page-sign-verdict.md): route and order kept
const MODELS_SCREEN_CID = "2026-11-20T1255_models-screen2_7e41";
// the answer and image-upload reasons re-signed in place for images on a decision's answer (answer-routes-sign-verdict.md): route, class and order kept → same digest
const ANSWER_IMAGES_CID = "2026-11-23T1845_queue-batch2-server_6e0b";
// the GET /api/queue/items/:id reason re-signed in place for its absolute image paths (image-path-rows-verdict.md): route, class and order kept → same digest
const IMAGE_PATH_ROWS_CID = "2026-11-23T2100_queue-batch2-page_4a7c";
// GET /api/queue/owner/relays/signal removed with its route and the orders reason re-signed for its Done-part callers (route-class-verdict.md) → the 120-row digest is history
const SIGNAL_REMOVAL_CID = "2026-11-25T1530_qb3-server_5e2a";
// the scan-approval register, consume and owner-read rows appended after row 119 (route-class-verdict.md, parts A and B) → the 119-row digest still verifies as its prefix
const SCAN_APPROVAL_CID = "2026-11-26T1135_sa-verdict-a_1c7e";
const SCAN_APPROVAL_B_CID = "2026-11-26T1135_sa-verdict-b_9a02";
// five queue reasons re-signed in place for the scan-approval facts, caps and link removal (q-signoff.md): route, class and order kept → same digest
const SCAN_REASONS_CID = "2026-11-27T0140_q-signoff_9b2d";
// the POST /api/queue/items, POST /api/queue/pending and POST /api/queue/pending/count reasons re-signed in place for the sweep's withdrawal and its notice
// (sr4-ruling.md, which carries its run id, no CID, and its sign-off): route, class and order kept → same digest
const GONE_WITHDRAWAL_CID = "wf_1d900d44-32f";
// the off overtaking a pending close or open (C5); the SR-6b ruling carries no CID or run id → its ruling id
const LISTENER_OFF_RULING = "SR-6b";
// the owner order send key (SR-8): replay answer, 409 on other content, one row per key
const ORDER_SEND_KEY_RULING = "SR-8";
// the queue input box on every open report and decision, a secret-approval item code-only (SR-9)
const INPUT_ALWAYS_RULING = "SR-9";
// session images on reports and decisions: the attachments row appended, nine queue reasons re-signed (SR-11, run wf_d9c36db6-ee2)
const SESSION_IMAGES_RULING = "SR-11";
// PATCH /api/clauded-docs/:id/move-group and POST /api/improvement/:id/restore removed with their routes, which nothing called (review row F3) → rows 41 and 67 of the 123-row table are gone,
// so the 123-row digest and every digest before it is history; this id names the read of the whole change that the sign-off rests on
const UNCALLED_REMOVAL_CID = "2026-12-22T0702_f3-whole-read_cc74";
// the GET /api/model-config and PUT /api/model-config/agents reasons re-signed in place for an agent's effort level: route, class and order kept → same digest
const AGENT_EFFORT_CID = "2026-12-23T1835_effort-s4s5_e2b8";
// the GET and PUT /api/model-config and PUT /api/model-config/agents reasons re-signed in place for the child process that names the updater's state folder: route, class and order kept → same digest
const AGENT_EFFORT_CHILD_CID = "2026-12-23T2340_effort-child-sec_8b27";
// POST /api/queue/owner/items/:id/remove and POST /api/queue/owner/items/:id/send-on appended after row 121 and eight queue reasons re-signed in place for them → the 121-row digest still verifies as its prefix
const OWNER_ACTS_CID = "2026-12-24T0933_queue-acts-s8_c27e";
// the POST /api/queue/relay reason re-signed in place for the hop count of an answer, the refusal record and the reply: route, class and order kept → same digest
const RELAY_ANSWER_CID = "2026-12-24T2140_relay-hop-build_3f8a";
// six queue reasons re-signed in place for an item offered again after a missed delivery: route, class and order kept → same digest
const REOFFER_CID = "2026-12-25T0712_queue-reoffer_5c1f";
// the POST /api/queue/relay reason re-signed in place for its hourly limits and its hop bound: route, class and order kept → same digest
const RELAY_LIMITS_CID = "2026-12-25T1625_relay-raise_b3e8";
// the two permission-prompt rows appended after row 123 → the 123-row digest still verifies as its prefix
const PROMPT_ROWS_CID = "2026-12-26T1752_q933-notice-build_9e4d";
// eight queue reasons re-signed in place for a permission prompt stored as an open report: route, class and order kept → same digest
const PROMPT_REASONS_CID = "2026-12-26T2050_q933-resign_d19e";
// the five held-call rows appended after row 125 and three owner-read reasons re-signed in place for them → the 125-row digest still verifies as its prefix
const HELD_CALLS_CID = "2026-12-27T1702_q933-sign7_bbcb";
// the waiting-line read's row appended after row 130 → the 130-row digest still verifies as its prefix
const WAITING_LINE_CID = "2026-12-29T2018_sec-l318-row_a678";
// the row of the raise of a waiting call appended after row 131 and the waiting-line read's reason re-signed in place for it → the 131-row digest still verifies as its prefix
const LINE_RAISE_CID = "2026-12-30T0316_sec-l319-row_00c9";
// the Queue page's change-stream row appended after row 132 → the 132-row digest still verifies as its prefix
const CHANGE_STREAM_CID = "2026-12-30T1242_sec-1157-row_192e";
// the POST /api/queue/pending and POST /api/queue/pending/count reasons re-signed in place for a request held open: route, class and order kept → same digest
const HELD_ASK_CID = "2026-12-30T2309_sec-1167-rows_d434";
// the POST /api/queue/owner/items/:id/resend reason re-signed in place for the lapse of the waiting mark: route, class and order kept → same digest
const WAITING_MARK_CID = "2026-12-30T2203_sec-1164-row_6ab3";
// the three browser-notification rows appended after row 125 of its own 128-row table, five reasons re-signed in place for them
// → here those three rows sit after row 133, so its 128-row digest is not a prefix of this table
const PUSH_ROWS_CID = "2026-12-27T1711_webpush-s45_3c1f";
// the joined table: the three browser-notification rows behind row 133, the GET /api/queue/owner/items/:id reason joined from its two signed texts → the 133-row digest still verifies as its prefix
const PUSH_JOIN_CID = "2026-12-31T1905_sign-l385_d3f4";
// a registered device's three notification rows appended after row 136, nine reasons re-signed in place for the subscription a device can now hold (two reads, the store and the routes)
// → the 136-row digest still verifies as its prefix
const DEVICE_PUSH_CID = "2026-12-31T2115_sec-l386_fee5";
const DEVICE_PUSH_ROUTES_CID = "2026-12-31T2341_sec-l387_583b";
// the work panel read's row appended after row 139 → the 139-row digest still verifies as its prefix
const WORK_PANEL_CID = "2027-01-02T1720_sec-l126-row_9d41";

/** Append-only history; the last entry covers the whole live table and is the one the test checks. */
export const ROUTE_CLASS_SIGNOFFS: readonly RouteClassSignoff[] = [
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S2",
    // verdict recorded in the lan-access follow-up folder → first-route-classification-verdict.md (sec-guard, build run wf_d4bb334b-c07)
    // its rows that no later verdict names → carried unchanged, same class, by every later entry, the live one included
    cids: ["2026-11-14T1420_lan-build_c5b9"],
    rowCount: 94,
    sha256: "b76036b059ce1c7e0e5f860d94c8afcc678e1b98b8212d21854a7a72d24179fc",
    supersededBy: RESIGN_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S3",
    cids: ["2026-11-14T1640_lan-route-classes_a93f"],
    rowCount: 102,
    sha256: "3d234a90e3476fabcf110784cedbfbc535753e1bde142da98578bc95dbcfc61a",
    supersededBy: RESIGN_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S3",
    cids: ["2026-11-14T2145_lan-cli-channel_5f0c"],
    rowCount: 105,
    sha256: "7801ce43f3335b0f6fe0aad59b39425b951fe49ad60116cb601f5dc66ccc9e32",
    supersededBy: RESIGN_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S6",
    // sign-in rows 106-108 and the unread rows (signin), the document writes (writes), the read rows (reads, reads-b, reads-c),
    // rows 95-105 carried unchanged (route-classes, cli-channel), rows 1-94 no later verdict names carried from the first entry
    cids: [
      RESIGN_CID,
      "2026-11-15T0215_lan-unread-writes_a2f7",
      "2026-11-15T0216_lan-unread-reads_d90b",
      "2026-11-15T0240_lan-unread-reads-b_3fa6",
      "2026-11-15T0241_lan-unread-reads-c_7b29",
      "2026-11-14T1640_lan-route-classes_a93f",
      "2026-11-14T2145_lan-cli-channel_5f0c",
    ],
    rowCount: 108,
    sha256: "781679bf68d4da01f2dc28118715f374e40e11bf6c856ee3b2b2409f672b36f8",
    supersededBy: DEVICES_RESIGN_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S6",
    // every row of the entry before it carried unchanged; the GET /api/remote/devices reason re-signed
    cids: [
      DEVICES_RESIGN_CID,
      RESIGN_CID,
      "2026-11-15T0215_lan-unread-writes_a2f7",
      "2026-11-15T0216_lan-unread-reads_d90b",
      "2026-11-15T0240_lan-unread-reads-b_3fa6",
      "2026-11-15T0241_lan-unread-reads-c_7b29",
      "2026-11-14T1640_lan-route-classes_a93f",
      "2026-11-14T2145_lan-cli-channel_5f0c",
    ],
    rowCount: 108,
    sha256: "781679bf68d4da01f2dc28118715f374e40e11bf6c856ee3b2b2409f672b36f8",
    supersededBy: PENDING_COUNT_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S6",
    // every row of the entry before it carried unchanged; POST /api/queue/pending/count appended, the POST /api/queue/pending reason re-signed
    cids: [
      PENDING_COUNT_CID,
      DEVICES_RESIGN_CID,
      RESIGN_CID,
      "2026-11-15T0215_lan-unread-writes_a2f7",
      "2026-11-15T0216_lan-unread-reads_d90b",
      "2026-11-15T0240_lan-unread-reads-b_3fa6",
      "2026-11-15T0241_lan-unread-reads-c_7b29",
      "2026-11-14T1640_lan-route-classes_a93f",
      "2026-11-14T2145_lan-cli-channel_5f0c",
    ],
    rowCount: 109,
    sha256: "e3287f49fab0043a549327d6f83955c559bbcb8a5d4636b6c264c1705ee1ba0a",
    supersededBy: OWNER_ROWS_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S6",
    // every row of the entry before it carried unchanged; seven queue-owner reasons re-signed
    // conditions of this sign-off — a change that breaks one needs a new sign-off:
    // C1 resume spawn argv-only, the registry row the sole source of session id, cwd and config dir → no item or answer text in the resume payload, argv or child env
    // C2 a mutation refused (503 audit_unavailable) when its audit intent cannot be written; no pruning of remote audit rows for these routes before the queue provenance columns land
    // C3 these reads disclose absolute local paths and answer text to a registered device → accepted (queue items 145, 186), stated in the reasons
    cids: [
      OWNER_ROWS_CID,
      PENDING_COUNT_CID,
      DEVICES_RESIGN_CID,
      RESIGN_CID,
      "2026-11-15T0215_lan-unread-writes_a2f7",
      "2026-11-15T0216_lan-unread-reads_d90b",
      "2026-11-15T0240_lan-unread-reads-b_3fa6",
      "2026-11-15T0241_lan-unread-reads-c_7b29",
      "2026-11-14T1640_lan-route-classes_a93f",
      "2026-11-14T2145_lan-cli-channel_5f0c",
    ],
    rowCount: 109,
    sha256: "e3287f49fab0043a549327d6f83955c559bbcb8a5d4636b6c264c1705ee1ba0a",
    supersededBy: ONBOARDING_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S6",
    // every row of the entry before it carried unchanged, C1-C3 included; peers, relay, relay-signal and redact appended; six queue reasons re-signed
    // conditions of this sign-off — a change that breaks one needs a new sign-off:
    // R1 the session-only guard counts Origin, Referer, any Sec-Fetch header and Cookie; a refused peers or relay request runs no handler query, no scan, stores no relay row
    // R2 the signal and redact rows are page on the plan's word that the Queue page calls both → no remote access for a build without those call sites; a dropped one is re-classed agent
    // R3 the redaction audit row names the relay id; an accepted relay's audit row holds no relay text; after a redaction the text is in no table
    // R4 the updated_at a redaction bumps is read by no delivery deadline, lapse clock or sweep rule for a relay
    // R5 the page shows relay text and the self-declared name as text only, never markup, and labels the name self-declared
    cids: [
      RELAY_ROWS_CID,
      OWNER_ROWS_CID,
      PENDING_COUNT_CID,
      DEVICES_RESIGN_CID,
      RESIGN_CID,
      "2026-11-15T0215_lan-unread-writes_a2f7",
      "2026-11-15T0216_lan-unread-reads_d90b",
      "2026-11-15T0240_lan-unread-reads-b_3fa6",
      "2026-11-15T0241_lan-unread-reads-c_7b29",
      "2026-11-14T1640_lan-route-classes_a93f",
      "2026-11-14T2145_lan-cli-channel_5f0c",
    ],
    rowCount: 113,
    sha256: "795839947a232258b4eef1ddda2792ab252f8b300c7e63ba416af17b849924c4",
    supersededBy: MERGE_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S4",
    // every row of the owner-rows entry carried unchanged; the Mac page's access, setup and certificate rows 110-115 appended;
    // the registration and devices GET reasons re-signed, the devices DELETE and revoke-all rows re-signed byte-identical
    // its conditions C1-C8 → stated as they now stand on the entry after it
    cids: [
      ONBOARDING_CID,
      OWNER_ROWS_CID,
      PENDING_COUNT_CID,
      DEVICES_RESIGN_CID,
      RESIGN_CID,
      "2026-11-15T0215_lan-unread-writes_a2f7",
      "2026-11-15T0216_lan-unread-reads_d90b",
      "2026-11-15T0240_lan-unread-reads-b_3fa6",
      "2026-11-15T0241_lan-unread-reads-c_7b29",
      "2026-11-14T1640_lan-route-classes_a93f",
      "2026-11-14T2145_lan-cli-channel_5f0c",
    ],
    rowCount: 115,
    sha256: "7d37fe46bdd516c51cc2a9c1e0083619ff326af0e69e7c322d90fc0addade351",
    supersededBy: CLOSE_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S7",
    // every row of the entry before it carried unchanged; the on, off, trust, setup and certificate reasons re-signed,
    // the network read and devices GET reasons re-signed byte-identical
    // conditions of this sign-off — a change that breaks one needs a new sign-off:
    // C1 met: scripts/remote-access-set.sh → main (on and off the act alone, trust the three identity fields), set_trust (trusted list only); lib/ga-remote.sh → ga_remote_create_ca (an existing CA kept), ga_remote_set_config (temp file then rename), ga_remote_main (no dispatch or help entry); controller.ts → turnOff; network.ts → isTrustedNetwork, getNetworkIdentity, getNetworkLink; gate.ts → admitDevice, recordEvent, getRoutePayload; app.ts → Host hook, registerRequestGuards, one registerRemoteAdminRoutes call
    // C2 open: the page's confirm (focus on Cancel, router address shown) unread; the page to call the network read only when a confirm opens
    // C3 open: remote-access.jsx → PAGE_HEADERS_RA on its one fetch helper; every Mac page call going through that helper unconfirmed
    // C4 open: sign-in rows 106-108 re-read when their files change: sign-in.html (meta CSP byte-identical, links only /sign-in.css and /sign-in.js, no new URL-carrying element, inline script or handler, words naming no feature, device, count or Mac name), sign-in.js (the form's script only, no new request target, server text set as text, no query or fragment read, no stored code), sign-in.css when changed (no url() or @import), the fixed three-file list; a failure needs a new line
    // C5 met: admin-routes.ts → getWithin bounds the off's request row, revoke and close; a persist that did not write → start.ts → setDeviceOff; residual: RemoteAccessSwitch.#apply awaits the old listener's close and the open unbounded inside the act queue → an off queued behind a widening act waits on them
    // C6 met: admin-routes.ts → getCertificate refuses anything but exactly one CA certificate and serves it re-encoded (PEM_CERTIFICATE)
    // C7 met: set_trust takes the shown network in fixed argv positions, format-checked (is_network_identity), exits 10 writing nothing on a differing read → start.ts → runAccessStep, ACCESS_STEP_OUTCOME
    // C8 met for the on's request row and a thrown act's error outcome row (admin-routes.ts → WIDENING_REQUEST_PAYLOAD, widenAccess); open: the page's words for a timed-out on (write_failed) to say the state is unknown until restart
    cids: [
      CLOSE_CID,
      ONBOARDING_CID,
      OWNER_ROWS_CID,
      PENDING_COUNT_CID,
      DEVICES_RESIGN_CID,
      RESIGN_CID,
      "2026-11-15T0215_lan-unread-writes_a2f7",
      "2026-11-15T0216_lan-unread-reads_d90b",
      "2026-11-15T0240_lan-unread-reads-b_3fa6",
      "2026-11-15T0241_lan-unread-reads-c_7b29",
      "2026-11-14T1640_lan-route-classes_a93f",
      "2026-11-14T2145_lan-cli-channel_5f0c",
    ],
    rowCount: 115,
    sha256: "7d37fe46bdd516c51cc2a9c1e0083619ff326af0e69e7c322d90fc0addade351",
    supersededBy: SIGN_LAST_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S7",
    // every row of the entry before it carried unchanged; the on, trust, network read and single html-export reasons re-signed
    // conditions of this sign-off — a change that breaks one needs a new sign-off:
    // C1 met: start.ts → runAccessStep fixed binary, fixed argv, no request value; scripts/remote-access-set.sh carried from the entry before
    // C2 met: remote-access.jsx → onWiden the one caller of readConfirmNetworkRA (a confirm opening); a first read lands only on a page with no confirm, a re-read only in its own act's; Turn off and Remove all held while a read runs; ConfirmRA focuses Cancel at mount, WidenConfirmRA keyed on the confirm value → a re-read's network remounts it; onWiden's guard while a check runs and the key read and met (2026-11-19T1305_sign-unconditional_2a9e)
    // C3 met: remote-access.jsx → requestRA the one fetch, PAGE_HEADERS_RA, no body; every Mac page call through it, the certificate a blob, never a plain link
    // C4 met: sign-in.html meta policy (default-src none; script, style, connect, form-action self; base-uri none), no inline script or style, no-referrer; sign-in.js one same-origin JSON POST to /api/remote/register, text through textContent only, fixed redirect to /; sign-in.css no url() or import; rows 106-108 signed for these facts only; frame-deny headers reach the page: response-headers.ts → FRAME_DENY_HEADERS applied in app.ts → registerSurface and remote/gate.ts → setRemoteHeaders (the remote root's onSend), the three files served by exact routes on that root (routes.ts → registerSignInFiles), read and met (2026-11-19T1305_sign-unconditional_2a9e)
    // C5 met: start.ts → RemoteAccessSwitch.#apply bounds the old listener's close and the new one's open through getWithin (5 s), #openWithin closes a late listener
    // C6 met: admin-routes.ts → getCertificate refuses anything but exactly one CA certificate, serves it re-encoded
    // C7 met: set_trust takes the shown network in fixed argv positions, format-checked, writes nothing on a differing read
    // C8 met: admin-routes.ts → widenAccess request row and a thrown act's error outcome row; page words (remote-access.jsx → getWidenErrorTextRA): act_failed, write_failed, env_not_rendered → state unknown, start_failed → applies at the next restart; after either the confirm closes and the page rereads, the words kept until a later act completes; read and met (2026-11-19T1305_sign-unconditional_2a9e)
    // confirm binding: start.ts → getConfirmFacts one-use value over 16 random bytes, #takeShown deletes before the freshness test; admin-routes.ts → runWideningAct one string header only
    // access marker: lib/ga-remote.sh → ga_remote_enable writes config first, then _ga_remote_set_access_on by temp file and rename
    cids: [
      SIGN_LAST_CID,
      CLOSE_CID,
      ONBOARDING_CID,
      OWNER_ROWS_CID,
      PENDING_COUNT_CID,
      DEVICES_RESIGN_CID,
      RESIGN_CID,
      "2026-11-15T0215_lan-unread-writes_a2f7",
      "2026-11-15T0216_lan-unread-reads_d90b",
      "2026-11-15T0240_lan-unread-reads-b_3fa6",
      "2026-11-15T0241_lan-unread-reads-c_7b29",
      "2026-11-14T1640_lan-route-classes_a93f",
      "2026-11-14T2145_lan-cli-channel_5f0c",
    ],
    rowCount: 115,
    sha256: "7d37fe46bdd516c51cc2a9c1e0083619ff326af0e69e7c322d90fc0addade351",
    supersededBy: MERGE_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S7",
    // rows 1-115 carried from the entry before it: route, class and order unchanged (its digest verifies as this table's prefix);
    // rows 116-119 the relay entry's rows 110-113, same classes (agent, agent, page, page)
    // reasons: 74, 75, 82, 83, 85, 94, 116 and 117 the relay verdict's signed texts; 118 and 119 re-signed as they stand
    // conditions of this sign-off — a change that breaks one needs a new sign-off:
    // owner-rows C1-C3 carried
    // C1-C8 of the entry before it met: C2, C4 and C8 read and met by the unconditional verdict; C4's frame-deny header use re-read: app.ts → registerSurface, remote/gate.ts → setRemoteHeaders; the page files not re-read in this table
    // R1 counting met: request-guards.ts → hasBrowserSignal (Origin, Referer, Cookie, any sec-fetch- header); wiring on the tests' word, not read by the reviewer:
    // routes/queue.ts → refuseBrowserRequest, the route onRequest of peers and relay; on buildApp for both, a loopback Origin on another port → 403, no handler query, scan or relay row;
    // header-less JSON passes, a same-origin form → 415, a foreign Origin → 403; source: queue MCP security verdicts 2026-11-16T2215_queue-mcp-sec_7a4c and 2026-11-16T2330_queue-mcp-sec-delta_1e9d (condition 8)
    // R2 met for call sites: queue.jsx → useRelaySignalQ, putRelayRedactionQ
    // R3, R4, R5 carried, not re-read
    // session-route callers send JSON: the ops library, the JSON-RPC adapter and the CLI post through queue-ops.sh → queue_call_monitor → queue_send, JSON content type with every body
    // reachability (remote/gate.ts → admitDevice): peers and relay never reachable remotely (401 without a device, 403 route_not_available with one);
    // the relay signal and redact reachable by a registered device behind page origin, the CSRF header, the mutation limit and the audit intent row
    cids: [
      MERGE_CID,
      UNCONDITIONAL_CID,
      SIGN_LAST_CID,
      RELAY_ROWS_CID,
      CLOSE_CID,
      ONBOARDING_CID,
      OWNER_ROWS_CID,
      PENDING_COUNT_CID,
      DEVICES_RESIGN_CID,
      RESIGN_CID,
      "2026-11-15T0215_lan-unread-writes_a2f7",
      "2026-11-15T0216_lan-unread-reads_d90b",
      "2026-11-15T0240_lan-unread-reads-b_3fa6",
      "2026-11-15T0241_lan-unread-reads-c_7b29",
      "2026-11-14T1640_lan-route-classes_a93f",
      "2026-11-14T2145_lan-cli-channel_5f0c",
    ],
    rowCount: 119,
    sha256: "2cc9a6d9344907ac72b66d563d028258452a6c2b9a857ed00893d131a3dbc8a6",
    supersededBy: FRAGMENT_READ_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S7",
    // every row of the entry before it carried unchanged; the sign-in.js reason re-signed
    // conditions of this sign-off — a change that breaks one needs a new sign-off:
    // C1-C3 and C5-C8 carried from the entry before
    // C4 met: sign-in.js fragment read, built file read (2026-11-19T1640_steps-close_a1c7) — sign-in.js → readFragment the one address read, location.hash only, at load and on hashchange; history.replaceState(null, "", FRAGMENT.PAGE_PATH) before the value is tested, valid or not; isCode keeps exactly CODE.LENGTH symbols of CODE.ALPHABET after the fixed "#code=", no decoding (equal to registration-code.ts → REGISTRATION_CODE as read, bound by remote-sign-in.e2e), otherwise dropped silently; set as fields.code.value only; no storage, cookie, title, log, timer or history state; send the one same-origin JSON POST to REGISTER_URL, from the form's submit alone, an empty code or name stopped before it; register clears the code field on REFUSALS.registration_refused; showLead writes one of two fixed LEAD texts, every text through textContent, fixed redirect to /; remote-access.jsx → CodeViewRA gives QrCodeRA the address + SIGN_IN_RA + code only while a code is open; routes.ts → register and gate.ts → recordEvent pass actor, action kind, result, method, route and the new device's id only, no log line or audit row takes the body; sign-in.html and sign-in.css byte-unchanged (diff relayed, sign-in.html read), their rows carried; residual: the test rows read, not run by the reviewer; the audit writer's own file and the listener's logger options unread; a change to any of the three sign-in files needs a new read
    cids: [
      FRAGMENT_READ_CID,
      SIGN_LAST_CID,
      CLOSE_CID,
      ONBOARDING_CID,
      OWNER_ROWS_CID,
      PENDING_COUNT_CID,
      DEVICES_RESIGN_CID,
      RESIGN_CID,
      "2026-11-15T0215_lan-unread-writes_a2f7",
      "2026-11-15T0216_lan-unread-reads_d90b",
      "2026-11-15T0240_lan-unread-reads-b_3fa6",
      "2026-11-15T0241_lan-unread-reads-c_7b29",
      "2026-11-14T1640_lan-route-classes_a93f",
      "2026-11-14T2145_lan-cli-channel_5f0c",
    ],
    rowCount: 115,
    sha256: "7d37fe46bdd516c51cc2a9c1e0083619ff326af0e69e7c322d90fc0addade351",
    supersededBy: FULL_TABLE_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S7",
    // rows 1-115: route, class and order as the fragment-read entry signed them (its 115-row digest verifies as this table's prefix);
    // rows 116-119 as the merge entry signed them (agent, agent, page, page)
    // reasons: row 107 the fragment-read verdict's A10 text; every other reason as the merge entry states it
    // the fragment-read entry's "entry before it" is the SIGN_LAST_CID entry, a 115-row table → it never covered rows 116-119 or R1-R5, which come from the merge entry
    // conditions of this sign-off — a change that breaks one needs a new sign-off:
    // owner-rows C1-C3 carried
    // C1-C3 and C5-C8 met, carried from the SIGN_LAST_CID entry and the unconditional verdict
    // C4 met as the fragment-read entry's line states it, replacing the merge entry's C4 (sign-in.js signed for one POST, textContent and the fixed redirect only);
    // residual: the test rows read, not run, their run's output not shown to the reviewer; the audit writer's own file and the listener's logger options unread;
    // what a phone browser or scanner keeps of a scanned address unverified on a device; the built file read in the branch worktree, in the merged tree only searched;
    // a change to any of the three sign-in files needs a new read
    // R1 counting met, carried: request-guards.ts → hasBrowserSignal (Origin, Referer, Cookie, any sec-fetch- header); wiring seen by search: routes/queue.ts → refuseBrowserRequest
    // calls hasBrowserSignal on the request headers and passes a request without one, SESSION_ONLY_ROUTE_OPTIONS sets it as the route onRequest;
    // on the tests' word, not read by the reviewer: POST /api/queue/peers and POST /api/queue/relay registered with SESSION_ONLY_ROUTE_OPTIONS, the 403 reply itself,
    // a loopback Origin on another port → 403 with no handler query, scan or relay row, header-less JSON passes, a same-origin form → 415, a foreign Origin → 403
    // R2 met for call sites: queue.jsx → useRelaySignalQ, putRelayRedactionQ
    // R3, R4, R5 carried, not re-read
    // session-route callers send JSON on the developer's check, not read by the reviewer: the ops library, the JSON-RPC adapter and the CLI post through
    // queue-ops.sh → queue_call_monitor → queue_send, JSON content type with every body
    // reachability (remote/gate.ts → admitDevice), carried, not re-read: peers and relay never reachable remotely (401 without a device, 403 route_not_available with one);
    // the relay signal and redact reachable by a registered device behind page origin, the CSRF header, the mutation limit and the audit intent row
    cids: [
      FULL_TABLE_CID,
      FRAGMENT_READ_CID,
      BUILT_READ_CID,
      MERGE_CID,
      UNCONDITIONAL_CID,
      SIGN_LAST_CID,
      RELAY_ROWS_CID,
      CLOSE_CID,
      ONBOARDING_CID,
      OWNER_ROWS_CID,
      PENDING_COUNT_CID,
      DEVICES_RESIGN_CID,
      RESIGN_CID,
      "2026-11-15T0215_lan-unread-writes_a2f7",
      "2026-11-15T0216_lan-unread-reads_d90b",
      "2026-11-15T0240_lan-unread-reads-b_3fa6",
      "2026-11-15T0241_lan-unread-reads-c_7b29",
      "2026-11-14T1640_lan-route-classes_a93f",
      "2026-11-14T2145_lan-cli-channel_5f0c",
    ],
    rowCount: 119,
    sha256: "2cc9a6d9344907ac72b66d563d028258452a6c2b9a857ed00893d131a3dbc8a6",
    supersededBy: ITEM_THREAD_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S2",
    // every row of the entry before it carried unchanged, its conditions included; the GET /api/queue/owner/orders reason re-signed for the item thread
    // the order and relay clauses carried from the earlier sign-offs, except the sender directory tail, read in owner-views.ts → toRelaySender
    // conditions of this sign-off — a change that breaks one needs a new sign-off:
    // C1 the item thread keeps owner-views.ts → NOT_PROBE_ITEM_FILTER
    // C2 schemas.ts → ORDER_PAGE_LIMIT.MAX stays at most 100; no decision or report write sets a send id (only owner-sessions.ts → createMessages and relay.ts make one)
    // C3 the item thread returns the view built by owner-views.ts → toView, shared with the owner list → a field added for this thread only needs a new sign-off
    // C4 the route writes nothing
    cids: [
      ITEM_THREAD_CID,
      FULL_TABLE_CID,
      FRAGMENT_READ_CID,
      BUILT_READ_CID,
      MERGE_CID,
      UNCONDITIONAL_CID,
      SIGN_LAST_CID,
      RELAY_ROWS_CID,
      CLOSE_CID,
      ONBOARDING_CID,
      OWNER_ROWS_CID,
      PENDING_COUNT_CID,
      DEVICES_RESIGN_CID,
      RESIGN_CID,
      "2026-11-15T0215_lan-unread-writes_a2f7",
      "2026-11-15T0216_lan-unread-reads_d90b",
      "2026-11-15T0240_lan-unread-reads-b_3fa6",
      "2026-11-15T0241_lan-unread-reads-c_7b29",
      "2026-11-14T1640_lan-route-classes_a93f",
      "2026-11-14T2145_lan-cli-channel_5f0c",
    ],
    rowCount: 119,
    sha256: "2cc9a6d9344907ac72b66d563d028258452a6c2b9a857ed00893d131a3dbc8a6",
    supersededBy: RELAY_ROW_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S2",
    // every row of the entry before it carried unchanged in route, class and order; C1-C4 of the item-thread entry carried
    // the GET /api/queue/owner/items reason re-signed for the relay row; the GET /api/queue/owner/orders reason re-signed for the probe filter on every thread (narrowing only)
    // read at this sign-off: owner-views.ts → getOwnerItems, toView, getRelayFacts, toRelaySender, toSessionView, getOrderCopyRows; relay.ts whole; registry.ts → TERMINAL
    // conditions of this sign-off — a change that breaks one needs a new sign-off:
    // Q1 getOwnerItems keeps relayRedactedAt: null and session: { isProbe: false }
    // Q2 the list returns the view built by toView, shared with the relay thread, and that view carries no transcript path → a relay field added for the list only needs a new sign-off
    // Q3 the orders route stays class page and its relay thread keeps returning every relay to a non-probe recipient in every state → narrowing it voids the "nothing the thread does not return" clause
    // Q4 open, not read: the page script's open-list rendering of a relay row (peer-written text, self-declared name) against R5 (text only, never markup, name labelled self-declared)
    // carried, not re-read: the route handler and query schema (limit 1-200, the installed CLI path), remote/gate.ts (same reader for both page rows), commits f18c790e, 54c7aacf, 25bc6c2e and the builder's before-state claim
    cids: [
      RELAY_ROW_CID,
      ITEM_THREAD_CID,
      FULL_TABLE_CID,
      FRAGMENT_READ_CID,
      BUILT_READ_CID,
      MERGE_CID,
      UNCONDITIONAL_CID,
      SIGN_LAST_CID,
      RELAY_ROWS_CID,
      CLOSE_CID,
      ONBOARDING_CID,
      OWNER_ROWS_CID,
      PENDING_COUNT_CID,
      DEVICES_RESIGN_CID,
      RESIGN_CID,
      "2026-11-15T0215_lan-unread-writes_a2f7",
      "2026-11-15T0216_lan-unread-reads_d90b",
      "2026-11-15T0240_lan-unread-reads-b_3fa6",
      "2026-11-15T0241_lan-unread-reads-c_7b29",
      "2026-11-14T1640_lan-route-classes_a93f",
      "2026-11-14T2145_lan-cli-channel_5f0c",
    ],
    rowCount: 119,
    sha256: "2cc9a6d9344907ac72b66d563d028258452a6c2b9a857ed00893d131a3dbc8a6",
    supersededBy: MERGED_TREE_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S2",
    // every row of the entry before it carried unchanged in route, class, order and reason; its conditions carried, Q1-Q3 included
    // conditions of this sign-off — a change that breaks one needs a new sign-off:
    // C4 re-read for sign-in.css as changed, read whole in the merged tree: against the live source one declaration added, `.section-label` → `margin: 0`;
    // no url(), @import, @font-face, image or content value, fonts by family name only; display flex or inline-flex only;
    // no visibility, position, transform, clip, overflow, order, z-index, pointer-events or text-indent rule; the one opacity 0.5 on a disabled or aria-disabled `.btn`;
    // `.sign-in-status` a reserved line, `.is-error` changes colour only; the added declaration matches the Connection warning heading alone, below the form
    // → the code field, the device-name field and the refusal line neither hidden nor moved;
    // sign-in.html and sign-in.js read whole in the merged tree, as the FULL_TABLE_CID entry's C4 line states them; their byte-equality to the live source
    // (equal blob ids at 5b6f52ea and ad902e57, merge-record.md) not shown to the reviewer; a change to any of the three sign-in files needs a new read
    // Q4 met at integration/deploy-71, as read in monitor/public/src/screens/queue.jsx: the relay row (name column and its tooltip, title cell when the name column is left out, aria-label),
    // the sheet head (LetterheadQ), the sheet title and the From line (RelayWhoQ) all name the sender through getSenderLabelQ:
    // a self-given name reads `<name> (self-named)`, an unnamed sender reads its id prefix unmarked;
    // the sheet's text is one text node through OrderBubbleQ isPlain with nothing parsed; queue.jsx contains no innerHTML or dangerouslySetInnerHTML;
    // a redacted relay shows the redaction line and never its stored title; read-only: no test run, commits 236888b2 and a7d0925a not checked
    // residual, not blocking: the sheet's "What <name> wrote" and "<name>'s message" sentences and RelayHopLineQ use the bare name from getSenderNameQ
    cids: [
      MERGED_TREE_CID,
      RELAY_ROW_CID,
      ITEM_THREAD_CID,
      FULL_TABLE_CID,
      FRAGMENT_READ_CID,
      BUILT_READ_CID,
      MERGE_CID,
      UNCONDITIONAL_CID,
      SIGN_LAST_CID,
      RELAY_ROWS_CID,
      CLOSE_CID,
      ONBOARDING_CID,
      OWNER_ROWS_CID,
      PENDING_COUNT_CID,
      DEVICES_RESIGN_CID,
      RESIGN_CID,
      "2026-11-15T0215_lan-unread-writes_a2f7",
      "2026-11-15T0216_lan-unread-reads_d90b",
      "2026-11-15T0240_lan-unread-reads-b_3fa6",
      "2026-11-15T0241_lan-unread-reads-c_7b29",
      "2026-11-14T1640_lan-route-classes_a93f",
      "2026-11-14T2145_lan-cli-channel_5f0c",
    ],
    rowCount: 119,
    sha256: "2cc9a6d9344907ac72b66d563d028258452a6c2b9a857ed00893d131a3dbc8a6",
    supersededBy: MODELS_SERVER_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S4",
    // every earlier row carried unchanged; the GET and PUT /api/model-config reasons re-signed in place (route, class and order kept, so the earlier digest still verifies as a prefix);
    // PUT /api/model-config/agents appended, class agent: the reviewer's limit on that row (page only once the Models screen calls it) applied — no call site in public/ at this sign-off
    // conditions of this sign-off — a later change that breaks one needs a new sign-off:
    // M1 a request name only selects an entry of the server's own folder list, only a listed file name reaches a path, and the realpath is re-checked directly inside the agents folder at write time
    // M2 a model, when sent, is 'inherit' or an exact pricing-roster member and an empty roster refuses the whole request; an effort, when sent, is one of the five fixed levels or 'release', and an effort-only request passes without the roster
    // M3 the body schema stays strict at both levels and takes a model, an effort or both, each name carrying the page's value of exactly the fields sent;
    // the write changes at most one model line and one effort line, only those the request names, in one write per file with the before/after comparison and the re-read before the rename,
    // two lines of a key the request names refuse, a pin or level differing from the one the page showed is left;
    // the stored release copy is used only at the installed manifest's hash: 'release', or a level equal to that copy's, puts back the copy's own line, and any other level is written as a plain effort line;
    // 'release' removes the line where the release ships none or the manifest does not list the file, and refuses otherwise
    // M4 the route stays in AWAITED_INTENT_ROUTES and the remote gate keeps its awaited intent, no row means the handler never runs, and the row target carries names, cut pins, effort levels (one of the five, 'unknown', 'release' or null, never the file's own text), status and the signal, never the body
    // M5 the route keeps its own window limit and page-origin hook and the remote gate keeps page origin plus CSRF and the device mutation limit ahead of it
    // M6 the daemon-apply lock refusal, the name cap and the in-flight refusal stay
    // M7 PUT /api/model-config writes no agent file and no other route writes an agent model or effort line; the one exception, for the effort line only, is the update job POST /api/dashboard/update starts outside the server:
    // it keeps every model line a file has and no shipped agent file carries one; it keeps an effort line that differs from the stored release copy's or has no copy to compare with,
    // and takes what the release ships in every other case, a missing line included
    // M8 the GET returns no path and no body text, the description stays cut and the pin stays cut to the id pattern; each effort level, the file's and the release's, is one of the five levels, 'unknown' or null, never the file's own text,
    // and a release copy is found through the listed file name only and counts only at the installed manifest's hash
    cids: [MODELS_SERVER_CID],
    rowCount: 120,
    sha256: "38fd87db9eea6512dbedfc059638dfa49224b5632aa0fd6214b77b8a18a7547f",
    supersededBy: MODELS_SCREEN_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S4",
    // every earlier row carried unchanged in route, class and order, so the 119-row digest still verifies as a prefix;
    // row 120 PUT /api/model-config/agents re-classed agent → page with its reason re-signed, on the page call site read in public/src/screens/model-config.jsx
    // (putAgentPinsMC, getAgentApplyBodyMC, Apply press only); the call goes through the remote page's fetch wrapper (ui.jsx → installRemoteFetch), which sets the CSRF header on every same-origin mutation, as for the Save PUT
    // 'kept page by owner decision' carried by reference to the signed 'PUT /api/model-config' and 'POST /api/improvement/:id/approve' rows — the owner's words not read by the reviewer
    // M1-M8 of the entry before it carried unchanged; added conditions — a later change that breaks one needs a new sign-off:
    // M9 the page sends the Apply only on an explicit press, with exactly the chosen model, the chosen effort or both plus agents[name, expected_pin beside a model, expected_effort beside an effort], a field left as is never sent, never from a load, an effect or a timer
    // M10 the screen renders file names, role lines, pins, effort levels (the file's and the release's) and reasons from the GET and the PUT answer as text only
    // M11 the limit and the in-flight refusal stay shared by both listeners
    // accepted residuals: R1 the daemon-apply lock is tested once as the apply starts, not per file;
    // R2 each agent's old and new pin and effort level reach the audit row only on the close, which is best-effort, so a failed close leaves an intent row naming no file
    cids: [MODELS_SCREEN_CID],
    rowCount: 120,
    sha256: "d1fd15c26c6a43165056170d9c596c7bd6ec930f1b2b60340bdd484469829db4",
    supersededBy: ANSWER_IMAGES_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S2",
    // every earlier row carried unchanged in route, class and order, so the 120-row digest of the entry before it still verifies;
    // the POST /api/queue/owner/items/:id/answer and POST /api/queue/owner/images reasons re-signed in place;
    // the GET /api/queue/owner/items and GET /api/queue/owner/orders reasons carried verbatim, their image-view clauses covering a decision answer's images;
    // the POST /api/queue/pending reason carried as signed: its work function (getClaimViews over claimPendingItems) returns item and message ids and source facts only,
    // no image id or path — a linked image's absolute path reaches a session through GET /api/queue/items/:id (getItemOrThrow → getSessionImageViews)
    // conditions of this sign-off — a later change that breaks one needs a new sign-off:
    // Q1 the answer's images are taken only beside a code or text and never on a secret-approval item, at most 8 unique UUIDs of unused uploads from the last day,
    // claimed in one transaction with the answer; a failed claim or lost race records and links nothing
    // Q2 no image id, path or byte reaches the resume command, directory, environment or text
    // Q3 the delivery statement for images is composed only in scripts/lib/queue-ops.sh queue_get_provenance, gated on the attachment count alone and never on text,
    // and reached by CLI get, CLI claim and MCP claim alike (atrium-queue-mcp.sh call_claim → queue_claim_items → queue_claim_each → queue_claim_item → queue_get_item → queue_print_item_result → queue_get_provenance)
    // Q4 the clause 'what this approval covers is fixed by the item's text and the chosen option alone' stays on the approval branch only,
    // and the reference-material clause stands on every answer branch that carries images
    // Q5 C-approval-line unchanged: the approval sentence keeps its fixed line whatever the tray does
    // Q6 the upload pixel bound is checked before any write
    // Q7 the owner list and the orders thread return image views, never absolute paths
    // Q8 the image GET keeps nosniff, same-origin resource policy and the sandbox CSP
    // open until the page is built: the composer tray on an approval-class decision under the same rule as any decision, and the answered sheet showing the same images the session received
    cids: [ANSWER_IMAGES_CID],
    rowCount: 120,
    sha256: "d1fd15c26c6a43165056170d9c596c7bd6ec930f1b2b60340bdd484469829db4",
    supersededBy: IMAGE_PATH_ROWS_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S2",
    // every earlier row carried unchanged in route, class and order, so the 120-row digest of the entry before it still verifies;
    // the GET /api/queue/items/:id reason re-signed in place on its work function, read here (getItemOrThrow → getSessionImageViews), naming the absolute image paths, an answer's images among them;
    // the POST /api/queue/pending reason carried as signed, since its claim view selects item id, kind and sender only
    // Q1-Q8 of the entry before it carried unchanged; added conditions — a later change that breaks one needs a new sign-off:
    // G1 getItemOrThrow keeps the session id in its lookup and answers another session's item the same as a missing one
    // G2 the pending claim view carries no image id, path or byte
    // G3 every image path is built through the one builder that checks it stays inside the image folder
    cids: [IMAGE_PATH_ROWS_CID],
    rowCount: 120,
    sha256: "d1fd15c26c6a43165056170d9c596c7bd6ec930f1b2b60340bdd484469829db4",
    supersededBy: SIGNAL_REMOVAL_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S5",
    // row 118 GET /api/queue/owner/relays/signal removed with its route, not re-classed (R2 needs a live route to re-class); every other row carried unchanged in route, class and order, so the 115-row ACCESS_TABLE prefix still verifies and the 119-row MERGED_TABLE becomes history
    // the GET /api/queue/owner/orders reason re-signed for its Done-part callers (kind item and kind relay), its fields unchanged; Q1-Q8 and G1-G3 carried unchanged; R2 carried for the redact row only
    // conditions of this sign-off — a later change that breaks one needs a new sign-off:
    // S-a met: the signal route removed, no page source calls it, and C20 (the 24-hour signal) retired with it
    // S-b met: the orders reason names its three threads (kind order, and kind item with the profile filter and kind relay for the one Queue list's Done part)
    // S-c met: RELAY_NO_LOGIN_Q drawn in RelayBlockQ and RefusedSheetQ
    // R2 met for the redact row's call site: queue.jsx → putRelayRedactionQ, sent from useRelayRedactionQ's confirm, asked by RelayFootQ's Redact text on the relay sheet; a dropped call site re-classes the row agent
    // the redact row's own reason read: it names no caller beyond the page function, so it stands as signed
    cids: [SIGNAL_REMOVAL_CID],
    rowCount: 119,
    sha256: "a67d39760625054c89ca4100a4e50e016dc7794ddb5d9ecc97d28e27afc68719",
    supersededBy: SCAN_APPROVAL_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S5",
    // every earlier row carried unchanged in route, class and order, so the 119-row digest of the entry before it still verifies;
    // rows 120-122 appended: POST /api/queue/scan-approvals and POST /api/queue/scan-approvals/consume class agent, GET /api/queue/owner/items/:id/scan-approval class page (queue item 480)
    // reasons written as the two reads gave them: rows 120-121 with their corrected last clauses (part A 1-2), row 122 (part B 1), the POST /api/queue/items secret-approval clause (part B 2),
    // the POST /api/queue/owner/items/:id/answer residual sentence appended (part A 4); the owner-list, orders and session item-post rows signed as written (part A 3)
    // conditions of this sign-off — a later change that breaks one needs a new sign-off:
    // A1 both session routes refuse a browser signal 403 before the body is parsed and stay off the remote listener (class agent → 403 route_not_available)
    // A2 a captured line reaches no database row, log, item, URL or error reply; logs carry the request id only
    // A3 consume is POST only, reads nothing from the query string, and removes the approved request in the same synchronous step it passes
    // A4 the register schema bounds each line at the store's byte limit, so an oversized line is refused before the store
    // B1 the owner read keeps cache-control private, no-store on every reply and the page holds its reply in the sheet's state only, with no service worker
    // B2 a secret-approval post links only a pending request of the posting session with no item yet, and the item's title, body and options are server text
    // open, not blocking (part B 5): a local process can fill the 64-request machine cap for the 24 h pending life; the hook then refuses, failing closed
    cids: [SCAN_APPROVAL_CID, SCAN_APPROVAL_B_CID],
    rowCount: 122,
    sha256: "b5ddf7d330dc063e9a379869de99f0c2558e063c45a0b4517a55fa64052039dd",
    supersededBy: SCAN_REASONS_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S5",
    // every row carried unchanged in route, class and order, so the 122-row digest of the entry before it still verifies;
    // five reasons re-signed in place: GET /api/queue/owner/items and GET /api/queue/owner/orders (page), GET /api/queue/owner/items/:id (agent),
    // POST /api/queue/scan-approvals (agent) and POST /api/queue/items (agent)
    // the scan clauses of the owner-list, orders and single-item reasons equal the SR-2 ruling text (sr2-ruling.md, items 4 and 5) by exact string comparison
    // A1-A4, B1 and B2 of the entry before it stand, not re-judged by this verdict; its open condition restated below; conditions of this sign-off — a later change that breaks one needs a new sign-off:
    // C1 owner views expose only request.agent.type from the request's agent, never the request's session id, agent id, lines or hashes; a gone request yields state alone
    // C2 no route acts on a request id alone; consume carries no id, and an id already linked is refused 409
    // C3 the 8 and 64 caps count only unlinked pending requests; linked requests count only toward the 256 ceiling, which is checked both in the item transaction and at link; a cap refuses and never evicts
    // C4 a refused link removes the committed item (3 tries), and the post answers with the link error; an item that cannot be removed is logged once with its item id, request id and the db error, never a line
    // C5 approving an item whose request is gone answers 409 and records nothing
    // open, not blocking (part B 5): a local process can fill the 64-request machine cap of unlinked pending requests, re-registering each 15-minute lapse; the hook then refuses, failing closed (lapse: SECRET_REQUEST_LIMIT.UNLINKED_MS)
    cids: [SCAN_REASONS_CID],
    rowCount: 122,
    sha256: "b5ddf7d330dc063e9a379869de99f0c2558e063c45a0b4517a55fa64052039dd",
    supersededBy: GONE_WITHDRAWAL_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S5",
    // every row carried unchanged in route, class and order, so the 122-row digest of the entry before it still verifies;
    // three clauses re-signed in place, each with the signed wording, the rest of each row and every other reason as signed before:
    // one clause of the POST /api/queue/items reason (the ruling), the POST /api/queue/pending reason and one clause of the POST /api/queue/pending/count reason (the sign-off)
    // C1-C5 of the entry before it and its open condition stand, not re-judged by this verdict; conditions of this sign-off — a later change that breaks one needs a new sign-off:
    // D1 the sweep withdraws an open secret-approval item, within the pass's scope and batch cap, only when the store finds no request for its id, by one update guarded on id and status open that sets status withdrawn and the monitor's fixed reason; it never calls approve, consume or delete on the store and never writes an answer code or answer time
    // D2 the owner's answer write is guarded on status open in the same statement, so the sweep and the owner never both commit
    // D3 the session notice, the owner's Done trace and the owner's refused answer carry the ruling's fixed words and the item's own fields only: source never owner, answer code empty, and no captured line, hash, path or rule from the store
    cids: [GONE_WITHDRAWAL_CID],
    rowCount: 122,
    sha256: "b5ddf7d330dc063e9a379869de99f0c2558e063c45a0b4517a55fa64052039dd",
    supersededBy: LISTENER_OFF_RULING,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S7",
    // every row carried unchanged in route, class and order, so the 122-row digest of the entry before it still verifies; no reason re-signed
    // C5 met (SR-6b): admin-routes.ts → putAccessOff does not queue behind a pending close or open; it marks the state off, a pending open closes on landing through #openWithin, and the off answers success once the listener is not listening and the revoke is persisted, else off_incomplete at getWithin (5 s)
    cids: [LISTENER_OFF_RULING],
    rowCount: 122,
    sha256: "b5ddf7d330dc063e9a379869de99f0c2558e063c45a0b4517a55fa64052039dd",
    supersededBy: ORDER_SEND_KEY_RULING,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "SR-8",
    // every row carried unchanged in route and class, so the 122-row digest still verifies; one reason re-signed: POST /api/queue/owner/messages/send, now naming the send key
    // K1: the key lookup is unscoped by caller, which holds only while every caller of a page row is the owner's own surface; a second principal on page routes voids this sign-off
    // K2: a key match answers only with ids the same surface can already list, and only when text, recipient set and image list all match; a mismatch answers 409 with no stored content
    // K3: only the send key's unique index may route a failed insert to the replay path
    cids: [ORDER_SEND_KEY_RULING],
    rowCount: 122,
    sha256: "b5ddf7d330dc063e9a379869de99f0c2558e063c45a0b4517a55fa64052039dd",
    supersededBy: INPUT_ALWAYS_RULING,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "SR-9",
    // every row carried unchanged in route and class, so the 122-row digest still verifies; two reasons re-signed: POST /api/queue/owner/items/:id/answer (two clauses) and POST /api/queue/owner/items/:id/reply (one clause); Q1's opening re-signed
    // I1: every open report takes text, and every open decision takes a code or text with images; a secretRequestId item takes an option code only and refuses text or images with "this item takes an option code only"
    // I2: images never come alone: an answer carries a code or text, a reply carries text
    // I3: no server path reads answer text to decide an approval; a secret approval is decided by its option code alone
    // I4: the retired isFreeTextAllowed key is accepted only on a report or decision post (POST /api/queue/items); the item-body schema drops its value before the row is built, whatever the value, and a secret-approval post carrying it is refused 400
    // I4 bound: the key and its test are removed once no session registered before the SR-9 deploy is live; the tolerance must not outlive that, and the removal is a tracked owner follow-up item
    cids: [INPUT_ALWAYS_RULING],
    rowCount: 122,
    sha256: "b5ddf7d330dc063e9a379869de99f0c2558e063c45a0b4517a55fa64052039dd",
    supersededBy: SESSION_IMAGES_RULING,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "SR-11",
    // I1 Every earlier row is carried unchanged in route and class, so the 122-row SR-9 digest still verifies as a prefix, and POST /api/queue/attachments is appended as row 123, class agent.
    // I2 Nine reasons are re-signed in place: GET /api/queue/owner/images/:id, GET /api/queue/owner/items, GET /api/queue/owner/orders, POST /api/queue/items, GET /api/queue/items/:id, POST /api/queue/owner/images, POST /api/queue/owner/items/:id/answer, POST /api/queue/owner/items/:id/reply and POST /api/queue/owner/messages/send.
    // I3 An owner answer, reply or send naming a session upload gets 409 image_unavailable, the same reply as a missing id, and records and links nothing.
    // I4 A session post naming an owner upload, another session's upload, a used, a past-window or a missing id gets that same 409, creates no item and claims nothing.
    // I5 A lost claim race answers the same as a missing id and links nothing, because every claim is one guarded update inside the post's or answer's own transaction.
    // I6 The owner upload route stores uploader NULL, and the owner's 50-file and 200 MiB unclaimed pool counts NULL rows only.
    // I7 A secret-approval item takes no attachments.
    // I8 Called without the CLI, POST /api/queue/attachments answers 415 to non-image bytes, a renamed SVG or HTML page and an application/octet-stream text file, and stores nothing.
    // I9 A session upload past 8,192 pixels a side or 25,000,000 pixels in area gets 422 image_too_large before any write.
    // I10 An animated GIF, WebP or PNG past 100 frames or 100,000,000 frame-pixels, counted by a byte walk without decoding, gets 422 animation_too_large before any write.
    // I11 An APNG frame count is the larger of its acTL count and its whole fcTL chunks, and an acTL cut short or under 8 bytes, or an fcTL under 26 bytes, of zero size or outside the IHDR canvas, is refused 422 animation_too_large.
    // I12 An upload naming no registered session gets 404 unknown_session and stores nothing.
    // I13 The 17th unclaimed file or the 81st MiB for one session, the machine-wide 50 files or 200 MiB of unclaimed session uploads and the 2 GiB of kept session uploads each get their own code with no file and no row written, all checked under one lock shared with the owner's uploads.
    // I14 POST /api/queue/attachments is refused on the remote listener with 403 route_not_available and a remote.route_denied row, and a browser request gets 403 browser_request_refused.
    // I15 The upload request carries bytes, a registered session id and a one-line label only, and any other query field, a path included, gets 400 invalid_input.
    // I16 The serve route answers both dispositions with the content type from the stored sniffed type only, nosniff, Cross-Origin-Resource-Policy same-origin and exactly default-src 'none'; sandbox.
    // I17 The inline disposition names the server-made <uuid>.<ext> file, and the download disposition names the label stripped of control, format, surrogate, quote, slash, backslash and leading-dot characters with its extension forced to the sniffed type and a <uuid>.<ext> ASCII fallback, so a label x.html downloads as x.html.png.
    // I18 The serve route refuses any query parameter other than download=1.
    // I19 The page renders an image label as escaped text only and draws images only with <img>, never iframe, object, embed or raw HTML.
    // I20 GET /api/queue/items/:id returns images only on the asking session's own item, the owner's images there with their paths and the session's own uploads as id and label only, and never another session's upload or an owner upload not linked to that item.
    // I21 Session images are not scanned for secrets and keep their EXIF and text chunks in slice 1, they reach the owner's own devices only, and a strip is required before any route sends them further.
    // I22 Item titles and bodies are not scanned for secrets, backlog item G7.45 tracks that scan, and text or other non-image files are admitted only after a server-side byte scan that refuses on a hit and a new security ruling.
    // I23 The server field is attachmentIds and the CLI and MCP key is attachments, the CLI turns paths into upload ids only after its read guard, and the server takes no path.
    cids: [SESSION_IMAGES_RULING],
    rowCount: 123,
    sha256: "8d534a696c9f8e7deab83bda44593ab137ee3d64025eda6a57314d852bcbb509",
    supersededBy: UNCALLED_REMOVAL_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "F3",
    // rows 41 PATCH /api/clauded-docs/:id/move-group and 67 POST /api/improvement/:id/restore of the 123-row table removed with their routes, their handlers and the helpers only those handlers used; neither had a caller
    // every other row carried unchanged in route, class, reason and order: with the two rows put back at their places the 123-row digest and the earlier prefix digests verify again (the test rebuilds that table), so each earlier entry is history only
    // the conditions of every earlier entry stand as signed, not re-judged by this review: none names either removed row; I1 of the entry before this one holds over the table with the two rows put back, where POST /api/queue/attachments is row 123, and that row is row 121 here
    // the review ran in the session that made the change, by the criteria of agents/glass-atrium-sec-guard.md; the verdict texts went to the owner and are not kept in this repository
    // earlier reads of the change returned WARN for the reasons their texts give, and each of those reasons was corrected before the read the id names; that read took the whole change, merged with develop, with this text, and this entry was committed only after it returned PASS
    // conditions of this sign-off — a later change that breaks one needs a new sign-off:
    // U1: neither path is registered under any method, and no page source, hook, script or CLI calls either
    // U2: POST /api/improvement/:id/approve and POST /api/improvement/:id/reject keep their page-origin hook and their audit-log keys
    // U3: the group, ungroup, reorder and html-export writes stay page-only; only POST /api/clauded-docs/group points an existing document at a group, and it points the named documents at the newest of them;
    // every other write of an existing document's group link clears it (ungroup, the lone-member ungroup, and the foreign key when a group's root is deleted), and POST /api/clauded-docs sets the link only on the row it creates; no server statement updates a document's id, so the key's update cascade never writes the link
    // U4: no server route runs the update script's agent restore; the server's one direct call of that script, in the dashboard's update route, keeps its fixed argument
    cids: [UNCALLED_REMOVAL_CID],
    rowCount: 121,
    sha256: "6a69f84d14fac39fcbaec8750b6d46db02fcb2bf45df03327be4fecd294d7a33",
    supersededBy: AGENT_EFFORT_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S5",
    // every row carried unchanged in route, class and order, so the 121-row digest of the entry before it still verifies; two reasons re-signed in place: GET /api/model-config and PUT /api/model-config/agents
    // M2, M3, M4, M7, M8, M9, M10 and R2 re-signed where they stand; M1, M5, M6 and M11 carried; every other condition stands as signed, not re-judged by this verdict
    // the PUT reason, M3 and M7 in the reviewer's own words, which replaced the drafted ones; the other texts passed as drafted
    // residual: the bodies of getTextWithEdit, writeFrontmatterLines, getUnlistedWrite and getAgentPin unread by the reviewer, no test result seen
    // open, not blocking: with an unreadable manifest each GET writes one stderr line, and the GET has no window limit of its own
    cids: [AGENT_EFFORT_CID],
    rowCount: 121,
    sha256: "6a69f84d14fac39fcbaec8750b6d46db02fcb2bf45df03327be4fecd294d7a33",
    supersededBy: AGENT_EFFORT_CHILD_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S5",
    // every row carried unchanged in route, class and order, so the 121-row digest of the entry before it still verifies; three reasons re-signed in place: GET /api/model-config, PUT /api/model-config and PUT /api/model-config/agents
    // M1-M11 and R2 carried unchanged; every other condition stands as signed, not re-judged by this verdict; added condition — a later change that breaks it needs a new sign-off:
    // M12 the updater's state folder is asked of scripts/lib/apply-spine.sh under the install root by one fixed program and command with a time limit; the root comes from the server's environment only, no value from a request, a file or the database reaches the call,
    // the library and what it sources write nothing when sourced, the folder is never returned, and without an answer no release copy counts
    // accepted residuals: a changed library file under the install root runs as the server's user on a read of the Models screen, not only on an update; the daemon-apply lock is tested before the first child of an effort apply, so that child's run time adds to the gap R1 names
    // open, not blocking: the GET has no window limit of its own and overlapping reads each start a child; an unreadable manifest and a failed folder call each write one stderr line per read
    // getTextWithEdit, writeFrontmatterLines, getUnlistedWrite and getAgentPin, unread at the entry before it, read here and matching the signed texts; atomicWrite unread, no test result seen, the call's measured cost not verified
    cids: [AGENT_EFFORT_CHILD_CID],
    rowCount: 121,
    sha256: "6a69f84d14fac39fcbaec8750b6d46db02fcb2bf45df03327be4fecd294d7a33",
    supersededBy: OWNER_ACTS_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S8",
    // every earlier row carried unchanged in route, class and order, so the 121-row digest of the entry before it still verifies; rows 122-123 appended, class page: POST /api/queue/owner/items/:id/remove and POST /api/queue/owner/items/:id/send-on
    // eight reasons re-signed in place: GET /api/queue/owner/items, GET /api/queue/owner/items/:id, GET /api/queue/owner/orders, GET /api/queue/items/:id, POST /api/queue/pending, POST /api/queue/pending/count, POST /api/queue/items/:id/ack and POST /api/queue/items/:id/withdraw
    // read as built: owner-items.ts, owner-views.ts, owner-sessions.ts, delivery.ts, items.ts, images.ts, registry.ts, resume-claim.ts, sweep.ts, envelope.ts, schemas.ts, request-gate.ts, owner-session.ts, queue-owner.ts, queue-request.ts, audit-log.ts, the migration, queue-ops.sh and the page's change
    // conditions of this sign-off — a later change that breaks one needs a new sign-off:
    // W1 both routes stay page behind the page-origin hook, in neither the reduce-only nor the session-actor set; Remove takes an empty body, Send exactly one receiving session id
    // W2 canRemove and getSendOnRefusal decide each act, feed the page's flags and run again on rows read under the session locks; every write is guarded on the status read
    // W3 each act and its audit row share one transaction; the row carries ids, the former state and the signal, never text
    // W4 neither act writes a delivery, sets or clears the waiting mark or starts a process; a withdrawn item is never resumed
    // W5 a withdrawal moves the item to a new attempt, so only a delivery of its notice can ack first
    // W6 the posting session reads no answer, no owner image and no owner message text of an item the owner removed or sent on
    // W7 a sent-on item copies the question, the stored answer record and the owner's images only, names its original under a unique key, sets no send id and cannot be withdrawn by its receiver
    // W8 the receiver's lines and the resume subject are chosen from the stored link alone and name the title, body and options as another session's words
    // residual: tests read in part and not run by the reviewer; the link between an original and its copy is held by the transaction, not by a CHECK
    cids: [OWNER_ACTS_CID],
    rowCount: 123,
    sha256: "8ae04b8cff6246a5de0235ab02a7d31f3bf32ee225440b6eadde80c5e3db70d4",
    supersededBy: RELAY_ANSWER_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "W6",
    // every row carried unchanged in route, class and order, so the 123-row digest of the entry before it still verifies; one reason re-signed in place, its whole text true to the built handler word for word: POST /api/queue/relay
    // every condition of the entries before it stands as signed, not re-judged by this verdict
    // conditions of this change, C1-C7 by its own numbering, met as built:
    // C1 the lower hop counts inside the window, and naming an older relay has no effect
    // C2 the stock of received questions that can lower a hop runs out
    // C3 the already-answered check runs under the relay lock
    // C4 only a delivered item with no withdraw reason restarts the count, at its ack
    // C5 every bad naming gets one code, one body and one record shape
    // C6 SECURITY.md → Session relays states that a session can carry another text inside its one answer, on at the lower hop with no owner act
    // C7 the signed reason is true to the built handler; one session id is one sender whatever its letter case (schemas.ts → sessionId)
    // residual: the hourly refusal bound is read without a lock, so calls in flight together can leave a few extra records, never fewer; tests read and not run by the reviewer, the row's text read in the branch diff, the body of envelope.ts not re-read
    // the id is shared with an earlier read that left this row unsigned; this entry rests on the later read, which signed the text as it stands here
    cids: [RELAY_ANSWER_CID],
    rowCount: 123,
    sha256: "8ae04b8cff6246a5de0235ab02a7d31f3bf32ee225440b6eadde80c5e3db70d4",
    supersededBy: REOFFER_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S4",
    // every row carried unchanged in route, class and order, so the 123-row digest of the entry before it still verifies; six reasons re-signed in place, each true to the built handler:
    // POST /api/queue/owner/items/:id/resend, POST /api/queue/owner/items/:id/remove, POST /api/queue/pending/count, GET /api/queue/owner/items, POST /api/queue/pending and GET /api/queue/items/:id
    // every condition of the entries before it stands as signed, not re-judged by this verdict
    // conditions of this change, C1-C7 by its own numbering, met as built:
    // C1 the owner can remove an item from its first missed delivery; canRemove decides under the session lock, never while an ended session is being restarted with the item
    // C2 an answer offered again carries a warning taken from its delivery rows, never from text
    // C3 past its limit (registry.ts → REOFFER) an approval reaches a session only by a first delivery, the one automatic restart of an ended session or the owner's Resend
    // C4 only a sent delivery of the current attempt whose deadline has passed counts as missed
    // C5 a withdrawal notice missed too often is left out of the waking reads only; a plain pull and the session-start count keep it until its ack
    // C6 a failed probe or settlement stays with its own session and is shown to the owner; a pull whose later round failed returns what it claimed and says that it stopped early
    // C7 the built texts are the approved ones
    // left unnamed by the signed reasons, no untruth: POST /api/queue/pending and POST /api/queue/pending/count also withhold a notice, and an approval past its limit, whose delivery is still open; GET /api/queue/owner/items also returns isDeliveryWindowOpen
    // residual: a session id is no credential, so a local process that names a session can claim its items; a code read, no test run by the reviewer
    cids: [REOFFER_CID],
    rowCount: 123,
    sha256: "8ae04b8cff6246a5de0235ab02a7d31f3bf32ee225440b6eadde80c5e3db70d4",
    supersededBy: RELAY_LIMITS_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "S4",
    // every row carried unchanged in route, class and order, so the 123-row digest of the entry before it still verifies; one reason re-signed in place, every handler clause of it true to the built code: POST /api/queue/relay
    // the verdict names no condition of an earlier entry, so each stands as signed, not re-judged
    // conditions of this change, met as built — a later change that breaks one needs a new sign-off:
    // L1 no session, name or role is exempt from an hourly limit or the hop bound; the only sender branches refuse
    // L2 the limits and the hop are decided in relay.ts → insertRelay, in one transaction whose first statement takes the machine-wide relay lock; the limit check before the scan only refuses early; findHopParent and findNamedRelay read the same window, RELAY.HOP_WINDOW_MS
    // L3 a refused relay stores no relay row: every refusal is returned before createCopies, the one call in relay.ts that stores a copy
    // L4 a chain sends the hops below the bound, only the last one says it is the last, and the next relay in it is refused; the first answer that names a received relay counts from that relay where that is lower, so each waiting question can run its own chain
    // L5 the refusal messages take their numbers from relay.ts → RELAY, the one home of the three hourly limits and the hop bound; the database check sets no upper limit on the hop
    // L6 held by the deploy, not by this code: the database change is applied before the new code runs; under the narrower check a hop above 2 fails as a database error, not as a relay refusal, and still stores no relay row
    // accepted: the hop bound ends one chain only; a sender that received nothing is slowed by the hourly limits, never stopped, and many waiting questions lengthen an exchange; the machine-wide limit is the ceiling on all relay copies in an hour
    // residual: L1 and the relay lock rest on the code read, no test asserts either; only the machine-wide limit needs that lock, as the sender's row lock (registry.ts → lockSessions) already orders one sender's sends; the tests at the pair and machine limits check the reply only; tests read in the branch diff and not run by the reviewer; the body of hasBrowserSignal unread, as the reason says
    // the id is the build run's, under which two security reads of the built code signed this text; the reviewer set the wording of L1-L6, accepted and residual in a later read, 2026-12-25T1937_relay-signoff-text_e2a9
    cids: [RELAY_LIMITS_CID],
    rowCount: 123,
    sha256: "8ae04b8cff6246a5de0235ab02a7d31f3bf32ee225440b6eadde80c5e3db70d4",
    supersededBy: PROMPT_ROWS_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "permission-prompts",
    // rows 124 POST /api/queue/permission-prompts and 125 POST /api/queue/permission-prompts/end appended, class agent, each reason the text the verdict signed on its second read, word for word
    // every earlier row carried unchanged in route, class, order and reason, so the 123-row digest of the entry before it still verifies as its prefix
    cids: [PROMPT_ROWS_CID],
    rowCount: 125,
    sha256: "64b88eca8f074335639d94a19aef36111c5f59a6deeef36f225362b3f1eb8968",
    supersededBy: PROMPT_REASONS_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "permission-prompts",
    // every row carried unchanged in route, class and order, so the 125-row digest of the entry before it still verifies; eight reasons re-signed in place, each the signed text word for word:
    // GET /api/queue/owner/items, GET /api/queue/owner/orders, GET /api/queue/owner/items/:id, POST /api/queue/owner/items/:id/reply, POST /api/queue/sessions/deregister, POST /api/queue/pending, POST /api/queue/pending/count and POST /api/queue/items/:id/withdraw
    // rows 124 and 125 stay signed under PROMPT_ROWS_CID, by the read before this one
    // conditions of this change, P1-P6 by its own numbering:
    // P1 registry.ts → IS_NOTICE_REASON stays the one allowlist behind claim, count, wake and ack, with prompt_closed false; a change there needs both pending reasons signed again
    // P2 putReply refuses a permission prompt on the server before any write, and withdrawItem refuses it to its session
    // P3 items.ts → closePromptItems drops every call's shown part in the same write that closes the item; any other way to close a prompt item must do the same, or the orders and single-item reasons become untrue
    // P4 prompt-target.ts → TARGET_FORM stays the one list of tools that show a part, a shell command shows its program name alone, and a text that fails the scan or cannot be scanned stays withheld
    // P5 16 waiting agents per session and 64 per machine, for held reports in memory and for open items counted in the database, so a restart does not reset the item limit
    // P6 rows, classes and order stay as they are, 125 rows. Each of the eight re-signed reasons gets its clause in RESIGNED_CLAUSES, after any earlier clause of the same route. The present last entry's comment says every earlier row is unchanged in reason too; that holds only if these eight are recorded in an entry after it.
    // the build's own note on P6, not the signer's: "the present last entry" is the one under PROMPT_ROWS_CID; four of the eight clauses (reply, pending, pending/count and withdraw) are edited inside the clause they change, as the test asks each signed clause to stand once in the live reason, and the other four are clauses of their own
    // residual, new rows: reports and ends are unauthenticated, so a local program can show a prompt that does not exist, replace or close a real one of a session and agent it names, or fill the limits so that real ones are not shown; an empty page does not prove that nothing waits; no such claim allows, denies or answers a prompt
    // residual, shown names: the tool name and the agent type are cut to 200 characters and cleared of control and invisible characters, but not scanned for secrets; only the one short field is
    // not read here: the work function deregisterSession, the server's refusal of Remove and Send on for a prompt item, the page's escaping, the hook, the migration and the tests; rows outside these eight and the two new ones not judged for prompt items; a code read, no test run by the reviewer
    cids: [PROMPT_REASONS_CID],
    rowCount: 125,
    sha256: "64b88eca8f074335639d94a19aef36111c5f59a6deeef36f225362b3f1eb8968",
    supersededBy: HELD_CALLS_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "permission-prompts",
    // rows 126-130 appended: POST /api/queue/held-calls/open, POST /api/queue/held-calls/ask, POST /api/queue/held-calls/collect and GET /api/queue/owner/held-calls/:id, class agent, and POST /api/queue/owner/held-calls/:id/press, class page
    // every earlier row carried unchanged in route, class and order, so the 125-row digest of the entry before it still verifies as its prefix; three reasons re-signed in place, every earlier signed clause kept word for word and the new clause at the end:
    // GET /api/queue/owner/items, GET /api/queue/owner/items/:id and GET /api/queue/owner/orders
    // conditions of this sign-off, H1-H7 by its own numbering — a later change that breaks one needs a new sign-off:
    // H1 the whole-call view and GET /api/queue/owner/items/:id stay class agent, the press stays class page and denies only; no unlock and no Allow route exists, and adding one, or opening the whole call to a device, needs a new sign-off
    // H2 held-calls.ts → createRelease refuses an allow before it changes anything, and CollectedDeny and collect carry the fixed answer deny; a change to either needs the press and collect rows signed again
    // H3 owner-items.ts → putPress calls setReleased only after createPress has resolved; a failed record deletes the release
    // H4 the one-time value stands in the open reply alone; its SHA-256 stands in the store and the press record, and in no reply, log line or audit row
    // H5 no hook calls the three session routes yet, and the view and the press have no page call site yet: taken from the plan, not from a read of the hook or the page; the release that adds a hook call or a page button signs the affected rows again
    // H6 items.ts → closePromptItems nulls every shown part and the pressed call's program name in the write that closes the item; any other way to close a prompt item must do the same, or the orders and single-item reasons become untrue
    // H7 ask and collect write no request audit row and each end of a hold writes one: confirmed by test, queue.held-calls.unit.test.ts → closes
    // residual, claims: the three session routes take unauthenticated local claims, so a local process can hold a false call, replace or close a real one by naming its session and agent, or fill the caps; one with the page's signals and page session can press a deny; none of these allows a call
    // residual, disclosure: a registered device gets the digest over the whole host message, so someone who already knows nearly all of that message could confirm a guess with it; the tool name is cut and cleaned but not scanned for secrets
    // residual, deny state: denied means that the hook collected the deny, not that the host stopped the call; the mark on the item is written after the hand-over and not awaited, so if that write fails the item reads as not taken after a restart
    // not read here: audit-log.ts, host-state.ts, prompt-target.ts, event-values.ts, sweep.ts, the remote listener's own headers, the migration, the page, the hook and the tests; a code read, no test run by the reviewer
    cids: [HELD_CALLS_CID],
    rowCount: 130,
    sha256: "4a230afa29cf7e892f6480b980110c8bb99db6e6c2ce5b866d752cb3057a3e7b",
    supersededBy: WAITING_LINE_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "waiting-line",
    // row 131 GET /api/queue/owner/line appended, class page, its reason the ruled text word for word
    // every earlier row carried unchanged in route, class, order and reason, so the 130-row digest of the entry before it still verifies as its prefix
    // the security read of 2026-12-29 ruled the class page, corrected seven clauses of the proposed reason and ruled the corrected text true of the code as read; the owner approved it the same day
    // conditions of this sign-off, under which the class page holds; the ruling set all three, N1-N3 is this entry's own numbering — a later change that breaks one needs a new sign-off:
    // N1 no stored copy of an answer: queue-owner.ts → NO_COPY_HEADERS (private, no-store) on every answer of the handler on the Mac, remote/gate.ts → setRemoteHeaders (no-store) on every answer to a device
    // N2 of a lock's or a project's name the last path part alone leaves the server, cut to 64 characters, with a mark in place of each control or invisible character: waiting-line.ts → shownName
    // N3 every other field of the script's answer, a record's process and file among them, is dropped: waiting-line.ts → recordSchema, which keeps state, lock, project, since and a waiting call's place
    cids: [WAITING_LINE_CID],
    rowCount: 131,
    sha256: "f8d81e2c0edfc616a4050876bdac2829834a567420074a7edfc5af3675ecdae8",
    supersededBy: LINE_RAISE_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "waiting-line",
    // row 132 POST /api/queue/owner/line/raise appended, class page, its reason the ruled text word for word
    // every earlier row carried unchanged in route, class and order, so the 131-row digest of the entry before it still verifies as its prefix; one reason re-signed in place, in the one clause on how long an answer is kept: GET /api/queue/owner/line
    // two security reads of 2026-12-30 under one id: the first ruled the class page and corrected both texts, the second read the code again once a listener's raises had their order and replaced two clauses of row 132
    // a registered device may do this act: approved by the owner on 2026-12-30 together with the reason; the owner approved the clause of row 131 the same day
    // conditions of the entry before it, which still hold:
    // N1 no stored copy of an answer: queue-owner.ts → NO_COPY_HEADERS (private, no-store) on every answer of the handler on the Mac, remote/gate.ts → setRemoteHeaders (no-store) on every answer to a device
    // N2 of a lock's or a project's name the last path part alone leaves the server, cut to 64 characters, with a mark in place of each control or invisible character: waiting-line.ts → shownName
    // N3 every other field of the script's answer, a record's process and file among them, is dropped: waiting-line.ts → recordSchema, which keeps state, lock, project, since and a waiting call's place
    // conditions of this sign-off, W1-W8 by its own numbering — a later change that breaks one needs a new sign-off:
    // W1 admission: on the Mac request-gate.ts → buildHostAllowlistHook, buildPageOriginHook and refuseWithoutSession; for a device remote/gate.ts → admitPresentedDevice and admitDevice (class, page origin, token) and remote/limits.ts → DEVICE_MUTATIONS; on both queue-owner.ts → getPageOriginSignalOrThrow
    // W2 no row, no raise: the route stays in audit-log.ts → AWAITED_INTENT_ROUTES, remote/gate.ts → writeAuditIntent keeps refusing with 503, and the route never enters remote/gate.ts → REDUCE_ONLY_ROUTES
    // W3 request values are only compared: schemas.ts → lineRaiseBodySchema and the filter in waiting-line.ts → putRaise; the file's name, the start in it and the audit target come from the script's listing, with the name checked by raisableSchema.entry; the time comes from the clock, the listing and the listener's last time (createTimeOrThrow)
    // W4 one file, written whole, mode 0600, and never through a link at its own place or at the two checked folders: waiting-line.ts → createRaiseOrThrow, checkOwnFolderOrThrow and putFileOrThrow; nothing else of the line is written
    // W5 a raise orders and never grants: line-store.sh → line_order_load is the only place it takes effect, line_lease_check and line_lease_find read no raise, and line_settle gives a turn only on a free lease
    // W6 answers hold nothing of the line and are not stored: queue-owner.ts → registerLineRaiseRoute and NO_COPY_HEADERS, remote/gate.ts → setRemoteHeaders
    // W7 the read gains no field: waiting-line.ts → recordSchema keeps state, lock, project, since and place, and raisableSchema is never answered
    // W8 one provider per listener serves the read and the raise (queue-owner.ts → ownerRoutesPlugin); it gives each raise a later time than its last (waiting-line.ts → createTimeOrThrow) and writes them in that order (putRaise → writing)
    // residual: a write of a raise has no time limit, and one that never ends holds back that listener's later presses, but no read and not the other listener
    // a code read, no test run by the reviewer
    cids: [LINE_RAISE_CID],
    rowCount: 132,
    sha256: "10d5b74b8e5513a9de66885eb51cdb25dc3059be24458e760e243184178b031c",
    supersededBy: CHANGE_STREAM_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "change-stream",
    // row 133 GET /api/queue/owner/changes appended, class page, its reason the ruled text word for word
    // every earlier row carried unchanged in route, class, order and reason, so the 132-row digest of the entry before it still verifies as its prefix; the ruling found rows 1 to 132 still true and names no condition of an earlier entry, so each stands as signed, not re-judged
    // two security rulings of 2026-12-30 under one id: the first ruled the class page right if the owner allows devices and corrected the proposed reason, the second gave the reason its clause on rows the page does not show
    // a registered device may use this stream: approved by the owner on 2026-12-30 together with the reason, a registered device included
    // conditions of this sign-off, S1-S10 by its own numbering — a later change that breaks one needs a new sign-off:
    // S1 a stream carries change-stream.ts → STREAM_MARK alone, and changes.ts → QueueChanges.publish takes no value
    // S2 admission: on the Mac request-gate.ts → buildHostAllowlistHook, buildPageOriginHook and refuseWithoutSession; for a device remote/gate.ts → admitPresentedDevice and admitDevice and remote/limits.ts → DEVICE_REQUESTS, then request-gate.ts → buildPageOriginHook
    // S3 the device id comes from remote/gate.ts → getAdmittedDevice alone, never from the request
    // S4 change-stream.ts → CHANGE_STREAM.OPEN_MAX stays 2, 3 and 8, checked in #assertRoom before a stream is made, with one ChangeStreamService per listener (queue-owner.ts → registerChangeStreamRoute)
    // S5 change-stream.ts → CHANGE_STREAM.LIFE_MS stays at most 15 minutes, and a stream is never extended
    // S6 every removal of a device closes its connections (remote/connections.ts → DeviceConnections.close), and remote/gate.ts → admitDevice tracks the connection before the handler runs
    // S7 change-stream.ts → putMark adds nothing past CHANGE_STREAM.BUFFER_BYTES
    // S8 the handler reads and writes no row: queue-owner.ts → createStreamReplyOrThrow
    // S9 handler answers are not stored: queue-owner.ts → NO_COPY_HEADERS, remote/gate.ts → setRemoteHeaders
    // S10 the preClose hook of queue-owner.ts → registerChangeStreamRoute calls ChangeStreamService.stop
    // residuals, accepted by the owner on 2026-12-30:
    // a registered device learns when and how often the queue changes, and no record shows that it listens
    // a device removed in the instant of its request can hear marks for up to 15 minutes
    // callers that hold the places leave another page on its 15-second timer; no data is lost
    // a local process with the page's signals and session can listen too
    // the marks are not filtered: an act on a probe session or its items sends one too, so a device hears that something happened where no owner read shows it the item
    // a code read, no test run by the reviewer
    cids: [CHANGE_STREAM_CID],
    rowCount: 133,
    sha256: "d211269fd5e993b12ec48144d9e6f4f08e2866163db8ffbb5e4d79e7109e124a",
    supersededBy: HELD_ASK_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "held-ask",
    // every row carried unchanged in route, class and order, so the 133-row digest of the entry before it still verifies; two reasons re-signed in place: POST /api/queue/pending and POST /api/queue/pending/count
    // no other row says anything this change makes untrue: the waiting flag of GET /api/queue/owner/sessions and POST /api/queue/peers names no time, and a held request raises no change mark of its own
    // every condition of the entries before it stands as signed, not re-judged, but S1, which this change rests on and which still holds: changes.ts → QueueChanges.publish takes no value
    // conditions of this sign-off, K1-K8 by its own numbering — a later change that breaks one needs a new sign-off:
    // K1 both routes stay class agent, so remote/gate.ts → admitDevice refuses them to a registered device before the handler runs, and no remote caller holds a request
    // K2 every read of a held request is the whole of delivery.ts → claimPendingItems or getPendingCount: the session's row lock, assertLiveFor, then the claim or the count, in a transaction that ends before the request waits
    // K3 claimPendingItems looks at the caller's signal with the lock in hand, before it claims; a pull that names no pid is never held (routes/queue.ts → registerPendingRoute)
    // K4 pending-hold.ts → PENDING_HOLD.MAX_MS stays at most 25 s and OPEN_MAX at most 64, one per session, in the one map openHolds over both routes and every listener; endOlderAsk runs only after the newer request's first read was accepted
    // K5 PENDING_HOLD.LOOKS_MAX stays 2 for the reads a change sets off; a request's first and last read stand outside it
    // K6 PendingHoldService.getAnswer listens before its first read, and every call of QueueChanges.publish stands after the commit of its write
    // K7 the listening, the timer and the place are released in a finally, a read that throws included, and the preClose hook of routes/queue.ts → registerPendingRoutes calls PendingHoldService.stop, which ends a waiting request with 503 monitor_stopping
    // K8 scripts/atrium-queue.sh pauses a poll after an empty answer that came sooner than the hold it asked for and a growing time after a failure, and asks for no longer hold than its wait or listener has left
    // left unnamed by the signed reasons, no untruth: a wait poll on POST /api/queue/pending marks the session waiting too; a wish that is not one to four digits counts as none; neither route writes an audit row
    // residual, places: a session id and a pid are no credential, so a local process that names a live session can end its held request, and one that names 64 can take every place; the other sessions then ask every 5 s and no item is lost
    // residual, unread claims: an answer can be claimed for a wait nobody reads when its Claude process ended unreported about a second before, for up to one hold where the script's watcher is not running, or when the wait's shell alone was ended by SIGKILL, for up to 35 s; it is a missed delivery, never handed to another session: it is offered again, but an approval answered more than an hour ago waits for the owner's Resend while its session lives
    // residual, load: the signal names no session, so one saved change costs one read for each held request, two at a time
    // a code read, no test run by the reviewer
    // the owner approved the two reasons on 2026-12-30
    cids: [HELD_ASK_CID],
    rowCount: 133,
    sha256: "d211269fd5e993b12ec48144d9e6f4f08e2866163db8ffbb5e4d79e7109e124a",
    supersededBy: WAITING_MARK_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "waiting-mark",
    // every row carried unchanged in route, class and order, so the 133-row digest of the entry before it still verifies; one reason re-signed in place, in its one clause on when Resend is refused: POST /api/queue/owner/items/:id/resend
    // every condition of the entries before it stands as signed, not re-judged by this verdict
    // conditions of this change, M1-M4 by its own numbering — a later change that breaks one needs a new sign-off:
    // M1 owner-items.ts → putResend reads the waiting mark under the session's row lock and refuses while it is set
    // M2 the sweep clears a mark only under that lock and only where resume-claim.ts → buildLapsedMarkerWhere holds: the claim and the last ack both at least RESUME.ACK_WINDOW_MS (30 minutes) old, no item in delivery
    // M3 a clear writes the mark alone, no item and no delivery; a later start goes only through resume-claim.ts → claimResume, one resume for each item and attempt
    // M4 delivery.ts → ackItem answers first once for an item, whichever process of the session asks and whichever of its deliveries it names
    // residual: silence is no proof that a process ended; a resumed session that never registers and works on past the 30 minutes can get a second process of its own, or a neighbour in its worktree, beside it, and both can then write one working tree and one index
    // a code read, no test run by the reviewer
    // the owner approved the clause of the Resend row on 2026-12-30
    cids: [WAITING_MARK_CID],
    rowCount: 133,
    sha256: "d211269fd5e993b12ec48144d9e6f4f08e2866163db8ffbb5e4d79e7109e124a",
    supersededBy: PUSH_JOIN_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "browser-notifications",
    // rows 126 GET /api/queue/owner/push, 127 POST /api/queue/owner/push/subscribe and 128 POST /api/queue/owner/push/unsubscribe appended, class remote-admin, each reason the signed text word for word
    // every earlier row carried unchanged in route, class and order, so the 125-row digest of the entry before it still verifies as its prefix; five reasons re-signed in place, each the signed text word for word:
    // GET /*, GET /api/queue/owner/items/:id, GET /api/queue/owner/items/:id/scan-approval, POST /api/queue/items and POST /api/queue/permission-prompts
    // condition B1 of the scan-approval entry, "with no service worker", now reads as that row's reason does: the one service worker the page registers, the notification worker, handles no request and controls no page, so it neither sees nor keeps the reply
    // the verdict names no other condition of an earlier entry, so each other one stands as signed, not re-judged
    // eight rows kept as signed only while no push subscription can belong to a registered device (push-subscriptions.ts → PUSH.HOST, device null); a change that lets one needs each signed again:
    // DELETE /api/remote/devices/:id, POST /api/remote/devices/revoke-all, POST /api/remote/access/on, POST /api/remote/access/off, POST /api/remote/logout, POST /api/remote/off, DELETE /api/remote/cli/devices/:id and POST /api/remote/cli/devices/revoke-all
    // accepted: a local process that forges the page's headers and fetches a page session can read the state or switch, and gains no address, item text or owner act; a page under localhost or [::1] passes the server's gate, the page alone keeps the switch to 127.0.0.1
    // residual: a code read, no test run by the reviewer; whether the worker's policy stops its requests in a browser cannot be judged by reading; the bodies of queue-request.ts → handleParsed and owner-session.ts unread, their replies and log lines on the route suite's word
    cids: [PUSH_ROWS_CID],
    rowCount: 128,
    sha256: "249746cf3e221946bb76726388cbb583ef38106a9c5cb6673389f39b68b0754e",
    supersededBy: PUSH_JOIN_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "browser-notifications",
    // the table of both sides: rows 1-133 as the waiting-mark entry has them in route, class and order, so its 133-row digest still verifies as this table's prefix
    // rows 134 GET /api/queue/owner/push, 135 POST /api/queue/owner/push/subscribe and 136 POST /api/queue/owner/push/unsubscribe are rows 126-128 of the browser-notification entry, same class, each reason word for word
    // reasons of GET /*, GET /api/queue/owner/items/:id/scan-approval, POST /api/queue/items and POST /api/queue/permission-prompts as the browser-notification entry signed them
    // one reason joined from its two signed texts: GET /api/queue/owner/items/:id, the browser-notification entry's text whole, then the last clause the held-call entry signed; every other reason unchanged
    // conditions of this sign-off, J1-J7 by its own numbering — a later change that breaks one needs a new sign-off:
    // J1 GET /api/queue/owner/items/:id stays class agent, and queue.jsx → useLandedItemQ stays its one page caller, which never asks on a registered device's page
    // J2 that read changes no item: the one write it can set off is the end row of a held call already past held-calls.ts → HELD_CALL_LIMIT.LAPSE_MS, and it presses, releases and answers no call
    // J3 the three push routes are registered by app.ts → buildApp alone, never by registerSurface or buildRemoteApp, and stand behind the root Host allowlist and admin-routes.ts → refuseUnlessMacPage
    // J4 audit-log.ts → AWAITED_INTENT_ROUTES keeps POST /api/queue/owner/push/subscribe beside POST /api/queue/owner/line/raise and PUT /api/model-config/agents, and POST /api/queue/owner/push/unsubscribe stays out of it
    // J5 push-subscriptions.ts → PUSH.HOST keeps device null; the eight rows the browser-notification entry names stand as signed only while it does
    // J6 push-message.ts → buildPushMessage builds a notification from kinds, counts and at most one item number alone
    // J7 every condition and residual of the entries of both sides stands as signed, not re-judged, with condition B1 of the scan-approval entry as the browser-notification entry reads it
    // residual, history: the browser-notification entry numbers its rows 126-128 and names the 125-row entry before it by the order of its own 128-row table, not by its place in this list
    // residual, single read: it returns an item of a probe session too, which no owner list does, and an address that names an unknown item is asked for again with each read of the list while the page stays open
    // residual, local callers: a local process that sends the page's own signals, the page session among them, can make this read and use the push routes, as the earlier entries accept
    // residual, proof: a code read, no test run by the reviewer; that each row equals its own side character for character, and every digest, rests on the join's comparison script and the route-class suite, and the suites that need a database or a browser had not run on the joined code at this reading
    cids: [PUSH_JOIN_CID],
    rowCount: 136,
    sha256: "c782b3bb1ee5484deeb0ecbae9be09cc31fbf8a57033882d3e71ac6dd821f16a",
    supersededBy: DEVICE_PUSH_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "device-notifications",
    // rows 137 GET /api/remote/push, 138 POST /api/remote/push/subscribe and 139 POST /api/remote/push/unsubscribe appended, class remote-device, each reason the signed text word for word; every earlier row unchanged in route, class and order, so the 136-row digest of the entry before it still verifies as this table's prefix; nine reasons signed again in place
    // condition J5 of the entry before it and the browser-notification entry's condition on eight rows end here: a registered device can now hold a push subscription, and those eight reasons and that of POST /api/remote/access/trust are signed again in place, each its signed text whole with one clause added
    // conditions of this sign-off, P1-P16 by its own numbering — a later change that breaks one needs a new sign-off:
    // P1 push-subscriptions.ts → PUSH.HOST names one exact host for each kind of row, fcm.googleapis.com for both, fixed in the code and compared with a parsed address when a row is stored and again before each send; another host needs a new sign-off
    // P2 a registered device holds at most one subscription, by the unique index on remote_device_id; an address of another device moves only with the same two browser keys, and a row of this computer never moves
    // P3 devices.ts → revokeDevice and revokeAllDevices stay the only ways the monitor removes a device, each one transaction that writes the device's row first and then deletes its subscription; putDeviceSubscription locks the device's row first and stores nothing for a removed one; a subscribe, a device's own turning off, a removal and a deletion of many rows each take the store's one lock, after any device's row they take and before any subscription's
    // P4 every off that runs in the monitor, and a start that is off, sets AccessFlag to off before the first device is removed
    // P5 push-sender.ts calls for a registered device only while the state is on, with no wait between its last look and the call; it begins the deletion of every device's row only when it has just seen the state off, never when it is on or not known, and that deletion looks at the state again once it holds the store's lock and deletes nothing unless it is still off; beside that it deletes a single row only when the push service answers that its address is gone
    // P6 only a start or an on marks access on, and never over an off asked for since it began
    // P7 a registered device gets the message this computer's browsers get, with the same content, length and headers
    // P8 no log line, audit row or reply holds a push address or a browser's key, and the sender's log lines name a subscription by its number alone
    // P9 the device a subscription is stored for or deleted for on its own request is the one the gate admitted, never a value of the request
    // P10 a route that stores a device's subscription stays class remote-device on the remote listener alone and is refused when its audit row cannot be written; the route that ends it only reduces and runs without that row
    // P11 every other condition and residual of the earlier entries stands as signed, not re-judged
    // P12 push-routes.ts → registerRemotePushRoutes is reached through app.ts → buildRemoteApp alone, never through buildApp or registerSurface; the three push routes condition J3 names are those under /api/queue/owner/push, and they stay off the remote listener
    // P13 on the remote listener only a post with the page's CSRF value makes the key, never a read; push-key.ts → createPushKey deletes subscriptions and makes a pair only when no key file exists, and never replaces a file
    // P14 a device's turning on, its making of the key and its turning off share one window, keyed by the device the gate admitted and counted before the body, the audit row and the store
    // P15 a turning on and a making of the key are refused with one fixed code unless the state is on, and the device's read shows the state
    // P16 no answer to a device tells of another device's subscription, of one of this computer or of a count, nor whose address collided; the deletion before a new key is the one act of a device's three push routes that reaches a subscription other than its own
    // residual, under way: a message whose call has begun when a device is removed, turns its notifications off or changes its address, or when access is turned off, is not called back, and one the push service already holds can arrive for up to a day
    // residual, listener: an off by a registered device while an on or a trust reopens the listener, a trust after such an off that could not be saved, a trust after an on that followed an off and could not be applied, or an off on this computer's page during the start can leave a listener open while the state is off; no push message goes to a device then
    // residual, away: on means that nobody turned access off, so devices are sent to on any network while the listener is closed
    // residual, not known: after a failed start, on or trust, or with an access-state file that cannot be read, devices get nothing until a later on or a restart marks access on, and no page of this computer says so
    // residual, failed off: devices and subscriptions that an off could not delete are served again if an on, or a restart that finds no saved off, comes before the deletion works
    // residual, terminal: the terminal's off marks nothing in the running monitor; it removes the devices and restarts the monitor with access off
    // residual, registered again: a phone that registers anew leaves its former device until the owner removes it, and that device's subscription until then or until the phone turns notifications on again with the same browser subscription
    // residual, push service: it sees when messages go out and, by the one public key, that this computer's browsers and the devices belong to one monitor
    // residual, new key: when the key file is gone, a registered device's press can make a new one and delete every subscription, also where the owner meant to put the old file back; no message tells the browsers concerned, only the audit row holds the act
    // residual, refused yet stored: a turning on during which the state goes from on to not known is refused although its subscription stays; it is sent nothing until access is on again, and the device's read shows it
    // residual, load: the gate looks a device up in the database before any limit counts, and a device's presses can wait for one another with a connection each, up to twenty around the edge of a window; a registered device that floods can so make another request or a removal fail for want of a connection, and a removal that fails leaves the device registered until it is repeated; the window starts anew when the listener reopens
    // residual, proof: a code read of both parts, no test run by the reviewer; the suites that need a database ran and passed after this reading, but for the one route-class case that waits for these rows
    cids: [DEVICE_PUSH_CID, DEVICE_PUSH_ROUTES_CID],
    rowCount: 139,
    sha256: "9e06149a19db697d8062a202d9e75152e5a149e8ced30a58c801a4810aff6f8e",
    supersededBy: WORK_PANEL_CID,
  },
  {
    reviewer: "glass-atrium-sec-guard",
    stream: "work-panel",
    // row 140 GET /api/queue/owner/work appended, class page, its reason the ruled text word for word
    // the ruling read it as row 134, right behind the waiting-mark entry's 133 rows; the merge with develop put the six notification rows before it: row count and digest recomputed over the merged table, the reason text unchanged
    // every earlier row carried unchanged in route, class, order and reason, so the 139-row digest of the entry before it still verifies as its prefix; the ruling names no condition of an earlier entry, so each stands as signed, not re-judged
    // the three notification entries came in with that merge, after the ruling: it did not read them
    // the security read of 2027-01-02 ruled the class page right, corrected the proposed reason in three places and ruled it signable under this id with exactly those words
    // a registered device reaches this read, before the page calls it: approved by the owner on 2027-01-02 together with the reason
    // conditions of this sign-off, P1-P5 by this entry's own numbering — a later change that breaks one needs a new sign-off:
    // P1 a device is answered by work-panel.ts → getDevicePanel alone: how many agents of each type and a failure code
    // P2 the full panel needs queue-owner.ts → isFromThisMac: a loopback connection for which the gate admitted no device
    // P3 a type leaves the server only through the registry check of work-panel.ts → getParsedPanelOrThrow
    // P4 the call stays fixed, its program, argument, folder and environment, and no value of a request reaches it: work-panel.ts → READ and WorkPanelProvider.readPanel
    // P5 no stored copy of an answer: queue-owner.ts → NO_COPY_HEADERS (private, no-store) on every answer of the handler on the Mac, remote/gate.ts → setRemoteHeaders (no-store) on every answer to a device
    // the reason says that no page calls the read yet → the page's first call needs the reason re-signed
    // residual, timing: a calm machine answers in about one second and a busy one in about ten, so a device can infer the load from the delay
    // residual, count: an agent cut off without a stop still counts as running until its marker is too old
    // residual: a local process with the page's signals and session reads what the page on this Mac reads
    // a code read, no test run by the reviewer
    cids: [WORK_PANEL_CID],
    rowCount: 140,
    sha256: "7d4220978dec325b8429c791c61ce29fcc3377fabb37dbff1ee9bf431f5b653e",
  },
];

export const REVIEWED_ROUTES: readonly ReviewedRoute[] = [
  { route: "GET /*", cls: "page", reason: "app.ts read: static wildcard serves all of monitor/public (shell, bundles, sources); behind registration as a whole — sign-in assets need their own exact-path allowlist, not this wildcard; it also serves the notification worker's script, push/worker.js, by that exact name with a policy of its own that names no allowed source (default-src 'none', frame-ancestors 'none'), nosniff and no-cache, on both listeners; Service-Worker-Allowed is never sent, so the worker's reach is its own folder, which holds no page; every other file gets the frame rule" },
  { route: "GET /api/health", cls: "page", reason: "page boot fetch; handler read: DB probe, version, browser-launch state, timezone — discloses system state, so not pre-auth" },
  { route: "GET /api/health/daemons", cls: "page", reason: "page calls it; handler read: daemon_runs read plus an existence stat of the auth secrets file (never opened)" },
  { route: "GET /api/health/wiki-reports", cls: "page", reason: "page calls it; handler read: read-only daemon_runs query, days allowlisted" },
  { route: "GET /api/health/hook-chain", cls: "page", reason: "page calls it; handler read: returns only the hooks block of the Claude Code settings file (command strings) plus its absolute path — sensitive read, see notes" },
  { route: "GET /api/health/daemon-payload", cls: "page", reason: "page calls it; handler read: read-only payload rows, daemon allowlisted, limit clamped" },
  { route: "GET /api/health/hook-failures", cls: "page", reason: "page calls it; handler read: read-only hook_failures query, bounded" },
  { route: "GET /api/health/unpriced-models", cls: "page", reason: "page calls it; handler read: read-only cost_events query, bounded" },
  { route: "GET /api/health/document-integrity", cls: "agent", reason: "no page call site; handler read: maintenance probe whose limit=all re-reads and re-hashes the whole corpus — a cost lever with no page use" },
  { route: "GET /api/health/architecture-budget", cls: "agent", reason: "no call site anywhere, so not a page function; handler read: returns a constant, harmless — flip to page if the page starts calling it" },
  { route: "GET /api/dashboard/kpi", cls: "page", reason: "page calls it; handler read: read-only cost and outcome aggregates" },
  { route: "GET /api/dashboard/cost-timeseries", cls: "page", reason: "page calls it; handler read: read-only cost series, days allowlisted" },
  { route: "GET /api/dashboard/daemon-status", cls: "agent", reason: "no call site anywhere, so not a page function; handler read: read-only daemon rows — flip to page if the page starts calling it" },
  { route: "GET /api/dashboard/update-status", cls: "page", reason: "page calls it; handler read: no caller input; returns versions, verdict and a fixed reason string; outbound check to the GitHub release API at most once per 15-minute cache window, a failed check cached too, never on a source tree" },
  { route: "POST /api/dashboard/update", cls: "page", reason: "page function, high-impact (self-update) kept page by owner decision; handler read: body must be mode=apply, no request value reaches the command or plist, single-active guard" },
  { route: "GET /api/dashboard/update-job", cls: "page", reason: "page calls it; handler read: latest update_job row only" },
  { route: "GET /api/architecture/live", cls: "page", reason: "page calls it; handler read: no caller input; five fixed database aggregates, six fixed hook files scanned once per process for a marker, rule-doc existence checks; returns install-relative doc names only" },
  { route: "GET /api/architecture/diagrams", cls: "page", reason: "page calls it; handler read: no caller input; static in-module diagrams assembled once per process; doc_path is a repo-relative constant" },
  { route: "GET /api/agents/success-rate", cls: "page", reason: "page calls it; handler read: days must equal 7, 30 or 90, aggregate rows capped at 10000, database only" },
  { route: "GET /api/agents/revision-distribution", cls: "page", reason: "page calls it; handler read: days must equal 7, 30 or 90, at most five buckets per registry agent" },
  { route: "GET /api/agents/review-flag-timeseries", cls: "page", reason: "page calls it; handler read: days must equal 7, 30 or 90, one row per day of the window" },
  { route: "GET /api/agents/review-flag-by-agent", cls: "page", reason: "page calls it; handler read: days must equal 7, 30 or 90, one aggregate row per registry agent" },
  { route: "GET /api/agents/failure-patterns", cls: "page", reason: "page calls it; handler read: days must equal 7, 30 or 90, top 50 agents; returns up to five recorded concern texts per agent" },
  { route: "GET /api/agents/lifecycle-stats", cls: "page", reason: "page calls it; handler read: days must equal 7, 30 or 90, one aggregate row per registry agent type" },
  { route: "GET /api/agents/summary", cls: "page", reason: "page calls it (agent docs too, over loopback); handler read: days 1-90, order from a fixed set, limit 1-50; three aggregates plus the registry file and per-agent breaker files at fixed paths; no local path returned" },
  { route: "GET /api/agents/latency", cls: "page", reason: "page calls it; handler read: days integer 1-30, one percentile aggregate per registry agent type" },
  { route: "GET /api/agents/failure-reasons", cls: "page", reason: "page calls it; handler read: agent bound as a parameter (1-64 chars), days 1-90, result fail or blocked; returns category counts only, no concern or hint text" },
  { route: "GET /api/agents/budget-overages", cls: "page", reason: "page calls it; handler read: days must equal 7, 30 or 90, one aggregate row per agent type" },
  { route: "DELETE /api/agents/:name", cls: "page", reason: "page function, high-impact (agent delete) kept page by owner decision; handler read: name and typed confirm regex-gated, preview/commit modes, argv to the lifecycle CLI" },
  { route: "GET /api/cost/by-model", cls: "page", reason: "page calls it; handler read: days must equal 7, 30 or 90, all other values bound, aggregate rows only" },
  { route: "GET /api/cost/cache-hit", cls: "page", reason: "page calls it; handler read: days must equal 7, 30 or 90, one row per day of the window" },
  { route: "GET /api/cost/session-distribution", cls: "page", reason: "page calls it; handler read: days must equal 7, 30 or 90, top 200 sessions by cost, returns session ids" },
  { route: "GET /api/cost/parse-errors", cls: "page", reason: "page calls it; handler read: days must equal 7, 30 or 90, one row per day of the window" },
  { route: "GET /api/cost/turn-stats", cls: "page", reason: "page calls it; handler read: days must equal 7, 30 or 90, three aggregate queries" },
  { route: "GET /api/cost/kpi", cls: "page", reason: "page calls it; handler read: no caller input, one aggregate query scoped by the server-side agent registry" },
  { route: "GET /api/clauded-docs/search", cls: "page", reason: "page calls it; handler and SQL builder read: q trimmed to 500 chars and bound everywhere, limit 1-100, rows and count only; returns title, author, status and a body snippet, never the body path" },
  { route: "GET /api/clauded-docs/groups", cls: "page", reason: "page calls it; handler read: read-only group listing, parameters bound and clamped" },
  { route: "POST /api/clauded-docs/group", cls: "page", reason: "page calls it; handler read: member_ids validated as distinct positive integers (2+), bound statements set folder_id only, no file touched, reversible by ungroup" },
  { route: "POST /api/clauded-docs/ungroup", cls: "page", reason: "page calls it; handler read: member_ids validated, existence checked before the bound update, lone remaining member auto-ungrouped, no file touched" },
  { route: "PATCH /api/clauded-docs/group/:rootId/reorder", cls: "page", reason: "page calls it; handler read: integer rootId, ordered_ids must equal the group's member set, one bound update of display_order only" },
  { route: "POST /api/clauded-docs/html-export", cls: "page", reason: "page calls it; handler read: at most 50 integer ids, bound query, stored path checked against the docs root, sequential Chromium render into a zip" },
  { route: "GET /api/clauded-docs", cls: "page", reason: "page calls it (hooks too, over loopback); handler read: read-only listing, filters bound and clamped; rows carry the absolute body path" },
  { route: "POST /api/clauded-docs", cls: "agent", reason: "no page call site — only local agent sessions create documents; handler read: writes a body file and a row, HTML sanitized first" },
  { route: "GET /api/clauded-docs/:id/html-export", cls: "page", reason: "page calls it; handler read: the document sandbox policy set before anything else, so every answer carries it, not-modified and refusals included; id parsed, a refused id → 400; stored path checked against the docs root; ETag before the Chromium render; answered as an attachment with nosniff, the saved name built from the title's slug (a-z, 0-9, hyphen, Hangul, CJK only) through the shared attachment builder" },
  { route: "GET /api/clauded-docs/:id", cls: "page", reason: "page calls it (hooks too, over loopback); handler read: stored path checked against the docs root, agent-authored body returned inside a JSON envelope with a sandbox CSP header" },
  { route: "PUT /api/clauded-docs/:id", cls: "page", reason: "page function (local agents call it too, over loopback); handler read: body validated before any write, expected_hash compare-and-set, HTML sanitized, body path is the stored one or a server-built slug of the stored title, checked against the docs root; own body limit, see notes" },
  { route: "DELETE /api/clauded-docs/:id", cls: "page", reason: "page function, high-impact (hard delete of the row and its body file, not recoverable) kept page by owner decision; handler read: integer id, one bound delete, stored path checked against the docs root before the unlink" },
  { route: "GET /api/outcomes/search", cls: "page", reason: "page calls it (agent docs too, over loopback); handler and helpers read: every filter bound, sort from three fixed tokens, days 7/30/90/all, limit 1-200; returns summary, lesson cut to 200 chars, five concerns and five file paths per row" },
  { route: "GET /api/outcomes/cross-analysis", cls: "page", reason: "page calls it; handler and helpers read: same bound filters as search, counts only; nine queries per request, twelve with prior_window, each a sequential scan under a text filter — acceptable at the present table size, see notes" },
  { route: "GET /api/outcomes/heatmap", cls: "page", reason: "page calls it; handler read: days digits-only within 1-90, result from four fixed values, one aggregate query, counts only" },
  { route: "GET /api/outcomes/attribution-daily", cls: "page", reason: "page calls it; handler read: days must equal 7, 30 or 90 and is bound, at most three aggregate queries, counts and agent names only" },
  { route: "GET /api/outcomes/channel-liveness", cls: "page", reason: "page calls it (doctor CLI too, over loopback); handler read: days must equal 7, 30 or 90 and is bound, one aggregate query, channel names, counts and fixed thresholds" },
  { route: "PATCH /api/outcomes/close-by-cid", cls: "agent", reason: "called only by the outcome-recording hook, no page call site; handler read: closes every open row sharing a caller-named cid" },
  { route: "GET /api/outcomes/:id", cls: "page", reason: "page calls it; handler read: id bound as a bigint parameter, one row; returns body, lesson, correction hint and recorded file paths" },
  { route: "PATCH /api/outcomes/:id/close", cls: "page", reason: "page calls it; handler read: integer id, no body, one parameterized idempotent update" },
  { route: "POST /api/telemetry/activation", cls: "agent", reason: "called only by the telemetry hook, no page call site; handler read: validated parameterized insert, unaudited" },
  { route: "GET /api/telemetry/activations", cls: "page", reason: "page calls it; handler read: read-only list, parameters bound and range-checked" },
  { route: "GET /api/improvement", cls: "page", reason: "page calls it; handler and helpers read: unknown keys refused, limit 1-200, window 1-180 days, tier allowlisted, agent bound; returns proposal rationale, verify notes and target file name — no diff column is selected; eleven queries per request" },
  { route: "GET /api/improvement/stats", cls: "page", reason: "page calls it; handler read: no caller input, seven aggregate queries behind a 30-second process cache, counts only" },
  { route: "GET /api/improvement/learning-log", cls: "page", reason: "page calls it; handler read: limit 1-200 is the only input, eleven read-only queries; returns pattern signatures and transition reasons" },
  { route: "GET /api/improvement/loop-events", cls: "page", reason: "page calls it; handler read: limit 1-200 is the only input, three read-only queries; returns agent names, results and change counts" },
  { route: "GET /api/improvement/corpus-audits", cls: "page", reason: "page calls it; handler read: limit 1-200 is the only input, two read-only queries; returns corpus size and gate counts per cycle" },
  { route: "GET /api/improvement/correction-signals", cls: "page", reason: "page calls it; handler read: limit 1-200 is the only input, two read-only queries; returns match flags, task type and revision delta — no hint text" },
  { route: "POST /api/improvement/:id/approve", cls: "page", reason: "page function, high-impact (applies a proposal to a live agent body) kept page by owner decision; handler read: integer id only, fixed argv to the apply script" },
  { route: "POST /api/improvement/:id/reject", cls: "page", reason: "page calls it; handler read: integer id, one parameterized status update" },
  { route: "GET /api/wiki/summary", cls: "page", reason: "page calls it; handler read: no caller input, fixed aggregates over the daemon-run and note tables, no file or process access" },
  { route: "GET /api/wiki/cycles", cls: "page", reason: "page calls it; handler read: days checked against a fixed set of four before it reaches the interval, at most 90 daily rows, database only" },
  { route: "GET /api/wiki/index-metrics", cls: "page", reason: "page calls it; handler read: no caller input, three bounded database reads, no file or process access" },
  { route: "GET /api/wiki/backlog", cls: "page", reason: "page calls it; handler read: no caller input, newest 90 payload rows read and the newest one's dedup and dead-link slices returned as stored" },
  { route: "GET /api/model-config", cls: "page", reason: "page calls it; handler read: no caller input; the daemon model, budget caps and tier values from the DB and daemon-config.json (a rejected tier value returned as stored), the pricing roster's model ids, and each top-level agent file's name, file name, one description line cut to 52 characters, model pin cut to the id pattern, effort level and the release's effort level (each one of the five levels, 'unknown' for any other value, or null), whose line it is (release, own, unset or unverified) and registry mark, the release's level read from the updater's stored copy of that file only when the copy's SHA-256 equals the installed manifest's hash; a file not readable as an agent listed by file name with a reason — no path, no body text, no credential read; one child process per read, a fixed program and command with no caller input, sources the updater's library under the install root the server's environment names and prints the folder of the stored copies, 5 s limit, and without its answer a shipped agent's release level reads as unverified; no window limit of its own, on the remote listener the gate's per-device request limit ahead of it" },
  { route: "PUT /api/model-config", cls: "page", reason: "page function, high-impact (model-config write) kept page by owner decision; handler read: validate-all-first against the fixed daemon model, budget and tier keys, any other key refused (model id by pattern, not by roster); one DB transaction, then daemon-config.json re-rendered; no agent file written; the answer carries the whole read of GET /api/model-config, made after the write, its one child process included, and no request value reaches that process" },
  { route: "GET /api/queue/count", cls: "page", reason: "page calls it (nav badge and Queue page); route read: no caller input, item counts only (behind the queue Host allowlist, see notes); count function not opened at this sign-off — the build notes state relays and probe sessions' items are left out of the counts and the oldest age" },
  { route: "POST /api/queue/sessions/register", cls: "agent", reason: "no page call site; called by the session-start hook and the queue CLI (call sites as the build notes list them, not re-read); route read: the body is either a full register, which registers whatever session and config directory it names, or a name-only update sent to the name writer when it carries no cwd; no credential beyond a named session id, plus a pid on the name-only shape; body schema and both work functions not opened" },
  { route: "POST /api/queue/sessions/deregister", cls: "agent", reason: "no page call site; called by scripts/lib/queue-session.sh only; no credential, acts on whatever session id the body names; work function not opened; handler read: when the call ends the session, the session's permission-prompt reports leave the in-memory store and its open permission-prompt items are withdrawn, so a false call can hide a prompt that still waits at the terminal; no prompt is allowed, denied or answered" },
  { route: "POST /api/queue/items", cls: "agent", reason: "no page call site; called by scripts/atrium-queue.sh only; a remote caller could post items to the owner as any session; work function not opened; a secret-approval post is a strict body of session id and request id only, any other field refused 400; it links only a request held in the store that belongs to the posting session (another session's request answers 404 as a missing one), is still pending (409 otherwise), has no item yet (409, backed by the UNIQUE secret_request_id column) and fits under the machine ceiling of 256 linked requests (429 secret_request_link_cap otherwise), checked under the session lock in the item's transaction; the link itself is made after the item's commit, outside the session lock, and a link refused then (the request lapsed, 409, or the ceiling reached, 429) removes the committed item, up to 3 tries, and the post answers with that link error; an item whose removal still fails stays open naming a request the store no longer holds until the next sweep pass withdraws it; nothing can approve it meanwhile, and one error log carries its item and request ids and the database error, never a line; the item's title, body and options are fixed server text, never caller text, so the item carries no line or hash. POST /api/queue/items claims 0 to 8 unique UUIDs only where the uploader is the posting session, unused and from the last day, in the post's own transaction; an owner upload, another session's upload or a lost race answers the same as a missing id and the post records and links nothing; a secret-approval item takes no attachments. A report's or decision's title, body and option text pass the install's secret scanner before any lock or row: a match is refused 422 secret_match naming at most the pattern code, never the text, and a scanner that cannot run refuses the post 503 scan_unavailable; a secret-approval post carries no session text to scan. While the owner has notifications on in a browser, an open item posted here can lead to an outbound message: the monitor's own sender, never this route, reads the waiting items and sends each subscribed browser, encrypted and through the one push host fixed in the code, the counts of waiting items by kind and, when one item is new, its kind and number, never a title, body, option, name or path; at most one attempt a minute per browser; a secret-approval item counts only while the store holds its request linked, a probe session's item never, and with no browser subscribed nothing is sent." },
  { route: "GET /api/queue/items/:id", cls: "agent", reason: "no page call site; called by scripts/atrium-queue.sh and hooks/queue-turn-end-check.sh; work function read (getItemOrThrow): returns one item only when it belongs to the named session, another session's item answering the same as a missing one; returns, unless the owner removed the item or sent its answer to another session, the owner's answer, option code and free text, and the owner's images linked to the item, an answer's images among them, as image views carrying their absolute file paths inside the queue image folder, plus the session's own uploads linked to the item as id and label only, never a path; no upload of another session and no upload not linked to this item is returned; says whether an earlier delivery of the item went unacknowledged, read from its delivery rows, never from text; stamps a relay's first fetch; no credential beyond a named session id. Point (4) reads: an agent-class route returns an upload only when it is linked to an item of the asking session (the owner's images there as image views with their file paths, the session's own uploads as id and label only) and never returns, as bytes, id or path, an upload by another session or an owner upload not linked to that session's item. An item the owner removed or sent on returns a fixed notice and the withdraw reason, with no answer code, no answer text and no owner image, and for an owner message no title and no body either; an item sent on to the named session says that another session wrote its question, and names neither that session nor its uploads." },
  { route: "POST /api/queue/pending", cls: "agent", reason: "no page call site; called by scripts/atrium-queue.sh only; work function read: claims up to 20 of the named session's answered items, a missed approval past its re-offer limit left out, and withdrawal notices per call, a notice being the monitor's own withdrawal of an item whose scan-approval request is gone or an item the owner removed or sent to another session, never the monitor's withdrawal of a permission prompt, a wait poll refused unless the session is live for its pid, a wait poll leaving out a notice with three or more missed deliveries; a wait poll whose query asks for it stays open until the session has something to claim, for as long as it asks and 25 s at most beside the time of its reads, each read checking the session and pid again before it claims and claiming nothing for a caller already seen to have left; an item claimed for a caller whose leaving the monitor did not see is a missed delivery; one is held per session over this route and POST /api/queue/pending/count, a newer request that asks to be held and passes the check ending the older, and 64 in the monitor, one past them answered at once; while it waits it holds its connection and none to the database; it ends with its caller or its listener; a plain pull is never held; returns ids and source facts only, no answer and no text, and a notice's source is never the owner; a remote caller could claim another session's answered items and notices" },
  { route: "POST /api/queue/items/:id/ack", cls: "agent", reason: "no page call site; called by scripts/atrium-queue.sh only; work function read (ackItem): under the session's row lock, takes only a msg id of a delivery of the named session's own item; answers first once, for the ack that moves an item in delivery to delivered; on a withdrawn item that carries a notice, answers first once and only for a delivery that carried the notice, so an earlier delivery of an answer or order the owner removed or sent on answers already_handled; returns no text; no credential beyond a named session id" },
  { route: "POST /api/queue/items/:id/withdraw", cls: "agent", reason: "no page call site; called by scripts/atrium-queue.sh only; work function read (withdrawItem): under the session's row lock, withdraws the named session's own decision or report while it is neither in delivery nor closed; an owner message, a relay, an answer the owner sent on to this session and a permission prompt shown by the monitor are refused 409; drops a secret-approval item's held request once the withdraw commits; no credential beyond a named session id" },
  { route: "GET /api/queue/owner/items", cls: "page", reason: "page calls it; handler read: profile, session id, cursor and limit 1-200 validated and bound; returns each non-terminal item of a non-probe session - title, body, options, the owner's answer text, image views and resume records, its session's full id and 8-character id prefix, absolute working and config directories and permission hint, plus the installed CLI path; a relay copy is listed while it is neither terminal nor redacted, in the same view as the relay thread of GET /api/queue/owner/orders - its peer-written text, hop, parent relay id and send time, sender and parent-sender id prefix, profile label, self-declared name and directory tail, the recipient's first fetch time and the lapse time as stored, no deviation and no Resend; a redacted relay is never listed, so no marker and no redaction fact is returned here; no relay row and no relay field the relay thread does not return; a secret-approval decision adds its request's facts from the in-memory store while the store holds the request, pending or approved — state (pending, approved or gone), line count, expiry time, the target path, the rule, the requesting agent type and the request id, which authorizes no route — never a line, a hash, the session id or the agent id; once the request is gone, only the state; every image view marks whose upload it is, the owner's or the item's own session's; each item also carries whether Remove and whether Send to another session is allowed now, how many deliveries of its current attempt its session missed and when the last one lapsed, how its session ended, and, on a sent-on item, the number of the item it came from; a permission prompt, stored as an open report, adds its prompt facts, an unauthenticated claim for display only: who waits (the main session, an agent by its type or a teammate's own name with the last characters of its id, or unknown), up to 8 calls, each with tool name, report time, a withheld mark and, for a shell, file, web-address or question call only, a shown part of at most 300 characters (of a shell command its program name alone) whose whole text passed the secret scan, home paths cut, a fixed line for a plan approval, and whether the host's listing confirms the wait now and when it last did; never withheld text, the report id or the host's prompt id; a permission prompt that names a call also carries its agent's held call while that call is open to a deny and none is pressed on it — the call's id, the SHA-256 digest over the host's whole message, its tool name, a shell call's one program name once the secret scan has passed it, and since when it is held — which is what a press of the deny must name, and the card that says which call it is; with no such call it carries the state of the latest deny pressed on it (sent, denied or not taken) with the monitor's fixed words and the pressed call's tool, program name and time; never the held call's whole text, its one-time value or that value's hash; nothing here allows, denies or answers a call" },
  { route: "GET /api/queue/owner/items/:id", cls: "agent", reason: "called by the page on this computer alone (queue.jsx getItemQ via useLandedItemQ): when the address a page was loaded at names an item, as a click on a notification does, the page reads that one item while its loaded rows leave it out, again with each read of the list until the item is no longer open; a registered device's page leaves the read out and the remote listener refuses it, so the class stays agent; handler read: integer id and empty query schema; returns one item's full owner view in any state — the same fields as the owner list, relay text and relay facts included; a secret-approval decision carries the same request facts as the owner list, never a line, a hash, the session id or the agent id; writes nothing — class page only by a new sign-off; the fields for Remove, for Send to another session, for how the session ended and for the item it came from or went to are those of the owner list and the orders threads, and an item the owner removed or sent on keeps its answer and text in this owner view; a permission prompt carries the prompt facts of the owner list while it is open and those of the orders route's kind item once it is closed; among those facts are, while it is open, the held call's id, digest and card or the state of the latest deny, and once it is closed that state alone, with no held call and no program name of the pressed call; never the held call's whole text, its one-time value or that value's hash; the one exception to writing nothing: a look at the held-call store first removes the calls whose hook stopped asking, and each such end writes its one audit row" },
  { route: "GET /api/queue/owner/resumes", cls: "page", reason: "page calls it; handler read: limit 1-50 is the only input; returns the newest resume deliveries with attempt, result, abort reason and background id, each item's id and title, the session's profile label and directory tail" },
  { route: "GET /api/queue/owner/orders", cls: "page", reason: "page calls it from three threads: the Orders thread (kind order) and the one Queue list's Done part (kind item with the profile filter, and kind relay, whose refusal records the list draws as refused rows); handler and schema read: strict query, every value bound (kind order, relay or item; 1-200 session ids; one profile label, item thread only; cursor; limit 1-100, default 30); kind order and relay return every copy of each paged send in every state, a copy to a probe session left out and a send whose every copy went to probe sessions left out whole as the full owner item view — title and body (an owner message, or for kind relay a peer-written relay text, the fixed marker once redacted), answer text, image views, resume records, the recipient session's full id, absolute working and config directories and permission hint; a relay adds hop, parent relay id and send time, sender and parent-sender id prefix, profile label, self-declared name and directory tail, fetch, redaction and lapse times; kind relay adds at most 100 refusal records per page (time, reason code, sender and recipient id prefixes, unresolved count, no text); kind item returns each decision and report in every state but open, withdrawn ones included, of any age, in the same view — title, body, options, the owner's answer code and text, how the answer was made, image views, resume records, the close time and the same session fields — one item per row (no decision or report write sets a send id), so at most 100 a page; a probe session's items left out of every thread; no refusal records there; no field the owner list does not return except, on an item the owner removed or sent to another session, which of the two it was, the time of that act and the number of the new item, and the list stops at delivered, seen and withdrawn while this thread does not; a secret-approval decision adds its request's facts from the in-memory store while the store holds the request, pending or approved — state (pending, approved or gone), line count, expiry time, the target path, the rule, the requesting agent type and the request id, which authorizes no route — never a line, a hash, the session id or the agent id; once the request is gone, only the state; writes nothing; every image view marks whose upload it is, the owner's or the item's own session's; an item the owner removed or sent on keeps its answer and text here, for the owner only; in kind item a closed permission prompt, stored as a report, adds the prompt facts of the owner list, an unauthenticated claim for display only, without the shown part of any call, which its closing dropped, and never as confirmed now, only when the host's listing last confirmed the wait; where a deny was pressed on it, it also carries the state of the latest one (sent, denied or not taken) with the monitor's fixed words and the pressed call's tool name and since when that call was held, its program name dropped by the closing; no held call is offered here, and never a held call's id, digest, text, one-time value or that value's hash; the one exception to writing nothing: a look at the held-call store first removes the calls whose hook stopped asking, and each such end writes its one audit row" },
  { route: "POST /api/queue/owner/items/:id/answer", cls: "page", reason: "page function, high-impact kept page by owner decision: the answer counts as the owner's word, approvals included, and for an ended session the sweep starts a local claude process to deliver it; handlers read: option code R1-R9 and one of the item's own, free text on every open decision except a secret-approval item, which takes an option code only, at most 20000 chars, up to 8 unique image ids of unused uploads from the last day taken only beside a code or text, never on a secret-approval item and claimed in the answer's own transaction, so a failed claim or a lost open race records no answer and links no image, bound writes only; the resumed process takes its session id, directory and config directory from the registry row and a fixed text naming item and message ids, never the answer; page-origin stamp required and recorded; the page-origin check refuses a request with neither a same-origin Sec-Fetch-Site nor an allowlisted Origin header and is not a proof of the owner: a local non-browser process that sets either header itself is accepted and recorded with that signal, and for a secret-approval item that answer approves the capture (the disclosed residual, queue item 473; the plan's Honest backing). An owner answer, reply or send claims only owner uploads (uploader NULL); a session upload named there is refused the same as a missing one and nothing is recorded or linked." },
  { route: "POST /api/queue/owner/items/:id/reply", cls: "page", reason: "page function, high-impact kept page by owner decision: the reply counts as the owner's word and for an ended session the sweep starts a local claude process to deliver it; handlers read: open report that is no permission prompt (an open prompt is stored as a report, and a reply to it is refused 409 with no reply stored, so none can pass for an answer to the dialog), text at most 20000 chars, up to 8 image ids of unused uploads from the last day, bound writes only; no value reaches the resume command, directory, environment or text; page-origin stamp required and recorded. An owner answer, reply or send claims only owner uploads (uploader NULL); a session upload named there is refused the same as a missing one and nothing is recorded or linked." },
  { route: "GET /api/queue/owner/sessions", cls: "page", reason: "page calls it; handler read: optional profile filter bound, at most 200 rows; returns full session ids, names, profile labels, absolute working directories, state and exit reason, waiting flag, item counts and the resume marker time" },
  { route: "POST /api/queue/owner/messages/send", cls: "page", reason: "page function, high-impact kept page by owner decision: one owner message per target, up to 20 registered sessions, and for each ended target the sweep starts a local claude process to deliver it; handlers read: session ids must be UUIDs of registered rows not replaced, text at most 20000 chars, up to 8 image ids of unused uploads from the last day, an optional send key that must be a UUID and is held by one row under a table-wide unique index, where a repeat within 24 hours of the stored order with the same key, text, recipient set and image list answers with the stored order's send id and item ids and creates nothing, a repeat after those 24 hours is refused with 409 send_key_expired, and any other content under that key is refused with 409 send_key_reused, neither carrying any of the stored order, bound writes only; no value reaches the resume command, directory, environment or text; page-origin stamp required and recorded. An owner answer, reply or send claims only owner uploads (uploader NULL); a session upload named there is refused the same as a missing one and nothing is recorded or linked." },
  { route: "POST /api/queue/owner/images", cls: "page", reason: "page function, high-impact (file write) kept page by owner decision; route and store read: type and size from the bytes alone (PNG, JPEG, WebP, GIF), a header-declared side past 16,384 or area past 50,000,000 pixels refused 422 before any write, 10 MiB route cap, server-made UUID file name in the queue image folder, caller name stored as a label only. POST /api/queue/owner/images stores no uploader and its unclaimed pool counts owner uploads only; session uploads never take room from it." },
  { route: "GET /api/queue/owner/images/:id", cls: "page", reason: "page calls it; route read: serves image bytes with content type from the stored sniffed type only, nosniff, same-origin resource policy and the sandbox CSP on both dispositions; the download flag sets an attachment disposition whose file name comes from the label, stripped of control and path characters, with its extension forced to the sniffed type and a <uuid>.<ext> ASCII fallback; any same-user local process can read any image by id (accepted residual: same OS-user boundary as the folder on disk). Session images keep their metadata (EXIF and text chunks) in slice 1; they reach the owner's own devices only, and a strip is required before any route sends them further. A session's text or PDF file is served only with the attachment disposition, whatever the download flag, text as text/plain; charset=utf-8 and a PDF as application/pdf; a text download keeps its label's allowed extension." },
  { route: "POST /api/queue/owner/items/:id/later", cls: "page", reason: "page calls it; route read: item status transition, empty body schema" },
  { route: "POST /api/queue/owner/items/:id/seen", cls: "page", reason: "page calls it; route read: item status transition, empty body schema" },
  { route: "POST /api/queue/owner/items/:id/resend", cls: "page", reason: "page function, high-impact kept page by owner decision: re-queues the item for a new round of deliveries, up to three before it counts as not received, or one where it is an approval answered more than an hour ago, plus at most one each time its session returns, and, for an ended session, lets the sweep start a local claude process again; handler read: empty body, only an unacked or expired item or a resume-pending one whose attempt is used, refused while the session's earlier resume has not registered, until a sign-off naming another process than the registered one or a sweep pass clears the waiting mark, the pass only once 30 minutes have gone since that resume's claim and since the session's last ack and no item of the session is in delivery; a resumed process that runs on unregistered can then get a second one started beside it; a relay in any state is refused 409 and nothing is written, so a relay is never re-queued or resumed through this route; no caller text" },
  { route: "POST /api/remote/registration", cls: "remote-admin", reason: "loopback only; Sec-Fetch-Site exactly same-origin, the fixed page header only the page's own script sets, empty body, open-rate limit; audit row before the code, no row → no code; code in this response body only, no-store" },
  { route: "GET /api/remote/devices", cls: "remote-admin", reason: "loopback only; same Sec-Fetch-Site and page-header rule although a GET; devices: id, label, created, last seen only, nothing else; no-store" },
  { route: "DELETE /api/remote/devices/:id", cls: "remote-admin", reason: "loopback only; same rule, decimal id, no body; remote.revoke after the revoke, audit failure never blocks it; one device_not_found; the transaction that revokes the device also deletes its push subscription, so a deletion that fails fails the revoke and the device stays registered; no other subscription is touched" },
  { route: "POST /api/remote/devices/revoke-all", cls: "remote-admin", reason: "loopback only; same rule, empty body; remote.revoke with the count only; the transaction that revokes the devices also deletes their push subscriptions, so a deletion that fails fails the revoke and every device stays registered; this computer's subscriptions stay" },
  { route: "POST /api/remote/register", cls: "remote-pre-auth", reason: "remote only; remote Host, pre-auth limit, page-origin signal, 3/min/address and 10/min total before body parse, 1 KiB strict schema; one opaque refusal" },
  { route: "GET /api/remote/session", cls: "remote-device", reason: "remote only; the caller's CSRF value, id and label only; fetch metadata, when present, same-origin; no-store" },
  { route: "POST /api/remote/logout", cls: "remote-device", reason: "remote only; page origin + CSRF, empty body; revokes the gate's admitted device only; one Set-Cookie expiring it; the transaction that revokes the device also deletes its push subscription, so a deletion that fails fails the logout and the device stays registered; no other subscription is touched" },
  { route: "POST /api/remote/off", cls: "remote-device", reason: "remote only; page origin + CSRF, empty body; revokes every device, caller included, and closes the listener even on a failed revoke or audit; marks remote access off in this process before the revoke begins, and until an on begun later has worked or the monitor restarts, its sender starts no push message to a registered device, also when the revoke or the persist fails; the transaction that revokes the devices also deletes their push subscriptions, and while the mark is off each pass of the sender tries to delete any that are left; this computer's subscriptions stay" },
  { route: "GET /api/remote/cli/devices", cls: "remote-cli", reason: "loopback only; fixed CLI header, no fetch metadata, Origin, Referer or Cookie, loopback Host and socket, rate limit, no-store; remote.devices_listed as the CLI; id, label, created, last seen only" },
  { route: "DELETE /api/remote/cli/devices/:id", cls: "remote-cli", reason: "loopback only; same gate, decimal id, no body; the page's revoke act (sockets closed) audited as the CLI; one device_not_found; as in the page's act, the transaction that revokes the device also deletes its push subscription, and a deletion that fails fails the revoke" },
  { route: "POST /api/remote/cli/devices/revoke-all", cls: "remote-cli", reason: "loopback only; same gate, empty body; the page's revoke-all act audited as the CLI; the count only; as in the page's act, the transaction that revokes the devices also deletes their push subscriptions, and a deletion that fails fails the revoke; it does not mark remote access off" },
  { route: "GET /sign-in.html", cls: "remote-pre-auth", reason: "remote only; exact route from a fixed three-file list, GET and its HEAD; Host and failed-session block first, pre-auth limit on every hit; frame denial, HSTS, nosniff, no-cache; meta CSP as written, links only /sign-in.css and /sign-in.js" },
  { route: "GET /sign-in.js", cls: "remote-pre-auth", reason: "remote only; exact route from a fixed three-file list, GET and its HEAD; Host and failed-session block first, pre-auth limit on every hit; frame denial, HSTS, nosniff, no-cache; the sign-in form's script, names no feature; reads one thing from the address, the fragment's one fixed key: the fragment is removed at once by replacing the history entry, the value kept only when it is exactly the code's length and alphabet, set as the code field's value and nowhere else, never stored, logged or sent except in the register POST body the person's press sends; no query read, no auto-submit" },
  { route: "GET /sign-in.css", cls: "remote-pre-auth", reason: "remote only; exact route from a fixed three-file list, GET and its HEAD; Host and failed-session block first, pre-auth limit on every hit; frame denial, HSTS, nosniff, no-cache; self-contained, the shared stylesheets stay behind registration" },
  { route: "POST /api/queue/pending/count", cls: "agent", reason: "no page call site; called by scripts/atrium-queue.sh (listen step, run by hooks/queue-listener.sh) only; handler read: strict session id and pid body, refused unless the named session is live for that pid, returns the count and first 200 ids of that session's answered items, a missed approval past its re-offer limit left out, and of its withdrawal notices with fewer than three missed deliveries, a notice being the monitor's own withdrawal of an item whose scan-approval request is gone or an item the owner removed or sent to another session, never the monitor's withdrawal of a permission prompt, claims nothing, marks the session waiting in memory while a request of it is held, on this route or on POST /api/queue/pending, and for 10 s after each accepted read; a request whose query asks for it stays open until the session has something to claim, for as long as it asks and 25 s at most beside the time of its reads, the session id and pid checked again at every read; one is held per session over both routes, a newer request that asks to be held and passes the check ending the older, and 64 in the monitor, one past them answered at once; while it waits it holds its connection and none to the database; it ends with its caller or its listener; no credential beyond a named session id and pid, so a local process that names them can end that session's held request or take a place, which leaves the session's script asking every 5 s" },
  { route: "POST /api/remote/access/on", cls: "remote-admin", reason: "loopback only; Mac page gate: root Host allowlist, Sec-Fetch-Site exactly same-origin, the fixed page header only the page's own script sets, empty body; 5/min shared with trust, refused 409 while any access act runs; remote.access_requested row before any step, naming that a trust of the network shown may follow, no row → no step; refused unless the confirm value in the x-glass-atrium-confirm header names a read no more than 120 s old, unused, that showed the network read at the act; one read per act; fixed-argv write step, no request value, then this process reopens the listener from the settings the step rendered, the old listener's close and the new one's open each waiting at most 5 s, a failed or timed-out apply answers start_failed and reopens nothing until restart; trusts only the network shown, only when not yet trusted, re-matched before that step; the trust step takes the shown network in fixed argv positions, format-checked, reads the network itself and writes nothing when it differs; outcome rows carry outcome and trusted count only, an act that throws still gets its error outcome row; page-origin stamp recorded, not a check; marks remote access on in this process once the reopened listener's network watch has started, whether or not the listener could open on the present network, and from then on the sender serves each registered device that holds a push subscription; an off asked for since the act began keeps the mark off; an apply that fails, that of its trust included, turns a mark of on into not known, in which the sender starts no push message to a registered device and does not clear the devices' subscriptions as it does while the mark is off, and leaves a mark of off as it is" },
  { route: "POST /api/remote/access/off", cls: "remote-admin", reason: "loopback only; same Mac page gate, empty body; reduce-only, its own path, never the device's POST /api/remote/off; 10/min own budget, queued behind an act in flight, never refused for one; request row tried first, its failure never stops the off; persists off through the fixed-argv step, revokes every device through the shared revoke-all act (sockets closed), closes the listener, each step running when another fails or stalls: the request row, the revoke and the close each wait at most 5 s, the persist its own step timeout, a timed-out step counted as failed; a persist that did not write also writes the device-off marker, so a restart stays off; remote.access_disabled with the count and the failed steps; a failed step → 500 naming it; marks remote access off in this process before any of these steps, and until an on begun later has worked or the monitor restarts, its sender starts no push message to a registered device, also when a step fails; the transaction that revokes the devices also deletes their push subscriptions, and while the mark is off each pass of the sender tries to delete any that are left; this computer's subscriptions stay" },
  { route: "POST /api/remote/access/trust", cls: "remote-admin", reason: "loopback only; same Mac page gate, empty body; limit and single-flight shared with on; remote.access_requested row before any step, no row → no step; refused unless the confirm value in the x-glass-atrium-confirm header names a read no more than 120 s old, unused, that showed the network read at the act; one read per act; fixed-argv write step takes the shown network in fixed argv positions, format-checked, no request value, reads the network itself and writes nothing when it differs; changes the trusted list only, never enabled, never the access-state file; reopens the listener only when access is already on and no device off holds, its close and open each waiting at most 5 s; already trusted → 409, nothing written; remote.network_trusted with outcome and trusted count only, an act that throws still gets its error outcome row; never marks remote access on in this process, but an apply that fails turns a mark of on into not known, and no registered device is then sent a push message until a later on or a restart marks it on again; it deletes no push subscription" },
  { route: "GET /api/remote/access/network", cls: "remote-admin", reason: "loopback only; same Mac page gate although a GET, and its HEAD; 20/min; no caller input; runs the fixed network reads; returns the router address the server read, the link kind (wifi, wired, unknown), whether this network is trusted and a one-use confirm value, no hardware address, no interface; the one response that carries a gateway address, for the confirm only; keeps the identity it read under that value in process memory, an entry past 120 s never honoured and dropped at the next read → an on or trust carrying that value acts on that network or refuses; no audit row; no-store" },
  { route: "GET /api/remote/setup", cls: "remote-admin", reason: "loopback only; same Mac page gate although a GET, and its HEAD; 60/min, overlapping reads share one run of the network commands; no caller input; field by field: on in effect (on in config and no device off), off by a device, listen reason of that effective state, router read or not, this network trusted or not, trusted count, answering or not, the .local name, the interface address, the remote port, the device limit, the CA fingerprint (SHA-256 over the encoded certificate the download serves); no gateway or hardware address, no key path; writes nothing; no-store" },
  { route: "GET /api/remote/certificate", cls: "remote-admin", reason: "loopback only; same Mac page gate although a GET, and its HEAD; 10/min; no caller input; one constant file, the public CA certificate in the fixed data dir, no other file read; 404 when missing, holding a private key marker, or anything but exactly one CA certificate; served re-encoded from the parsed certificate, the same certificate the fingerprint covers, as an attachment with a fixed name and type; no-store" },
  { route: "POST /api/queue/peers", cls: "agent", reason: "session route, never a page function: any request carrying a browser signal is refused 403 before the body is parsed (guard function not opened); called by the session ops library (sessions tool and CLI); handler read: session-id body, 404 for an unregistered caller; returns the live, listed sessions other than the caller — 8-character id prefix, shown name, profile label, directory tail, state and waiting flag, never a full id; writes nothing; no credential beyond a named session id, so a remote caller could list this Mac's sessions as any session" },
  { route: "POST /api/queue/relay", cls: "agent", reason: "session route, never a page function: any request carrying a browser signal is refused 403 before the body is parsed (guard function not opened); called by the session ops library (relay tool and CLI); handler read: sender must be a registered, live, non-probe session; recipients resolved by id prefix or shown name against the live listed peers only; envelope-token check, then the install's secret scanner on raw and normalized text before any lock; one transaction under a machine-wide lock: 60 copies per sender, 20 per pair and 120 per machine in a rolling hour, hop bound 24 over 24 hours, counted from the highest-hop relay received since the last acked owner answer or message, or, for the first answer that names a relay received in those 24 hours, from that relay where that is lower; an already answered or older relay, named to its sender, counts as naming none; naming anything but a relay the caller received, or sending to any but that relay's sender alone, is refused with one code that confirms no item, linked docs must exist, one relay item per recipient or none; each refusal with a relay reason code recorded (awaited) with sender, resolved recipients, reason code and unresolved count, never text, until 20 such records stand for the sending session id in a rolling hour; past that, its calls are refused unchecked and only the first in that hour is recorded; an unregistered sender or an unknown linked doc is refused with another code and leaves only the general audit row, not awaited; a sent relay replies with the send id, the hop, whether it is the last hop, item ids and id prefixes only; a refusal with a relay reason code replies with that code and its fixed message, plus the candidates' id prefixes and shown names for an ambiguous recipient, or the scanner's pattern code, null when it names none, for a secret match; body schema not opened; no credential beyond a named session id — a remote caller could put text before any live session as any session with no owner act" },
  { route: "POST /api/queue/owner/items/:id/redact", cls: "page", reason: "page function, high-impact (irreversible) kept page by owner decision: redaction is an owner route, never a session one; handler read: integer id and an empty body schema, so no request supplies replacement text; one bound update replaces a relay's title and body with the fixed server marker and stamps the time and the original body length; first wins (409 on a second call, nothing changed), every other kind refused 409; sender, recipient, send id, hop, parent, linked docs and delivery state untouched; the audit row carrying the page-origin signal is written in the same transaction, so no redaction stands without its record; page-origin stamp required" },
  { route: "PUT /api/model-config/agents", cls: "page", reason: "page function (Models screen, Apply to the ticked agents, sent on that press only), high-impact (writes the model and effort lines of agent files in the live install) kept page by owner decision; page call site read: one PUT whose body is the ticked agents' names, the chosen model (from the roster or 'inherit'), the chosen effort (one of five levels or 'release') or both, and for each name the pin the list showed beside a model and the effort level it showed beside an effort; file names, role lines, pins, effort levels and refusal reasons rendered as text; handler read: strict body of agent names, a model, an effort or both, and for each name the value the page showed of each field sent and of no other; a name selects an entry of the server's own folder list (top-level files of one name pattern, a file with no registry row included) and no request text reaches a path; a target resolving outside the agents folder refused; a model is 'inherit' or a pricing-roster id, an empty roster refused, and an effort is one of the five levels or 'release', an effort-only request passing without the roster; only the frontmatter model and effort lines the request names set or removed, never another key or the body, checked on the re-read text and the file re-read before the rename, two lines of a named key refused, a moved pin or level left as it stands, the updater's stored release copy used only when its SHA-256 equals the installed manifest's hash, 'release' or a level equal to that copy's putting back the copy's own line, any other level written as a plain effort line, 'release' removing the line where the release ships none or the manifest does not list the file, and 'release' refused otherwise; refused when the daemon-apply lock is present as the apply starts (tested once, not per file); names capped at the folder's count, 60 requests a minute and one apply in flight, both shared by the two listeners; audit intent row awaited before the handler, each agent's old and new value of each field sent (pin, effort level) recorded on the close (best-effort); page-origin stamp required and recorded; the folder of the stored copies asked of the updater's library by the same fixed child process as GET /api/model-config, no request value in it, 5 s limit each: once for the list in the answer and once more before the writes when an effort is sent, and without its answer 'release' is refused for a shipped agent while a chosen level is written as a plain line" },
  { route: "POST /api/queue/scan-approvals", cls: "agent", reason: "session route, never a page function: any request carrying a browser signal (Origin, Referer, Cookie or a sec-fetch header) is refused 403 before the body is parsed (the relay route's guard); called by the secret-scan hook only; handler read: strict body of session id, absolute path, rule, agent id and type, and the captured lines each with its SHA-256, an unknown key answered without its name; the in-memory store refuses a rule other than SEC-013, more than 16 lines or 4096 bytes, a line holding an LF or a lone surrogate, a hash that is not its line's, and a session at 8 or the machine at 64 unlinked pending requests; the lines are held in process memory only, never the database, a log or an item; replies with the request id only, the same id for a repeat of a pending capture; logs the request id only; absent from the remote listener; no credential beyond a named session id — a local process without a browser signal could fill the request caps or register lines as any session; an approval is made only by an owner answer on the page-origin-checked answer route, which refuses a request with no page-origin header and an unregistered remote device, but a local process that sets a same-origin Origin or Sec-Fetch-Site header itself can answer as the owner and so approve its own capture (the disclosed residual, queue item 473)" },
  { route: "POST /api/queue/scan-approvals/consume", cls: "agent", reason: "session route, never a page function: any request carrying a browser signal (Origin, Referer, Cookie or a sec-fetch header) is refused 403 before the body is parsed (the relay route's guard); called by the secret-scan hook only; POST only, no GET route, nothing read from the query string; handler read: strict body of session id, absolute path, rule and line hashes, never a line, an unknown key answered without its name; passes only on an unexpired approved request of that session, path and rule whose hash set equals the one sent, removed from the store in the same synchronous step, so of two concurrent consumes one passes; replies with decision pass and the request id, or 409 with a fixed refusal code and decision refuse; logs the request id only; absent from the remote listener; no credential beyond a named session id — a local process holding the session id, path and approved hashes could spend an owner's approval; this route never creates one, but such a process could also forge the owner's answer that creates it (queue item 473)" },
  { route: "GET /api/queue/owner/items/:id/scan-approval", cls: "page", reason: "page class by owner decision (queue item 480: the registered phone may read and approve); page call site: the item sheet's scan read (queue.jsx readScanLinesQ via useScanReadQ), which fetches once when the sheet of a pending secret-approval item opens or the owner presses Retry, never at list load and never for an item that is expired, gone, answered or withdrawn; the reply is held only in that sheet's component state and dropped when the item stops being pending, when the sheet closes or changes item, and before every new read; it is never written to the list state, drafts, web storage, the URL or a log, and the one service worker the page registers, the notification worker, handles no request and controls no page, so it neither sees nor keeps the reply; handler read: integer id and empty query schema; for a secret-approval item whose request is pending, returns the server-computed display form of each captured line (text runs, invisible and look-alike code points as U+ marks, the value's cue, length and character classes, the line hash), the target path, the rule and the requesting agent type; 404 for an unknown item or one that is not a scan approval, 409 once the request is approved, declined, expired or used; cache-control private, no-store on every reply this handler sends, its 400s included; writes nothing; the one route that returns a captured line, which may be a real secret: reachable by the Mac page, by a registered phone by the owner's choice, and, as with the other owner reads, by any local process" },
  { route: "POST /api/queue/attachments", cls: "agent", reason: "agent class, loopback only, refused on the remote listener; reads no path; an image's type from the bytes alone (PNG, JPEG, WebP, GIF), and a label with an image extension whose bytes are no image refused 415 unsupported_image; any other upload is taken only as the text file (UTF-8 with no control character but tab, form feed and line breaks, at most 1 MiB) or PDF (its signature checked, at most 10 MiB) that the label's extension names from a fixed allowlist with no markup kind, its text passed through the install's secret scanner before any write and refused 422 secret_match on a hit or 503 scan_unavailable when the scan cannot run, and anything else refused 415 unsupported_file or file_content_mismatch; a header-declared side past 8,192 or area past 25,000,000 pixels, or an animation past 100 frames or 100,000,000 frame-pixels, refused 422 before any write; 10 MiB route cap; server-made UUID file name in the queue image folder; label stored as a one-line label only; uploader session id stored; per-session 16 files / 80 MiB, machine-wide 50 files / 200 MiB and linked total 2 GiB checked under one lock before any write; the session id names a registered session and is no credential: any local process naming it uploads as that session. A session's images are not scanned for secrets: a screenshot can show a secret and nothing on the server can find it; never attach an image that shows a credential, token, key or personal data. Session images keep their metadata (EXIF and text chunks) in slice 1; they reach the owner's own devices only, and a strip is required before any route sends them further. Text and PDF files are admitted only under the byte scan above; a PDF's compressed streams are not readable by it." },
  { route: "POST /api/queue/owner/items/:id/remove", cls: "page", reason: "page function, high-impact (irreversible) kept page by owner decision, a registered device included: ends one queue item that has nowhere to go or whose session missed a delivery of it; handler read: integer id and an empty body schema, so no request supplies a text, a reason or a second item; the rule is re-checked under the posting session's row lock, where the item's deliveries are read too: for an ended or replaced session an open decision, an answered, unacked, held, expired or resume-pending decision, report or owner message, or one whose latest delivery lapsed and is not settled yet, and for a live or stale session only an unacked or expired one, or one with a missed delivery of its current attempt, a later delivery in progress included; any other delivery in progress, a relay, an open report, an item a live session still waits on with no missed delivery and an item already closed are each refused 409 and nothing is written; the item turns withdrawn with a fixed reason naming the owner and the time of the act, by one update guarded on the status read; it approves nothing, answers nothing and starts no process; the posting session can then read a fixed notice only, never the answer, an owner message's text or the owner's images; a secret-approval item's held request is dropped once the removal commits; the audit row, with the item, its former state and the page-origin signal and never text, is written in the same transaction, so no removal stands without its record; page-origin stamp required" },
  { route: "POST /api/queue/owner/items/:id/send-on", cls: "page", reason: "page function, high-impact kept page by owner decision, a registered device included: hands the owner's recorded answer, an approval included, to one other session, where it counts as the owner's word once; handler read: integer id and a strict body of one receiving session id, a UUID, so no request supplies a text, a reason, an answer or a second receiver; the rule is re-checked under both sessions' row locks: only an answered, unacked, held, expired or resume-pending decision or report of an ended or replaced session that carries an owner answer with its answer record; an owner message, a relay, an open item, a secret-approval item, a delivery in progress, an answer with no record and an item already closed or sent on are each refused and nothing is written; the receiver must be another session that is live, listed and no probe; one transaction creates one new item of the same kind for the receiver with the question, options, approval flag, linked documents, answer, answer time, answer record and the owner's images as stored, never the former session's uploads, links it to the original under a unique key, so an item is sent on once, and turns the original withdrawn with a fixed reason and the time of the act; the former session can then read a fixed notice only, never the answer or its images; the receiver's tools state that another session wrote the question and that the owner sent the answer; a receiver that ends before it takes the item is treated like any ended session, so the sweep may start a local claude process to deliver it, and no value reaches the resume command, directory, environment or text; the audit row, with both item ids, both session ids and the page-origin signal and never text, is written in the same transaction; page-origin stamp required" },
  { route: "POST /api/queue/permission-prompts", cls: "agent", reason: "The permission hook of a session on this computer reports that the session, or an agent inside it, waits at a permission prompt. The report is an unauthenticated claim any local program can make, so it is for display only: it can raise, update or replace only the prompt item of that same session and agent, within a limit per session and in total. The ids are checked, and the one short field is scanned again here and withheld unless it is clean. It allows, denies and answers no prompt, creates no instruction, answer or approval, and wakes no session. While the owner has notifications on in a browser, an open prompt item can also lead to a notification there, a false report's included: it shows the kind and the counts of waiting items and carries at most the item's number, never the session, the agent, the tool or the short field, at most one attempt a minute per browser." },
  { route: "POST /api/queue/permission-prompts/end", cls: "agent", reason: "The permission hook of a session on this computer reports that the session, or one agent inside it, no longer waits at a permission prompt. The report is an unauthenticated claim any local program can make, so it can close only the open prompt item of that same session and agent, and a false one can hide a prompt that still waits at the terminal. It touches no other kind of item, allows, denies and answers no prompt, creates no instruction, answer or approval, and wakes no session." },
  { route: "POST /api/queue/held-calls/open", cls: "agent", reason: "session route, never a page function: any request carrying a browser signal (Origin, Referer, Cookie or a sec-fetch header) is refused 403 before the body is parsed (the relay route's guard), and no reply sends a cross-origin permission; no page call site; written for a permission hook, and none calls it yet; an unauthenticated claim: nothing in it allows, denies or answers a call; handler read: the body is the host's event as raw bytes, at most 1 MiB, a longer one cut off 413 with no held call touched; its SHA-256 comes in a header; the session is read from the bytes; refused while the answer settings, read by their fixed path, say off, and for a session that is not registered and live; the in-memory store then refuses bytes that do not hash to the digest, no permission request of the host, a name given twice outside the tool input, and a call past its session and machine caps; a call taken closes the older one of the same session and agent, and one past a cap does so too; replies with a new id and a new 32-byte one-time value, marked no-store: the value stands in that reply alone, the store keeps its SHA-256, and no reply, log line, audit row or error repeats it; call bytes stay in process memory and reach no reply of this route, log line, audit row or error; the whole call stands in the owner's view on this Mac alone (its own row), and the owner's item reads get the call's id and digest, since when it is held, its tool and a shell call's program name, that name searched for a secret first; the audit row names the session and the call id; a call taken starts looks at the host's session listing (a fixed program and arguments, no shell, one at a time, each at most 3 seconds), and a call inside an agent that none of them shows at a prompt within 3 seconds is let go to the terminal; absent from the remote listener; no credential beyond the session id in the bytes, so a local process can hold a call nobody made, close a real one by naming its session and agent, or fill the caps, after which the question stands at the terminal alone" },
  { route: "POST /api/queue/held-calls/ask", cls: "agent", reason: "session route, never a page function: any request carrying a browser signal (Origin, Referer, Cookie or a sec-fetch header) is refused 403 before the body is parsed (the relay route's guard), and no reply sends a cross-origin permission; no page call site; written for a permission hook, and none calls it yet; handler read: strict body of the call's id and its one-time value, any other key refused without its name; the value is compared by its SHA-256 in constant time; the right one keeps the call held another 15 seconds; replies, marked no-store, whether the call is held, or its deny still on the way, and whether a recorded deny of the owner waits to be collected, both no for an unknown call and a wrong value alike; changes and uses up no answer; writes no audit row, the hold's start and end having one each; the session's state is not read, so a forged end report ends no hold; absent from the remote listener" },
  { route: "POST /api/queue/held-calls/collect", cls: "agent", reason: "session route, never a page function: any request carrying a browser signal (Origin, Referer, Cookie or a sec-fetch header) is refused 403 before the body is parsed (the relay route's guard), and no reply sends a cross-origin permission; no page call site; written for a permission hook, and none calls it yet; handler read: strict body of the call's id and its one-time value, any other key refused without its name; hands out one thing alone, the deny the owner pressed for exactly this call, with the call's id and digest for the hook to compare; only once its press is on record, at most 10 seconds from then and never past the hook's lapse; the value is compared by its SHA-256 in constant time; the deny leaves the store in the step that finds it, so of two collects one gets it; nothing to collect reads alike for an unknown call, a wrong value, a deny already taken and a call never pressed, and uses nothing up; the reply is built with that one fixed answer, so no allow can leave here; replies are marked no-store; a deny taken is marked on the queue item; writes no audit row of its own, the press and the end of a hold having one each; absent from the remote listener" },
  { route: "GET /api/queue/owner/held-calls/:id", cls: "agent", reason: "owner route for the page on this Mac alone, classed agent so the remote gate refuses it to a registered device before the handler runs; no page call site yet; the host allowlist, the page-origin hook and the page session stand before it as before every owner read; handler read: a call UUID and an empty query; returns the view of exactly that call from the bytes the in-memory store holds: its id and digest, when it was opened, the session id marked as not proven, the end of its agent id, how often that agent's calls ended by reason, the answers the call's own bytes leave possible with the reasons they leave the deny alone (a name given twice, a text with a secret's shape, too long to scan or not scannable, a call inside an agent, a notebook edit, any tool but the shell, write and edit tools, a call too large to show), and every field as text runs with hidden characters as U+ marks, look-alike, punctuation and symbol characters outside ASCII flagged and right-to-left letters in runs of their own; a main-agent call whose session the host lists as other than interactive leaves the deny alone too, and a session no listing has named yet is not judged; an allow in it is no permission: a host version without a fitting mark, a recorded change to the harness files and the owner's settings are not judged here, and whatever releases an allow must judge them; a call past the view's piece limit (owner-views.ts, CALL_VIEW_LIMIT) is said to be too large, with its piece count, no text and the deny alone; bytes that are not one whole call are said to be unreadable, with no text, no digest and no answer; the text may hold a secret and is shown whole or not at all, the scan for one only removes the allow; the one-time value has no field in it; a call that closed, also during the scan, returns its reason and counts without text, an id unknown or closed long ago 404; cache-control private, no-store on every reply this handler sends, its 400s included; writes nothing and no audit row of its own, but like every look at the store it first removes the calls whose hook stopped asking, and each such end writes its one audit row; allows, denies and answers no call" },
  { route: "POST /api/queue/owner/held-calls/:id/press", cls: "page", reason: "the owner's deny of one held permission call, from the page on this Mac or a registered device; no page call site yet; page-origin stamp required, with the page session on this Mac, and at the remote listener a device session with the page's token; handler read: a call UUID and a strict body of the digest that was shown and the answer, any other key refused without its name; an allow is always refused (403, with a reason of its own for a call in a background session; 409 at the level off), and nothing behind the route can store, release or return one; refused at the level off, for a call that is closed, no longer asked for, already pressed, not known or without one whole tool call in its bytes, and for a digest that is not the held call's, each with its reason, none with text of the call; a call only too large to show still takes the deny; the press is recorded first (append-only, one per call, the door and the device the gate admitted, the call named by the SHA-256 of its one-time value), then the deny waits in memory at most 10 s and never past the hook's lapse, for that call's hook alone and once; a failed record releases nothing; the reply says only whether the deny waits for its hook or the hook stopped asking while the record was written, and the one-time value stands in no reply, log line or row; the queue item keeps the call's id, its tool, its program's name until the item closes, since when it was held, and whether the deny was collected; the owner list (GET /api/queue/owner/items) hands a registered device what a press must name, the call's id and digest, with the card, while GET /api/queue/owner/items/:id and the whole-call view stay refused to it; cache-control private, no-store on every reply this handler sends, no-store at the remote listener; one audit row with the call's id, the door and the device id, beside the one that every end of a hold writes; the page-origin check is no proof of the owner: a local process that sends the page's own signals, the page session among them, can press a deny, which refuses one call and allows none" },
  { route: "GET /api/queue/owner/line", cls: "page", reason: "page calls it; handler read: empty query schema, so no value of a request is used; starts the install's own scripts/ga-wait.sh with list as its one fixed argument, without a shell, from the root folder, with a home folder and a fixed program path as its whole environment, one call at a time per listener; at 10 s or past 1 MiB of output the call's whole process group is killed and the read fails at that moment, without waiting for its end; an answer serves every read for at most 10 s and stays in process memory until the next one replaces it or an owner's raise at the same listener drops it; returns who holds a lock or a heavy slot and who waits for one, in the order the script gives: the lock's name, the project's name (a word of the owner's own setting, the name of the repository's folder or, outside a repository, of the folder the call was started in, or none), the time since when, a holder's state (held, uncertain or damaged) and a waiting call's place; a damaged record has neither project nor time, and its lock's name is the record's file name without its ending; lock and folder names are free text chosen by sessions: unauthenticated, for display only, not scanned for secrets, each its last path part alone, cut to 64 characters, control, format and default-ignorable characters marked or removed; a folder's name can name a client, a private repository or the user of this Mac; has no field for a path, a session, an agent, a process number or a command; a listing that fails, is late or has another shape answers 500 with a fixed code and never an empty line, its cause in the server's log alone; a waiting call the script cannot read or put in order is left out without an error; every answer of the handler is private, no-store, no-store at the remote listener; the script's list form changes no record, takes no lock and moves nobody in the line" },
  { route: "POST /api/queue/owner/line/raise", cls: "page", reason: "page function, a registered device included by owner decision: moves one waiting call to the front of the machine's waiting line; page-origin stamp required, with the page session on this Mac, and at the remote listener a device session with the page's token; handler read: a strict body of three values the page shows of the call, a lock's name, a project's name or none, each 64 characters at most, and a UTC time, any other key refused without its name; the three are compared with the line and go nowhere else: into no path, command, file, reply or log line, and the audit row takes the lock from the line's own record, never from the request; reads the line by the same one fixed call as the read of the line, shared with it, one call at a time per listener, each ended at 10 s or past 1 MiB, and called again whenever a raise was written while it ran; a call that no longer waits is refused 409 and no raise is written; where the line cannot be read, the raise cannot be written or no later time is left for it, the act is refused 500 and no raise is written; of two calls with the same three values, the one further back moves; writes one file of two lines, the start of the waiting process as the script gave it and the time of the raise, beside the call's entry in the line's folder of this account, under a name made of the entry's own, checked to be digits and one hyphen; whole by a rename, readable by this account alone, and only where the line's folder and its entries folder are this account's own and no links; takes no lock; changes no entry and no lease, and starts and ends no process but its own call that reads the line: whoever holds a lock or a heavy slot keeps it; a raised call goes before every call that waits for the same lock, or like it for a heavy slot, and was not raised or whose raise carries an earlier time, except that one without a fresh sign of life stays behind; each raise of a listener carries a time later than the last one it gave and than every raise its look at the line showed, and a listener writes its raises one after another, in that order; listeners do not know each other's last time, so of two presses at two of them the later one can get the same time or an earlier one or, on the same call, be written over by the other, and then the times that stand in the line decide, for equal ones the project order and the arrival, not the later press; the raise ends with the call's wait; one written for a call that ended meanwhile raises nothing and is cleared by the next waiting call; the audit row is awaited before the handler, no row means no raise; its close, after the answer and best-effort, adds for a raise that was done the lock, the entry (its number of arrival and its process number) and the page-origin signal, for one refused or failed at most the signal, and never the project; the handler's reply says only that it is done, or a fixed code, with a fixed sentence where the call no longer waits and, for a refused body, what is wrong under each expected key, never a value or an unexpected key's name; every answer of the handler is private, no-store, no-store at the remote listener; the page-origin check is no proof of the owner: a local process that sends the page's own signals, the page session among them, can raise a call, and one that writes the line's folder itself needs no route; a raise changes the order of the line alone" },
  { route: "GET /api/queue/owner/changes", cls: "page", reason: "page calls it, a registered device included by owner decision: the Queue page alone, one stream for each open page while its tab shows; an event stream that says that something in the queue changed, and the page then reads what through the routes it already uses; the Host allowlist and the page-origin check stand before it as before every owner read, with the page session on this Mac, and at the remote listener the device gate with its request limit; handler read: empty query schema, so nothing of a request is used but its method and the id of the device the gate admitted; a stream carries two fixed texts and nothing else, a change mark and a heartbeat, the latter at the opening and every 20 seconds: no item, session, project, id, count or time; a mark is sent once an act of this monitor has saved a change to an item, a delivery or a session, so a reader learns the moments of such acts and, by counting, how many there were, also when its page would not have read and for rows the page does not show, a probe session's among them, but never which act or whose; not every write sends a mark, and the page's own timer finds the rest; open at once are at most 2 for one device, 3 for all callers on this Mac together and 8 on one listener; one more is refused 429 and the open ones go on, so callers that hold the places leave another page on its timer: on this Mac one local process can, at the remote listener only several devices together; a stream ends by itself after 15 minutes and leaves its place, and the next one passes every check again; until then no check is repeated, but it ends sooner when its caller leaves, when its listener closes and, with its connection, when its device is removed, except where the device was looked up just before the removal and the connection was not listed yet: that stream can go on to its end; a stream holds one connection, no database connection and about 1 KiB of unread marks at most, beside the connection's own buffers; a caller that stops reading gets no further mark once these are full, and its connection can then outlast the stream; a HEAD request gets the headers alone and opens no stream; the handler reads and changes no row, and at the remote listener the gate's lookup moves the device's last-seen time at the opening alone; no audit row and no log line for an opening, a heartbeat or an end, so no record shows that a device listens; a caller that is not the monitor's page leaves a warning in the log, one without the page session or past the number of streams leaves none; every answer of the handler is private, no-store, no-store at the remote listener; the page-origin check is no proof of the owner: a local process that sends the page's own signals, the page session among them, can listen and learns the same moments" },
  { route: "GET /api/queue/owner/push", cls: "remote-admin", reason: "loopback only; the Mac page's gate although a GET, and its HEAD: Sec-Fetch-Site exactly same-origin, the fixed page header only the page's own script sets, this start's page session, no body; returns the monitor's public push key or that none exists or that its file cannot be used, how many browsers are subscribed and how many of them are registered devices, and for each browser of this computer the SHA-256 digest of its push address and whether sending to it stopped or is tried again; never an address, a browser's key or a row number, and nothing of a single device; a strict query of one flag, which the page sends after the owner's press alone, makes the key pair when no key file exists and then deletes every stored subscription first, two at once make one; that deletion commits together with one audit row, which holds how many went and how many of them were registered devices', no row → no key; without the flag nothing is written and there is no audit row; no-store" },
  { route: "POST /api/queue/owner/push/subscribe", cls: "remote-admin", reason: "loopback only; the same gate; strict JSON body of at most 4 KB, a push address and the browser's two keys, an unknown key refused without its name; 10 switches a minute shared with unsubscribe; audit row before the act, no row → nothing stored; refused while no usable key file exists; stores a browser of this computer only for the one push host fixed in the code, a key that is a point of the curve and a shared value of 16 bytes; an address stored for a device or with other keys is refused and stays as it is, an eleventh browser is refused and none is removed for it; a repeat keeps its row and its last announced item; each accepted request asks the monitor to send that browser one test message, and from then on the monitor tells it of waiting items; the audit row holds the page signal and the row number or a fixed refusal code, never the address or a key; replies ok or a fixed code; no-store" },
  { route: "POST /api/queue/owner/push/unsubscribe", cls: "remote-admin", reason: "loopback only; the same gate; strict JSON body of at most 4 KB, either one push address or all; 10 switches a minute shared with subscribe; reduce-only, runs even when its audit row cannot be written; an address deletes this computer's own subscription alone, an unknown address and a registered device's get the same 404 and change nothing; all deletes every subscription, those of registered devices included, never a registration; the audit row holds the page signal and the row number, a fixed refusal code or the two counts, never the address; replies ok or a fixed code; no-store" },
  { route: "GET /api/remote/push", cls: "remote-device", reason: "remote only, and its HEAD; the gate's admitted device alone, no query or body is read; fetch metadata, when present, same-origin; returns the monitor's public push key or that none exists or that its file cannot be used, whether remote access is on, off or not known in this process, and for the caller's own subscription, when it has one, the SHA-256 digest of its push address and whether sending to it stopped or is tried again; never an address, a browser's key, a row number or a count, and nothing of another device or of this computer's browsers; the handler makes no key and writes nothing, the gate's lookup moves the device's last-seen time; a read that fails answers a fixed code; no limit of its own beside the gate's; no audit row; no-store" },
  { route: "POST /api/remote/push/subscribe", cls: "remote-device", reason: "remote only; page origin + CSRF; 10 presses a minute for each device shared with unsubscribe, counted once the gate has admitted the device and before the body is read; strict JSON body of at most 4 KB, either a push address with the browser's two keys or the one flag that makes the key, an unknown key refused without its name; audit row before the handler, no row → nothing stored and no key made; both forms refused with one code unless remote access is on in this process when the handler asks; the device is the gate's admitted one, never a value of the request; a subscription is refused while no usable key file exists, and stored only for the one push host fixed in the code, a key that is a point of the curve and a shared value of 16 bytes; a device removed meanwhile stores nothing; one subscription for each device: another address takes the place of the old one, a repeat keeps its row; an address stored for another device moves here only with the same two keys, one stored for this computer or with other keys stays as it is and is refused with one code that does not say whose it is; the state is asked again once the subscription is stored, and when it is no longer on the reply is that same refusal although the subscription is stored: the sender deletes it while access is off, and while the state is not known it stays, is sent nothing and is served once access is on again; each other stored one asks the monitor to send that browser one test message, at most one attempt a minute for each device, and from then on the monitor tells it of waiting items while remote access is on; the flag answers the monitor's public key, and only when no key file exists makes the pair, two at once make one, and first deletes every stored subscription, this computer's and every other device's included, the one act of a device that reaches subscriptions other than its own, after which each browser must be turned on again; a key file that exists, usable or not, is never replaced and then nothing is deleted; making the key also starts one fixed system program with fixed arguments, which asks that the key's folder be left out of this computer's backups; that deletion commits together with one more audit row under this device's name, which holds how many went and how many of them were registered devices', no row → no key; a key file that cannot be written after it leaves no key, and the deletion stands; the request's own audit row holds the device and its source address, and its close, best-effort, adds the outcome and, unless the body was of the wrong shape or the act failed, the subscription's number, a fixed refusal code, both, or that the key is ready, never the address or a key; replies ok, with the public key after the flag, or a fixed code, and for a body of the wrong shape what is wrong under each expected key, never a value or an unknown key's name; no-store" },
  { route: "POST /api/remote/push/unsubscribe", cls: "remote-device", reason: "remote only; page origin + CSRF, any body refused; 10 presses a minute for each device shared with subscribe, a turning off past them refused too; reduce-only, runs even when its audit row cannot be written and whatever the state of remote access; deletes the subscription of the gate's admitted device alone; it waits for a turning on that already holds the store's lock and then deletes what that one stored, while one that gets the lock later is stored; another device's subscription, this computer's and the device's registration stay; a device without one gets a fixed 404; a deletion that fails answers a fixed code and the subscription stays; the audit row holds the device and its source address, and its close, best-effort, adds the outcome and, unless the deletion failed, the subscription's number or a fixed refusal code, never the address; replies ok or a fixed code; no-store" },
  { route: "GET /api/queue/owner/work", cls: "page", reason: "no page call site yet, the Queue page is to call it, a registered device included: tells which agents run on this machine and, on this Mac alone, how loaded the machine is; handler read: empty query schema, so no value of a request reaches the call, and the address of the connection and the device the gate admitted alone choose between the two answers below; starts the install's own scripts/machine-state.sh with --json as its one fixed argument, without a shell, from the root folder, with a home folder and a fixed program path as its whole environment, one call at a time per listener; at 30 s or past 1 MiB of output the call's whole process group is killed and the read fails at that moment, without waiting for its end; an answer, a failed read's included, serves every read of its listener for 10 s and stays in process memory until the next one replaces it; a registered device, and any request that did not come over this Mac's loopback, gets, for each agent type, how many agents of it run, one count for all agents without a registered type, and a failure code, and nothing else: no project, no time, no id or name of an agent, no session, no path, no command and nothing of the machine's state; the page on this Mac gets for each running agent its type, the name of the folder its marker records (that path's last part alone, cut to 64 characters, control, format and default-ignorable characters marked or removed) and the time of its start, and for the machine the script's state word, its reason as the script words it, cut to 200 characters, control, format and default-ignorable characters marked, and the share of processor and memory in use; a type leaves the server only where the install's agent registry lists it, since any other can be a name a session chose for a teammate; a folder's name can name a client, a private repository or the user of this Mac, is unauthenticated, for display only and not scanned for secrets, and goes to this Mac's page alone; the script reads this machine's own counters and free disk space, the install's load limits, the markers of the running agents, the host's record of an agent's type and the registry; an agent counts as running while its marker was last written under six hours ago, and not before the last boot where that is known, so one cut off without a stop can still be counted; the script lists no process, starts and ends no agent and changes no marker; a script that fails, is late or answers in another shape is answered 200 with neither agents nor state and the code panel_unread, an agent list the script could not read, or agents that run while the monitor cannot read the agent registry, with the code agents_unread and not as an empty list, and never with the script's text, the cause of the first in the server's log alone, without the script's text; a missing marker folder reads as no agent running, and one marker the script cannot open is left out without a code; every answer of the handler is private, no-store, no-store at the remote listener; no audit row; the page-origin check is no proof of the owner: a local process that sends the page's own signals, the page session among them, reads what the page on this Mac reads" },
];

/** `METHOD /path` keys the remote gate answers without a registered device → only rows the reviewer classed remote-pre-auth. */
export const REMOTE_PRE_AUTH_ROUTES: ReadonlySet<string> = new Set(
  REVIEWED_ROUTES.filter((entry) => entry.cls === "remote-pre-auth").map((entry) => entry.route),
);

const CLASS_BY_ROUTE: ReadonlyMap<string, RouteClass> = new Map(REVIEWED_ROUTES.map((entry) => [entry.route, entry.cls]));

/**
 * Class of a route by method and Fastify route path; HEAD takes its GET's class (Fastify exposes one per GET).
 * @returns null for an unclassified route → the remote listener denies it
 */
export function getRouteClass(method: string, routePath: string): RouteClass | null {
  const lookupMethod = method === "HEAD" ? "GET" : method;
  return CLASS_BY_ROUTE.get(`${lookupMethod} ${routePath}`) ?? null;
}

/** Digest the sign-off pins → a class edited without a new sign-off fails the route-class test. */
export function getRouteClassDigest(routes: readonly ReviewedRoute[]): string {
  return createHash("sha256")
    .update(routes.map((entry) => `${entry.route} ${entry.cls}`).join("\n"))
    .digest("hex");
}
