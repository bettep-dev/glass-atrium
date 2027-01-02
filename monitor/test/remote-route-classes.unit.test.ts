// Remote route classes: every live route has exactly one reviewer class, and no class changes without a new sign-off.
// Runner: MONITOR_TEST_DATABASE_URL=… npx tsx --import ./test/lib/select-test-db.ts --test test/remote-route-classes.unit.test.ts

import test, { after, describe } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import Fastify, { type RouteOptions } from "fastify";

import { disconnectPrisma } from "../src/server/db.js";
import {
  REMOTE_PRE_AUTH_ROUTES,
  REVIEWED_ROUTES,
  ROUTE_CLASS_SIGNOFFS,
  type ReviewedRoute,
  getRouteClass,
  getRouteClassDigest,
} from "../src/server/remote/route-classes.js";
import { registerLiveRoutes } from "./lib/live-routes.js";

after(() => disconnectPrisma());

// the reviewer's signed lines past the first 94 rows, verbatim and in order
const FIRST_SIGNED_ROW_COUNT = 94;
const SIGNED_CLI_LINES = [
  "GET /api/remote/cli/devices remote-cli",
  "DELETE /api/remote/cli/devices/:id remote-cli",
  "POST /api/remote/cli/devices/revoke-all remote-cli",
];
const SIGNED_SIGN_IN_LINES = ["GET /sign-in.html remote-pre-auth", "GET /sign-in.js remote-pre-auth", "GET /sign-in.css remote-pre-auth"];
const SIGNED_REMOTE_LINES = [
  "POST /api/remote/registration remote-admin",
  "GET /api/remote/devices remote-admin",
  "DELETE /api/remote/devices/:id remote-admin",
  "POST /api/remote/devices/revoke-all remote-admin",
  "POST /api/remote/register remote-pre-auth",
  "GET /api/remote/session remote-device",
  "POST /api/remote/logout remote-device",
  "POST /api/remote/off remote-device",
  ...SIGNED_CLI_LINES,
  ...SIGNED_SIGN_IN_LINES,
];

// the whole-table re-sign: the five verdicts that changed classes inside the first 94 rows and replaced reasons
const RESIGN_CIDS = [
  "2026-11-15T0140_lan-signin-routes_c18e",
  "2026-11-15T0215_lan-unread-writes_a2f7",
  "2026-11-15T0216_lan-unread-reads_d90b",
  "2026-11-15T0240_lan-unread-reads-b_3fa6",
  "2026-11-15T0241_lan-unread-reads-c_7b29",
];
// verdicts whose rows 95-105 sit unchanged under the re-sign's digest
const CARRIED_CIDS = ["2026-11-14T1640_lan-route-classes_a93f", "2026-11-14T2145_lan-cli-channel_5f0c"];
// the devices row re-signed in place: its reason only, so the whole-table digest stays the re-sign's
const DEVICES_RESIGN_CID = "2026-11-16T2200_lan-close_2f8b";
// the pending-count row appended as row 109, every earlier row carried
const PENDING_COUNT_CID = "2026-11-16T2025_deploy65-prep_a9e3";
const SIGNED_PENDING_COUNT_LINE = "POST /api/queue/pending/count agent";
// seven queue-owner rows' reasons re-signed in place: route, class and order kept, so the 109-row digest stays
const OWNER_ROWS_CID = "2026-11-16T2215_owner-rows-verdict_e6b0";
// the Mac page's six access, setup and certificate rows appended as rows 110-115, four remote-admin reasons re-signed
const ONBOARDING_CID = "2026-11-17T0850_onboarding-build_3f9a";
const SIGNED_ACCESS_LINES = [
  "POST /api/remote/access/on remote-admin",
  "POST /api/remote/access/off remote-admin",
  "POST /api/remote/access/trust remote-admin",
  "GET /api/remote/access/network remote-admin",
  "GET /api/remote/setup remote-admin",
  "GET /api/remote/certificate remote-admin",
];
// the peers, relay, relay-signal and redact rows appended after the access rows, six reasons re-signed in place
const RELAY_ROWS_CID = "2026-11-17T1135_queue-mcp-2_e5f8";
const SIGNED_RELAY_LINES = [
  "POST /api/queue/peers agent",
  "POST /api/queue/relay agent",
  "POST /api/queue/owner/items/:id/redact page",
];
// the relay verdict's own 113-row table: rows 1-109 then the four relay rows → not a prefix of the live table
const RELAY_TABLE = { rowCount: 113, sha256: "795839947a232258b4eef1ddda2792ab252f8b300c7e63ba416af17b849924c4" };
// the access, setup and certificate reasons re-signed in place: route, class and order kept, so the 115-row digest stays
const CLOSE_CID = "2026-11-19T0700_onboarding-close_8e2d";
// the on, trust, network-read and single html-export reasons re-signed in place: route, class and order kept, so the 115-row digest stays
const SIGN_LAST_CID = "2026-11-19T0945_onboarding-close2_5b7c";
// the confirm, frame-deny and page-words points of the last re-sign read and met: comment facts only, no row changed
const UNCONDITIONAL_CID = "2026-11-19T1305_sign-unconditional_2a9e";
// the merged table: the relay rows appended after the access rows, the relay-signal and redact reasons re-signed as they stand
const MERGE_CID = "2026-11-19T1325_deploy69-prep_a6e3";
// the sign-in.js reason re-signed in place for its fragment read: route, class and order kept, so the 115-row digest stays
const FRAGMENT_READ_CID = "2026-11-19T1520_steps-finish_d9a2";
// the built sign-in.js read for the fragment read, read and met: comment facts only, no row changed
const BUILT_READ_CID = "2026-11-19T1640_steps-close_a1c7";
// the merged 119-row table signed with the fragment-read sign-in.js reason: no row changed
const FULL_TABLE_CID = "2026-11-19T1755_deploy70-prep_f1a8";
// the orders reason re-signed in place for the item thread: route, class and order kept, so the 119-row digest stays
const ITEM_THREAD_CID = "2026-11-19T2050_queue-tidy_d81b";
// the owner-list and orders reasons re-signed in place for the relay row: route, class and order kept, so the 119-row digest stays
const RELAY_ROW_CID = "2026-11-19T2050_queue-tidy_d81b";
// the changed sign-in.css re-read and the relay row's page rendering read on the merged tree: no row changed
const MERGED_TREE_CID = "2026-11-20T0000_deploy71-prep_c47e";
// the model-config GET and PUT reasons re-signed in place and the agent pin write row appended after row 119
const MODELS_SERVER_CID = "2026-11-20T1030_models-server_9c2e";
// the agent pin write row re-classed agent → page in place once the Models screen calls it: route and order kept
const MODELS_SCREEN_CID = "2026-11-20T1255_models-screen2_7e41";
// the answer and image-upload reasons re-signed in place for images on a decision's answer: route, class and order kept, so the 120-row digest stays
const ANSWER_IMAGES_CID = "2026-11-23T1845_queue-batch2-server_6e0b";
// the session item-read reason re-signed in place for its absolute image paths: route, class and order kept, so the 120-row digest stays
const IMAGE_PATH_ROWS_CID = "2026-11-23T2100_queue-batch2-page_4a7c";
// the relay-signal row removed with its route and the orders reason re-signed for its Done-part callers: every other row's route, class and order kept
const SIGNAL_REMOVAL_CID = "2026-11-25T1530_qb3-server_5e2a";
// the scan-approval register, consume and owner-read rows appended after row 119, the answer and session item-post reasons re-signed in place (two reads, parts A and B)
const SCAN_APPROVAL_CIDS = ["2026-11-26T1135_sa-verdict-a_1c7e", "2026-11-26T1135_sa-verdict-b_9a02"];
// five queue reasons re-signed in place for the scan-approval facts, caps and link removal: route, class and order kept, so the 122-row digest stays
const SCAN_REASONS_CID = "2026-11-27T0140_q-signoff_9b2d";
// the session item-post, pending and pending-count reasons re-signed in place for the sweep's withdrawal of an item whose request is gone and its notice:
// route, class and order kept, so the 122-row digest stays; the SR-4 ruling carries its run id, no CID
const GONE_WITHDRAWAL_CID = "wf_1d900d44-32f";
// the off overtaking a pending close or open, one C5 sentence added: no row or reason changed; the SR-6b ruling carries no CID or run id
const LISTENER_OFF_RULING = "SR-6b";
// the owner order send key (SR-8): replay answer, 409 on other content, one row per key
const ORDER_SEND_KEY_RULING = "SR-8";
// the queue input box on every open report and decision, a secret-approval item code-only (SR-9)
const INPUT_ALWAYS_RULING = "SR-9";
// session images on reports and decisions (SR-11): the attachments row appended, nine queue reasons re-signed
const SESSION_IMAGES_RULING = "SR-11";
const SIGNED_ATTACHMENTS_LINE = "POST /api/queue/attachments agent";
// the permission-prompt hook's two rows appended after the owner-act rows
const PROMPT_ROWS_CID = "2026-12-26T1752_q933-notice-build_9e4d";
const PROMPT_LINES = ["POST /api/queue/permission-prompts agent", "POST /api/queue/permission-prompts/end agent"];
// the five held-call rows appended after the permission-prompt rows, three owner-read reasons re-signed in place for them
const HELD_CALLS_CID = "2026-12-27T1702_q933-sign7_bbcb";
const HELD_CALL_LINES = [
  "POST /api/queue/held-calls/open agent",
  "POST /api/queue/held-calls/ask agent",
  "POST /api/queue/held-calls/collect agent",
  "GET /api/queue/owner/held-calls/:id agent",
  "POST /api/queue/owner/held-calls/:id/press page",
];
// the waiting-line read's row appended after the held-call rows
const WAITING_LINE_CID = "2026-12-29T2018_sec-l318-row_a678";
const SIGNED_WAITING_LINE_LINE = "GET /api/queue/owner/line page";
// the row of the raise of a waiting call appended after the waiting-line read's row, that read's reason re-signed in place for it
const LINE_RAISE_CID = "2026-12-30T0316_sec-l319-row_00c9";
const SIGNED_LINE_RAISE_LINE = "POST /api/queue/owner/line/raise page";
// the Queue page's change-stream row appended after the line-raise row
const CHANGE_STREAM_CID = "2026-12-30T1242_sec-1157-row_192e";
const SIGNED_CHANGE_STREAM_LINE = "GET /api/queue/owner/changes page";
// the two pending reasons re-signed in place for a request held open: route, class and order kept, so the 133-row digest stays
const HELD_ASK_CID = "2026-12-30T2309_sec-1167-rows_d434";
// the Resend reason re-signed in place for the lapse of the waiting mark: route, class and order kept, so the 133-row digest stays
const WAITING_MARK_CID = "2026-12-30T2203_sec-1164-row_6ab3";
// eight queue reasons re-signed in place for a permission prompt stored as an open report: route, class and order kept, so the 125-row digest stays
const PROMPT_REASONS_CID = "2026-12-26T2050_q933-resign_d19e";
// the joined table: the three browser-notification rows moved behind the change-stream row, the single-item read's reason joined from its two signed texts
const PUSH_JOIN_CID = "2026-12-31T1905_sign-l385_d3f4";
// the three browser-notification rows appended after the permission-prompt rows of its own 128-row table, five reasons re-signed in place for them
const PUSH_ROWS_CID = "2026-12-27T1711_webpush-s45_3c1f";
const SIGNED_PUSH_LINES = [
  "GET /api/queue/owner/push remote-admin",
  "POST /api/queue/owner/push/subscribe remote-admin",
  "POST /api/queue/owner/push/unsubscribe remote-admin",
];
// a registered device's three notification rows appended after this computer's three, nine reasons re-signed in place for the subscription a device can now hold
// (two reads, the store and the routes)
const DEVICE_PUSH_CIDS = ["2026-12-31T2115_sec-l386_fee5", "2026-12-31T2341_sec-l387_583b"];
const SIGNED_DEVICE_PUSH_LINES = [
  "GET /api/remote/push remote-device",
  "POST /api/remote/push/subscribe remote-device",
  "POST /api/remote/push/unsubscribe remote-device",
];
// the work panel read's row appended after a registered device's notification rows
const WORK_PANEL_CID = "2027-01-02T1720_sec-l126-row_9d41";
const SIGNED_WORK_PANEL_LINE = "GET /api/queue/owner/work page";
// the two rows removed with their routes, which nothing called (review row F3; the read of the whole change)
const UNCALLED_REMOVAL_CID = "2026-12-22T0702_f3-whole-read_cc74";
// the model-config GET and agents PUT reasons re-signed in place for an agent's effort level: route, class and order kept, so the 121-row digest stays
const AGENT_EFFORT_CID = "2026-12-23T1835_effort-s4s5_e2b8";
// the three model-config reasons re-signed in place for the child process that names the updater's state folder: route, class and order kept, so the 121-row digest stays
const AGENT_EFFORT_CHILD_CID = "2026-12-23T2340_effort-child-sec_8b27";
// the owner's remove and send-on rows appended after row 121, eight queue reasons re-signed in place for them
const OWNER_ACTS_CID = "2026-12-24T0933_queue-acts-s8_c27e";
const SIGNED_OWNER_ACT_LINES = ["POST /api/queue/owner/items/:id/remove page", "POST /api/queue/owner/items/:id/send-on page"];
// the relay reason re-signed in place for the hop count of an answer, the refusal record and the reply: route, class and order kept, so the 123-row digest stays
const RELAY_ANSWER_CID = "2026-12-24T2140_relay-hop-build_3f8a";
// six queue reasons re-signed in place for an item offered again after a missed delivery: route, class and order kept, so the 123-row digest stays
const REOFFER_CID = "2026-12-25T0712_queue-reoffer_5c1f";
// the relay reason re-signed in place for its hourly limits and its hop bound: route, class and order kept, so the 123-row digest stays
const RELAY_LIMITS_CID = "2026-12-25T1625_relay-raise_b3e8";
// each removed row as the session-images sign-off covered it, at its 0-based place in that 123-row table
const REMOVED_UNCALLED_ROWS: readonly { readonly index: number; readonly row: ReviewedRoute }[] = [
  { index: 40, row: { route: "PATCH /api/clauded-docs/:id/move-group", cls: "agent", reason: "no call site in public/, so not a page function; handler body unread" } },
  { index: 66, row: { route: "POST /api/improvement/:id/restore", cls: "agent", reason: "no call site in public/ although the owner's decision names restore as a page act; handler read: integer id, server-derived cycle id, argv to the update script — re-sign when the page calls it" } },
];
// each clause the SR-4 ruling, its sign-off and the SR-8, SR-9, SR-11, agent-effort, state-folder, owner-acts, relay-answer, re-offer, relay-limits, permission-prompt, browser-notification, held-call, line-raise, held-ask, waiting-mark and device-notification sign-offs replaced, and its signed text in full; a route's later clause after its earlier one
const RESIGNED_CLAUSES = [
  {
    route: "POST /api/queue/items",
    replaced: "an item whose removal still fails stays open naming a request the store no longer holds",
    signed: "an item whose removal still fails stays open naming a request the store no longer holds until the next sweep pass withdraws it; nothing can approve it meanwhile",
  },
  {
    route: "POST /api/queue/pending",
    replaced:
      "no page call site; called by scripts/atrium-queue.sh only; work function read: claims up to 20 of the named session's answered items per call, a wait poll refused unless the session is live for its pid; a remote caller could claim another session's answered items",
    signed:
      "no page call site; called by scripts/atrium-queue.sh only; work function read: claims up to 20 of the named session's answered items, a missed approval past its re-offer limit left out, and withdrawal notices per call, a notice being the monitor's own withdrawal of an item whose scan-approval request is gone or an item the owner removed or sent to another session, never the monitor's withdrawal of a permission prompt, a wait poll refused unless the session is live for its pid, a wait poll leaving out a notice with three or more missed deliveries; a wait poll whose query asks for it stays open until the session has something to claim, for as long as it asks and 25 s at most beside the time of its reads, each read checking the session and pid again before it claims and claiming nothing for a caller already seen to have left; an item claimed for a caller whose leaving the monitor did not see is a missed delivery; one is held per session over this route and POST /api/queue/pending/count, a newer request that asks to be held and passes the check ending the older, and 64 in the monitor, one past them answered at once; while it waits it holds its connection and none to the database; it ends with its caller or its listener; a plain pull is never held; returns ids and source facts only, no answer and no text, and a notice's source is never the owner; a remote caller could claim another session's answered items and notices",
  },
  {
    route: "POST /api/queue/pending/count",
    replaced: "returns the count and first 200 ids of that session's answered items, claims nothing",
    signed:
      "returns the count and first 200 ids of that session's answered items, a missed approval past its re-offer limit left out, and of its withdrawal notices with fewer than three missed deliveries, a notice being the monitor's own withdrawal of an item whose scan-approval request is gone or an item the owner removed or sent to another session, never the monitor's withdrawal of a permission prompt, claims nothing",
  },
  {
    route: "POST /api/queue/owner/messages/send",
    replaced: "up to 8 image ids of unused uploads from the last day, bound writes only",
    signed:
      "up to 8 image ids of unused uploads from the last day, an optional send key that must be a UUID and is held by one row under a table-wide unique index, where a repeat within 24 hours of the stored order with the same key, text, recipient set and image list answers with the stored order's send id and item ids and creates nothing, a repeat after those 24 hours is refused with 409 send_key_expired, and any other content under that key is refused with 409 send_key_reused, neither carrying any of the stored order, bound writes only",
  },
  {
    route: "POST /api/queue/owner/items/:id/answer",
    replaced:
      "free text only where the item allows it, at most 20000 chars, up to 8 unique image ids of unused uploads from the last day taken only where free text is allowed and claimed",
    signed:
      "free text on every open decision except a secret-approval item, which takes an option code only, at most 20000 chars, up to 8 unique image ids of unused uploads from the last day taken only beside a code or text, never on a secret-approval item and claimed",
  },
  {
    route: "POST /api/queue/items",
    replaced: "so the item carries no line or hash",
    signed:
      "so the item carries no line or hash. POST /api/queue/items claims 0 to 8 unique UUIDs only where the uploader is the posting session, unused and from the last day, in the post's own transaction; an owner upload, another session's upload or a lost race answers the same as a missing id and the post records and links nothing; a secret-approval item takes no attachments. A report's or decision's title, body and option text pass the install's secret scanner before any lock or row: a match is refused 422 secret_match naming at most the pattern code, never the text, and a scanner that cannot run refuses the post 503 scan_unavailable; a secret-approval post carries no session text to scan.",
  },
  {
    route: "GET /api/queue/items/:id",
    replaced: "and every image linked to the item, an answer's images among them, as an image view carrying its absolute file path inside the queue image folder",
    signed:
      "and the owner's images linked to the item, an answer's images among them, as image views carrying their absolute file paths inside the queue image folder, plus the session's own uploads linked to the item as id and label only, never a path; no upload of another session and no upload not linked to this item is returned",
  },
  {
    route: "GET /api/queue/owner/items",
    replaced: "once the request is gone, only the state",
    signed:
      "once the request is gone, only the state; every image view marks whose upload it is, the owner's or the item's own session's",
  },
  {
    route: "GET /api/queue/owner/orders",
    replaced: "once the request is gone, only the state; writes nothing",
    signed:
      "once the request is gone, only the state; writes nothing; every image view marks whose upload it is, the owner's or the item's own session's",
  },
  {
    route: "POST /api/queue/owner/items/:id/answer",
    replaced: "(the disclosed residual, queue item 473; the plan's Honest backing)",
    signed:
      "(the disclosed residual, queue item 473; the plan's Honest backing). An owner answer, reply or send claims only owner uploads (uploader NULL); a session upload named there is refused the same as a missing one and nothing is recorded or linked.",
  },
  {
    route: "POST /api/queue/owner/items/:id/reply",
    replaced: "page-origin stamp required and recorded",
    signed:
      "page-origin stamp required and recorded. An owner answer, reply or send claims only owner uploads (uploader NULL); a session upload named there is refused the same as a missing one and nothing is recorded or linked.",
  },
  {
    route: "POST /api/queue/owner/items/:id/reply",
    replaced: "handlers read: open report that allows a reply, text",
    signed:
      "handlers read: open report that is no permission prompt (an open prompt is stored as a report, and a reply to it is refused 409 with no reply stored, so none can pass for an answer to the dialog), text",
  },
  {
    route: "POST /api/queue/owner/messages/send",
    replaced: "page-origin stamp required and recorded",
    signed:
      "page-origin stamp required and recorded. An owner answer, reply or send claims only owner uploads (uploader NULL); a session upload named there is refused the same as a missing one and nothing is recorded or linked.",
  },
  {
    route: "POST /api/queue/owner/images",
    replaced: "caller name stored as a label only",
    signed:
      "caller name stored as a label only. POST /api/queue/owner/images stores no uploader and its unclaimed pool counts owner uploads only; session uploads never take room from it.",
  },
  {
    route: "GET /api/queue/owner/images/:id",
    replaced: "serves image bytes with nosniff, same-origin resource policy and a sandbox CSP",
    signed:
      "serves image bytes with content type from the stored sniffed type only, nosniff, same-origin resource policy and the sandbox CSP on both dispositions; the download flag sets an attachment disposition whose file name comes from the label, stripped of control and path characters, with its extension forced to the sniffed type and a <uuid>.<ext> ASCII fallback; any same-user local process can read any image by id (accepted residual: same OS-user boundary as the folder on disk).",
  },
  {
    route: "GET /api/queue/items/:id",
    replaced: "stamps a relay's first fetch; no credential beyond a named session id",
    signed:
      "stamps a relay's first fetch; no credential beyond a named session id. Point (4) reads: an agent-class route returns an upload only when it is linked to an item of the asking session (the owner's images there as image views with their file paths, the session's own uploads as id and label only) and never returns, as bytes, id or path, an upload by another session or an owner upload not linked to that session's item.",
  },
  {
    route: "GET /api/queue/owner/images/:id",
    replaced: "(accepted residual: same OS-user boundary as the folder on disk).",
    signed:
      "(accepted residual: same OS-user boundary as the folder on disk). Session images keep their metadata (EXIF and text chunks) in slice 1; they reach the owner's own devices only, and a strip is required before any route sends them further.",
  },
  // a session's text and PDF files: served as a download only
  {
    route: "GET /api/queue/owner/images/:id",
    replaced: "a strip is required before any route sends them further.",
    signed:
      "a strip is required before any route sends them further. A session's text or PDF file is served only with the attachment disposition, whatever the download flag, text as text/plain; charset=utf-8 and a PDF as application/pdf; a text download keeps its label's allowed extension.",
  },
  {
    route: "GET /api/model-config",
    replaced:
      "the daemon model, budget caps and tier values from the DB and daemon-config.json (a rejected tier value returned as stored), the pricing roster's model ids, and each top-level agent file's name, file name, one description line cut to 52 characters, model pin cut to the id pattern and registry mark",
    signed:
      "the daemon model, budget caps and tier values from the DB and daemon-config.json (a rejected tier value returned as stored), the pricing roster's model ids, and each top-level agent file's name, file name, one description line cut to 52 characters, model pin cut to the id pattern, effort level and the release's effort level (each one of the five levels, 'unknown' for any other value, or null), whose line it is (release, own, unset or unverified) and registry mark, the release's level read from the updater's stored copy of that file only when the copy's SHA-256 equals the installed manifest's hash",
  },
  {
    route: "PUT /api/model-config/agents",
    replaced:
      "page function (Models screen, Apply to the ticked agents, sent on that press only), high-impact (writes the model line of agent files in the live install) kept page by owner decision",
    signed:
      "page function (Models screen, Apply to the ticked agents, sent on that press only), high-impact (writes the model and effort lines of agent files in the live install) kept page by owner decision",
  },
  {
    route: "PUT /api/model-config/agents",
    replaced: "page call site read: one PUT whose body is the ticked agents' names, the pin the list showed for each, and one model from the roster or 'inherit'",
    signed:
      "page call site read: one PUT whose body is the ticked agents' names, the chosen model (from the roster or 'inherit'), the chosen effort (one of five levels or 'release') or both, and for each name the pin the list showed beside a model and the effort level it showed beside an effort",
  },
  {
    route: "PUT /api/model-config/agents",
    replaced: "file names, role lines, pins and refusal reasons rendered as text",
    signed: "file names, role lines, pins, effort levels and refusal reasons rendered as text",
  },
  {
    route: "PUT /api/model-config/agents",
    replaced: "handler read: strict body of agent names, the pin the page showed for each, and one model",
    signed: "handler read: strict body of agent names, a model, an effort or both, and for each name the value the page showed of each field sent and of no other",
  },
  {
    route: "PUT /api/model-config/agents",
    replaced: "model is 'inherit' or a pricing-roster id, an empty roster refused",
    signed:
      "a model is 'inherit' or a pricing-roster id, an empty roster refused, and an effort is one of the five levels or 'release', an effort-only request passing without the roster",
  },
  {
    route: "PUT /api/model-config/agents",
    replaced:
      "only the frontmatter model line set or removed, never another key or the body, checked on the re-read text and the file re-read before the rename, two model lines refused, a moved pin left as it stands",
    signed:
      "only the frontmatter model and effort lines the request names set or removed, never another key or the body, checked on the re-read text and the file re-read before the rename, two lines of a named key refused, a moved pin or level left as it stands, the updater's stored release copy used only when its SHA-256 equals the installed manifest's hash, 'release' or a level equal to that copy's putting back the copy's own line, any other level written as a plain effort line, 'release' removing the line where the release ships none or the manifest does not list the file, and 'release' refused otherwise",
  },
  {
    route: "PUT /api/model-config/agents",
    replaced: "audit intent row awaited before the handler, each agent's old and new pin recorded on the close (best-effort)",
    signed: "audit intent row awaited before the handler, each agent's old and new value of each field sent (pin, effort level) recorded on the close (best-effort)",
  },
  {
    route: "GET /api/model-config",
    replaced: "a file not readable as an agent listed by file name with a reason — no path, no body text, no credential read",
    signed:
      "a file not readable as an agent listed by file name with a reason — no path, no body text, no credential read; one child process per read, a fixed program and command with no caller input, sources the updater's library under the install root the server's environment names and prints the folder of the stored copies, 5 s limit, and without its answer a shipped agent's release level reads as unverified; no window limit of its own, on the remote listener the gate's per-device request limit ahead of it",
  },
  {
    route: "PUT /api/model-config",
    replaced: "one DB transaction, then daemon-config.json re-rendered; no agent file written",
    signed:
      "one DB transaction, then daemon-config.json re-rendered; no agent file written; the answer carries the whole read of GET /api/model-config, made after the write, its one child process included, and no request value reaches that process",
  },
  {
    route: "PUT /api/model-config/agents",
    replaced: "page-origin stamp required and recorded",
    signed:
      "page-origin stamp required and recorded; the folder of the stored copies asked of the updater's library by the same fixed child process as GET /api/model-config, no request value in it, 5 s limit each: once for the list in the answer and once more before the writes when an effort is sent, and without its answer 'release' is refused for a shipped agent while a chosen level is written as a plain line",
  },
  {
    route: "GET /api/queue/items/:id",
    replaced: "returns the owner's answer, option code and free text",
    signed: "returns, unless the owner removed the item or sent its answer to another session, the owner's answer, option code and free text",
  },
  {
    route: "GET /api/queue/items/:id",
    replaced: "an upload by another session or an owner upload not linked to that session's item.",
    signed:
      "an upload by another session or an owner upload not linked to that session's item. An item the owner removed or sent on returns a fixed notice and the withdraw reason, with no answer code, no answer text and no owner image, and for an owner message no title and no body either; an item sent on to the named session says that another session wrote its question, and names neither that session nor its uploads.",
  },
  {
    route: "POST /api/queue/items/:id/ack",
    replaced: "no credential beyond a named session id; work function not opened",
    signed:
      "work function read (ackItem): under the session's row lock, takes only a msg id of a delivery of the named session's own item; answers first once, for the ack that moves an item in delivery to delivered; on a withdrawn item that carries a notice, answers first once and only for a delivery that carried the notice, so an earlier delivery of an answer or order the owner removed or sent on answers already_handled; returns no text; no credential beyond a named session id",
  },
  {
    route: "POST /api/queue/items/:id/withdraw",
    replaced: "no credential beyond a named session id; work function not opened",
    signed:
      "work function read (withdrawItem): under the session's row lock, withdraws the named session's own decision or report while it is neither in delivery nor closed; an owner message, a relay, an answer the owner sent on to this session and a permission prompt shown by the monitor are refused 409; drops a secret-approval item's held request once the withdraw commits; no credential beyond a named session id",
  },
  {
    route: "GET /api/queue/owner/items",
    replaced: "every image view marks whose upload it is, the owner's or the item's own session's",
    signed:
      "every image view marks whose upload it is, the owner's or the item's own session's; each item also carries whether Remove and whether Send to another session is allowed now, how many deliveries of its current attempt its session missed and when the last one lapsed, how its session ended, and, on a sent-on item, the number of the item it came from",
  },
  {
    route: "GET /api/queue/owner/items/:id",
    replaced: "writes nothing — page only by a new sign-off that names the page call site",
    signed:
      "writes nothing — class page only by a new sign-off; the fields for Remove, for Send to another session, for how the session ended and for the item it came from or went to are those of the owner list and the orders threads, and an item the owner removed or sent on keeps its answer and text in this owner view",
  },
  {
    route: "GET /api/queue/owner/orders",
    replaced: "no field the owner list does not return, but the list stops at delivered, seen and withdrawn and this thread does not",
    signed:
      "no field the owner list does not return except, on an item the owner removed or sent to another session, which of the two it was, the time of that act and the number of the new item, and the list stops at delivered, seen and withdrawn while this thread does not",
  },
  {
    route: "GET /api/queue/owner/orders",
    replaced: "every image view marks whose upload it is, the owner's or the item's own session's",
    signed:
      "every image view marks whose upload it is, the owner's or the item's own session's; an item the owner removed or sent on keeps its answer and text here, for the owner only",
  },
  {
    route: "POST /api/queue/relay",
    replaced: "10 copies per sender, 5 per pair and 30 per machine in a rolling hour, hop bound 3 over 24 hours",
    signed:
      "60 copies per sender, 20 per pair and 120 per machine in a rolling hour, hop bound 24 over 24 hours, counted from the highest-hop relay received since the last acked owner answer or message, or, for the first answer that names a relay received in those 24 hours, from that relay where that is lower; an already answered or older relay, named to its sender, counts as naming none; naming anything but a relay the caller received, or sending to any but that relay's sender alone, is refused with one code that confirms no item",
  },
  {
    route: "POST /api/queue/relay",
    replaced: "each refusal recorded (awaited) with sender, resolved recipients, reason code and unresolved count, never text",
    signed:
      "each refusal with a relay reason code recorded (awaited) with sender, resolved recipients, reason code and unresolved count, never text, until 20 such records stand for the sending session id in a rolling hour; past that, its calls are refused unchecked and only the first in that hour is recorded; an unregistered sender or an unknown linked doc is refused with another code and leaves only the general audit row, not awaited",
  },
  {
    route: "POST /api/queue/relay",
    replaced: "replies with item ids and id prefixes only",
    signed:
      "a sent relay replies with the send id, the hop, whether it is the last hop, item ids and id prefixes only; a refusal with a relay reason code replies with that code and its fixed message, plus the candidates' id prefixes and shown names for an ambiguous recipient, or the scanner's pattern code, null when it names none, for a secret match",
  },
  {
    route: "GET /api/queue/items/:id",
    replaced: "stamps a relay's first fetch;",
    signed:
      "says whether an earlier delivery of the item went unacknowledged, read from its delivery rows, never from text; stamps a relay's first fetch;",
  },
  {
    route: "POST /api/queue/owner/items/:id/resend",
    replaced: "re-queues one delivery and, for an ended session, lets the sweep start a local claude process again",
    signed:
      "re-queues the item for a new round of deliveries, up to three before it counts as not received, or one where it is an approval answered more than an hour ago, plus at most one each time its session returns, and, for an ended session, lets the sweep start a local claude process again",
  },
  {
    route: "POST /api/queue/owner/items/:id/remove",
    replaced: "ends one queue item that has nowhere to go;",
    signed: "ends one queue item that has nowhere to go or whose session missed a delivery of it;",
  },
  {
    route: "POST /api/queue/owner/items/:id/remove",
    replaced:
      "the rule is re-checked under the posting session's row lock: for an ended or replaced session an open decision, or an answered, unacked, held, expired or resume-pending decision, report or owner message, and for a live or stale session only an unacked or expired one; a delivery in progress, a relay, an open report, an item a live session still waits on and an item already closed are each refused 409 and nothing is written;",
    signed:
      "the rule is re-checked under the posting session's row lock, where the item's deliveries are read too: for an ended or replaced session an open decision, an answered, unacked, held, expired or resume-pending decision, report or owner message, or one whose latest delivery lapsed and is not settled yet, and for a live or stale session only an unacked or expired one, or one with a missed delivery of its current attempt, a later delivery in progress included; any other delivery in progress, a relay, an open report, an item a live session still waits on with no missed delivery and an item already closed are each refused 409 and nothing is written;",
  },
  {
    route: "GET /api/queue/owner/items",
    replaced: "how its session ended, and, on a sent-on item, the number of the item it came from",
    signed:
      "how its session ended, and, on a sent-on item, the number of the item it came from; a permission prompt, stored as an open report, adds its prompt facts, an unauthenticated claim for display only: who waits (the main session, an agent by its type or a teammate's own name with the last characters of its id, or unknown), up to 8 calls, each with tool name, report time, a withheld mark and, for a shell, file, web-address or question call only, a shown part of at most 300 characters (of a shell command its program name alone) whose whole text passed the secret scan, home paths cut, a fixed line for a plan approval, and whether the host's listing confirms the wait now and when it last did; never withheld text, the report id or the host's prompt id",
  },
  {
    route: "GET /api/queue/owner/orders",
    replaced: "an item the owner removed or sent on keeps its answer and text here, for the owner only",
    signed:
      "an item the owner removed or sent on keeps its answer and text here, for the owner only; in kind item a closed permission prompt, stored as a report, adds the prompt facts of the owner list, an unauthenticated claim for display only, without the shown part of any call, which its closing dropped, and never as confirmed now, only when the host's listing last confirmed the wait",
  },
  {
    route: "GET /api/queue/owner/items/:id",
    replaced: "an item the owner removed or sent on keeps its answer and text in this owner view",
    signed:
      "an item the owner removed or sent on keeps its answer and text in this owner view; a permission prompt carries the prompt facts of the owner list while it is open and those of the orders route's kind item once it is closed",
  },
  {
    route: "POST /api/queue/sessions/deregister",
    replaced: "work function not opened",
    signed:
      "work function not opened; handler read: when the call ends the session, the session's permission-prompt reports leave the in-memory store and its open permission-prompt items are withdrawn, so a false call can hide a prompt that still waits at the terminal; no prompt is allowed, denied or answered",
  },
  {
    route: "GET /*",
    replaced: "sign-in assets need their own exact-path allowlist, not this wildcard",
    signed:
      "sign-in assets need their own exact-path allowlist, not this wildcard; it also serves the notification worker's script, push/worker.js, by that exact name with a policy of its own that names no allowed source (default-src 'none', frame-ancestors 'none'), nosniff and no-cache, on both listeners; Service-Worker-Allowed is never sent, so the worker's reach is its own folder, which holds no page; every other file gets the frame rule",
  },
  {
    route: "GET /api/queue/owner/items/:id",
    replaced: "page call site not shown to this sign-off, so not a page function",
    signed:
      "called by the page on this computer alone (queue.jsx getItemQ via useLandedItemQ): when the address a page was loaded at names an item, as a click on a notification does, the page reads that one item while its loaded rows leave it out, again with each read of the list until the item is no longer open; a registered device's page leaves the read out and the remote listener refuses it, so the class stays agent",
  },
  {
    route: "GET /api/queue/owner/items/:id/scan-approval",
    replaced: "and the page registers no service worker",
    signed:
      "and the one service worker the page registers, the notification worker, handles no request and controls no page, so it neither sees nor keeps the reply",
  },
  {
    route: "POST /api/queue/items",
    replaced: "a secret-approval post carries no session text to scan.",
    signed:
      "a secret-approval post carries no session text to scan. While the owner has notifications on in a browser, an open item posted here can lead to an outbound message: the monitor's own sender, never this route, reads the waiting items and sends each subscribed browser, encrypted and through the one push host fixed in the code, the counts of waiting items by kind and, when one item is new, its kind and number, never a title, body, option, name or path; at most one attempt a minute per browser; a secret-approval item counts only while the store holds its request linked, a probe session's item never, and with no browser subscribed nothing is sent.",
  },
  {
    route: "POST /api/queue/permission-prompts",
    replaced: "and wakes no session.",
    signed:
      "and wakes no session. While the owner has notifications on in a browser, an open prompt item can also lead to a notification there, a false report's included: it shows the kind and the counts of waiting items and carries at most the item's number, never the session, the agent, the tool or the short field, at most one attempt a minute per browser.",
  },
  {
    route: "GET /api/queue/owner/items",
    replaced: "never withheld text, the report id or the host's prompt id",
    signed:
      "never withheld text, the report id or the host's prompt id; a permission prompt that names a call also carries its agent's held call while that call is open to a deny and none is pressed on it — the call's id, the SHA-256 digest over the host's whole message, its tool name, a shell call's one program name once the secret scan has passed it, and since when it is held — which is what a press of the deny must name, and the card that says which call it is; with no such call it carries the state of the latest deny pressed on it (sent, denied or not taken) with the monitor's fixed words and the pressed call's tool, program name and time; never the held call's whole text, its one-time value or that value's hash; nothing here allows, denies or answers a call",
  },
  {
    route: "GET /api/queue/owner/items/:id",
    replaced: "those of the orders route's kind item once it is closed",
    signed:
      "those of the orders route's kind item once it is closed; among those facts are, while it is open, the held call's id, digest and card or the state of the latest deny, and once it is closed that state alone, with no held call and no program name of the pressed call; never the held call's whole text, its one-time value or that value's hash; the one exception to writing nothing: a look at the held-call store first removes the calls whose hook stopped asking, and each such end writes its one audit row",
  },
  {
    route: "GET /api/queue/owner/orders",
    replaced: "only when the host's listing last confirmed the wait",
    signed:
      "only when the host's listing last confirmed the wait; where a deny was pressed on it, it also carries the state of the latest one (sent, denied or not taken) with the monitor's fixed words and the pressed call's tool name and since when that call was held, its program name dropped by the closing; no held call is offered here, and never a held call's id, digest, text, one-time value or that value's hash; the one exception to writing nothing: a look at the held-call store first removes the calls whose hook stopped asking, and each such end writes its one audit row",
  },
  {
    route: "GET /api/queue/owner/line",
    replaced: "an answer serves every read for 10 s and stays in process memory until the next one replaces it",
    signed:
      "an answer serves every read for at most 10 s and stays in process memory until the next one replaces it or an owner's raise at the same listener drops it",
  },
  {
    route: "POST /api/queue/pending/count",
    replaced: "marks the session waiting in memory for 10 s; no credential beyond a named session id and pid",
    signed:
      "marks the session waiting in memory while a request of it is held, on this route or on POST /api/queue/pending, and for 10 s after each accepted read; a request whose query asks for it stays open until the session has something to claim, for as long as it asks and 25 s at most beside the time of its reads, the session id and pid checked again at every read; one is held per session over both routes, a newer request that asks to be held and passes the check ending the older, and 64 in the monitor, one past them answered at once; while it waits it holds its connection and none to the database; it ends with its caller or its listener; no credential beyond a named session id and pid, so a local process that names them can end that session's held request or take a place, which leaves the session's script asking every 5 s",
  },
  {
    route: "POST /api/queue/owner/items/:id/resend",
    replaced: "refused while the session's earlier resume has not registered",
    signed:
      "refused while the session's earlier resume has not registered, until a sign-off naming another process than the registered one or a sweep pass clears the waiting mark, the pass only once 30 minutes have gone since that resume's claim and since the session's last ack and no item of the session is in delivery; a resumed process that runs on unregistered can then get a second one started beside it",
  },
  // a registered device can hold a push subscription: one clause added at the end of each
  {
    route: "DELETE /api/remote/devices/:id",
    replaced: "one device_not_found",
    signed:
      "one device_not_found; the transaction that revokes the device also deletes its push subscription, so a deletion that fails fails the revoke and the device stays registered; no other subscription is touched",
  },
  {
    route: "POST /api/remote/devices/revoke-all",
    replaced: "remote.revoke with the count only",
    signed:
      "remote.revoke with the count only; the transaction that revokes the devices also deletes their push subscriptions, so a deletion that fails fails the revoke and every device stays registered; this computer's subscriptions stay",
  },
  {
    route: "POST /api/remote/logout",
    replaced: "one Set-Cookie expiring it",
    signed:
      "one Set-Cookie expiring it; the transaction that revokes the device also deletes its push subscription, so a deletion that fails fails the logout and the device stays registered; no other subscription is touched",
  },
  {
    route: "POST /api/remote/off",
    replaced: "closes the listener even on a failed revoke or audit",
    signed:
      "closes the listener even on a failed revoke or audit; marks remote access off in this process before the revoke begins, and until an on begun later has worked or the monitor restarts, its sender starts no push message to a registered device, also when the revoke or the persist fails; the transaction that revokes the devices also deletes their push subscriptions, and while the mark is off each pass of the sender tries to delete any that are left; this computer's subscriptions stay",
  },
  {
    route: "DELETE /api/remote/cli/devices/:id",
    replaced: "one device_not_found",
    signed:
      "one device_not_found; as in the page's act, the transaction that revokes the device also deletes its push subscription, and a deletion that fails fails the revoke",
  },
  {
    route: "POST /api/remote/cli/devices/revoke-all",
    replaced: "the count only",
    signed:
      "the count only; as in the page's act, the transaction that revokes the devices also deletes their push subscriptions, and a deletion that fails fails the revoke; it does not mark remote access off",
  },
  {
    route: "POST /api/remote/access/on",
    replaced: "page-origin stamp recorded, not a check",
    signed:
      "page-origin stamp recorded, not a check; marks remote access on in this process once the reopened listener's network watch has started, whether or not the listener could open on the present network, and from then on the sender serves each registered device that holds a push subscription; an off asked for since the act began keeps the mark off; an apply that fails, that of its trust included, turns a mark of on into not known, in which the sender starts no push message to a registered device and does not clear the devices' subscriptions as it does while the mark is off, and leaves a mark of off as it is",
  },
  {
    route: "POST /api/remote/access/off",
    replaced: "a failed step → 500 naming it",
    signed:
      "a failed step → 500 naming it; marks remote access off in this process before any of these steps, and until an on begun later has worked or the monitor restarts, its sender starts no push message to a registered device, also when a step fails; the transaction that revokes the devices also deletes their push subscriptions, and while the mark is off each pass of the sender tries to delete any that are left; this computer's subscriptions stay",
  },
  {
    route: "POST /api/remote/access/trust",
    replaced: "remote.network_trusted with outcome and trusted count only, an act that throws still gets its error outcome row",
    signed:
      "remote.network_trusted with outcome and trusted count only, an act that throws still gets its error outcome row; never marks remote access on in this process, but an apply that fails turns a mark of on into not known, and no registered device is then sent a push message until a later on or a restart marks it on again; it deletes no push subscription",
  },
];
/** SHA-256 over `route reason` lines (getReasonsDigest), each reason as its sign-off signed it. */
const REASONS_SHA256 = {
  // the rows the scan-reasons sign-off signed (SCAN_APPROVAL_TABLE)
  scan: "e7ad06220c5631965e7030773338673f245f458aab75ea9213b1e74c060862d6",
  // every row of the live table → changes only with a sign-off that signs the changed reason
  live: "cdadc6409dbf5c95e664853fc54e2b6236bab96aede6c3a6137e985e70165606",
};
// SHA-256 over each whole reason the browser-notification and device-notification sign-offs signed on a row past the scan digest's rows, taken from the approved texts
const SIGNED_PUSH_REASONS = [
  { route: "GET /api/queue/owner/push", sha256: "61e4f3adb263de35b4e3a0ee9ef2a813cc406d947ab59f00cf89ef1486f3270d" },
  { route: "POST /api/queue/owner/push/subscribe", sha256: "03d643022e2b2ef918928abd099157827f315f5f2e6d6df7da14a3b849b50400" },
  { route: "POST /api/queue/owner/push/unsubscribe", sha256: "cd4d09cff4841ec13e16b6507211213511a01d4186b0da1e7acdf37e9f432c38" },
  { route: "POST /api/queue/permission-prompts", sha256: "81ba491eb23c9f8b1ce453ba6797536712498b375a7764dfac518507900498de" },
  { route: "GET /api/remote/push", sha256: "6bfdd1777e698151355de00b88f06b8e640cc9b667ca7a22504775ec866e979e" },
  { route: "POST /api/remote/push/subscribe", sha256: "caee5ac92445e4c9c74de17a7be5d9cb403932a13c1f382a63d943e88ba34853" },
  { route: "POST /api/remote/push/unsubscribe", sha256: "b920d35e2145d53e6e13eade7c016442157c913cb9df8dc9ba48da8b811453d7" },
];
const SIGNED_SCAN_APPROVAL_LINES = [
  "POST /api/queue/scan-approvals agent",
  "POST /api/queue/scan-approvals/consume agent",
  "GET /api/queue/owner/items/:id/scan-approval page",
];
const SIGNED_AGENT_PIN_LINE = "PUT /api/model-config/agents page";
// the 108-row table of the re-sign and the devices re-sign
const SIGN_IN_TABLE = { rowCount: 108, sha256: "781679bf68d4da01f2dc28118715f374e40e11bf6c856ee3b2b2409f672b36f8" };
// the 109-row table the access rows extend → its digest verifies over the leading rows of the table with the two uncalled rows put back
const SUPERSEDED_TABLE = { rowCount: 109, sha256: "e3287f49fab0043a549327d6f83955c559bbcb8a5d4636b6c264c1705ee1ba0a" };
// the 115-row table the relay rows extend → its digest verifies over the leading rows of the table with the two uncalled rows put back
const ACCESS_TABLE = { rowCount: 115, sha256: "7d37fe46bdd516c51cc2a9c1e0083619ff326af0e69e7c322d90fc0addade351" };
// the merged 119-row table with the relay-signal row → not a prefix of the live table
const MERGED_TABLE = { rowCount: 119, sha256: "2cc9a6d9344907ac72b66d563d028258452a6c2b9a857ed00893d131a3dbc8a6" };
// the 120-row table with the agent pin row still class agent → not a prefix of the live table
const AGENT_PIN_TABLE = { rowCount: 120, sha256: "38fd87db9eea6512dbedfc059638dfa49224b5632aa0fd6214b77b8a18a7547f" };
// the 119-row table the scan-approval rows extend → its digest verifies over the leading rows of the table with the two uncalled rows put back
const SIGNAL_REMOVAL_TABLE = { rowCount: 119, sha256: "a67d39760625054c89ca4100a4e50e016dc7794ddb5d9ecc97d28e27afc68719" };
// the 122-row table the attachments row extends → its digest verifies over the leading rows of the table with the two uncalled rows put back
const SCAN_APPROVAL_TABLE = { rowCount: 122, sha256: "b5ddf7d330dc063e9a379869de99f0c2558e063c45a0b4517a55fa64052039dd" };
// the 123-row table of the session-images sign-off → its digest verifies over the leading rows of the table with the two uncalled rows put back
const SESSION_IMAGES_TABLE = { rowCount: 123, sha256: "8d534a696c9f8e7deab83bda44593ab137ee3d64025eda6a57314d852bcbb509" };
// the 121-row table the owner-act rows extend → its digest still verifies over the live table's leading rows
const UNCALLED_REMOVAL_TABLE = { rowCount: 121, sha256: "6a69f84d14fac39fcbaec8750b6d46db02fcb2bf45df03327be4fecd294d7a33" };
// the 123-row table the permission-prompt rows extend → its digest still verifies over the live table's leading rows
const OWNER_ACTS_TABLE = { rowCount: 123, sha256: "8ae04b8cff6246a5de0235ab02a7d31f3bf32ee225440b6eadde80c5e3db70d4" };
// the 125-row table the held-call rows extend → its digest still verifies over the live table's leading rows
const PROMPT_TABLE = { rowCount: 125, sha256: "64b88eca8f074335639d94a19aef36111c5f59a6deeef36f225362b3f1eb8968" };
// the 130-row table the waiting-line row extends → its digest still verifies over the live table's leading rows
const HELD_CALLS_TABLE = { rowCount: 130, sha256: "4a230afa29cf7e892f6480b980110c8bb99db6e6c2ce5b866d752cb3057a3e7b" };
// the 131-row table the line-raise row extends → its digest still verifies over the live table's leading rows
const WAITING_LINE_TABLE = { rowCount: 131, sha256: "f8d81e2c0edfc616a4050876bdac2829834a567420074a7edfc5af3675ecdae8" };
// the 132-row table the change-stream row extends → its digest still verifies over the live table's leading rows
const LINE_RAISE_TABLE = { rowCount: 132, sha256: "10d5b74b8e5513a9de66885eb51cdb25dc3059be24458e760e243184178b031c" };
// the 133-row table the browser-notification rows extend → its digest still verifies over the live table's leading rows
const CHANGE_STREAM_TABLE = { rowCount: 133, sha256: "d211269fd5e993b12ec48144d9e6f4f08e2866163db8ffbb5e4d79e7109e124a" };
// the 128-row table of the browser-notification sign-off, its rows right after the 125 → not a prefix of the live table
const PUSH_TABLE = { rowCount: 128, sha256: "249746cf3e221946bb76726388cbb583ef38106a9c5cb6673389f39b68b0754e" };
// the 136-row joined table a registered device's rows extend → its digest still verifies over the live table's leading rows
const PUSH_JOIN_TABLE = { rowCount: 136, sha256: "c782b3bb1ee5484deeb0ecbae9be09cc31fbf8a57033882d3e71ac6dd821f16a" };
// the 139-row table the work-panel row extends → its digest still verifies over the live table's leading rows
const DEVICE_PUSH_TABLE = { rowCount: 139, sha256: "9e06149a19db697d8062a202d9e75152e5a149e8ced30a58c801a4810aff6f8e" };
// the signed table, held here → any class change in route-classes.ts also needs a test edit naming its verdict
const SIGNED_TABLE = { rowCount: 140, sha256: "7d4220978dec325b8429c791c61ce29fcc3377fabb37dbff1ee9bf431f5b653e" };
// the 120-row table of the models-screen, answer-images and image-path sign-offs → not a prefix of the live table
const IMAGE_PATH_TABLE = { rowCount: 120, sha256: "d1fd15c26c6a43165056170d9c596c7bd6ec930f1b2b60340bdd484469829db4" };

// class changes the re-sign carries, each a verdict's exact line → a class edited back without a new sign-off fails
const RESIGNED_CLASS_CHANGES = [
  "DELETE /api/agents/:name page",
  "POST /api/clauded-docs/group page",
  "POST /api/clauded-docs/ungroup page",
  "PATCH /api/clauded-docs/group/:rootId/reorder page",
  "POST /api/clauded-docs/html-export page",
  "GET /api/clauded-docs/:id/html-export page",
  "PUT /api/clauded-docs/:id page",
  "DELETE /api/clauded-docs/:id page",
  "PATCH /api/outcomes/:id/close page",
  "POST /api/improvement/:id/approve page",
  "POST /api/improvement/:id/reject page",
];

/** The live table with the two removed rows put back at their places: its leading rows are the 123-row table the last sign-off before the removal covered. */
function getTableBeforeUncalledRemoval(): ReviewedRoute[] {
  const rows = [...REVIEWED_ROUTES];
  for (const removed of REMOVED_UNCALLED_ROWS) rows.splice(removed.index, 0, removed.row);
  return rows;
}

function getReasonsDigest(routes: readonly ReviewedRoute[]): string {
  return createHash("sha256").update(routes.map((entry) => `${entry.route} ${entry.reason}`).join("\n")).digest("hex");
}

/** Every `METHOD path` the loopback and remote assemblies register, HEAD included as Fastify exposes it. */
async function collectLiveRoutes(): Promise<Set<string>> {
  const app = Fastify({ logger: false });
  const routes = new Set<string>();
  app.addHook("onRoute", (route: RouteOptions): void => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) routes.add(`${String(method).toUpperCase()} ${route.url}`);
  });
  try {
    await registerLiveRoutes(app);
    await app.ready();
  } finally {
    await app.close();
  }
  return routes;
}

test("every live route, HEAD included, has a reviewer class", async () => {
  const live = await collectLiveRoutes();
  const unclassified = [...live].filter((key) => {
    const [method, ...path] = key.split(" ");
    return getRouteClass(method ?? "", path.join(" ")) === null;
  });
  assert.deepEqual(unclassified, [], "classify these routes in remote/route-classes.ts with a reviewer sign-off");
});

test("every classified route is still registered, so a removed route leaves no stale class", async () => {
  const live = await collectLiveRoutes();
  const stale = REVIEWED_ROUTES.map((entry) => entry.route).filter((route) => !live.has(route));
  assert.deepEqual(stale, []);
});

describe("reviewer sign-offs", () => {
  test("the live table is the signed table, so a class change made in route-classes.ts alone fails", () => {
    assert.deepEqual({ rowCount: REVIEWED_ROUTES.length, sha256: getRouteClassDigest(REVIEWED_ROUTES) }, SIGNED_TABLE);
  });

  test("every reason in the live table is its signed text, so one changed character of any reason fails", () => {
    assert.equal(getReasonsDigest(REVIEWED_ROUTES), REASONS_SHA256.live, "a changed reason needs a new reviewer sign-off");
  });

  test("the latest sign-off records the signed table and is not superseded", () => {
    const latest = ROUTE_CLASS_SIGNOFFS.at(-1);
    assert.deepEqual({ rowCount: latest?.rowCount, sha256: latest?.sha256, supersededBy: latest?.supersededBy }, { ...SIGNED_TABLE, supersededBy: undefined });
  });

  test("the latest sign-off names the reviewer and the read of the work panel's row it rests on", () => {
    const latest = ROUTE_CLASS_SIGNOFFS.at(-1);
    assert.deepEqual({ reviewer: latest?.reviewer, cids: latest?.cids }, { reviewer: "glass-atrium-sec-guard", cids: [WORK_PANEL_CID] });
  });

  test("each re-signed reason carries its signed clause once, word for word, and with every replaced clause put back every reason is the scan-reasons sign-off's text", () => {
    const signedCounts = RESIGNED_CLAUSES.map((clause) => (REVIEWED_ROUTES.find((entry) => entry.route === clause.route)?.reason.split(clause.signed).length ?? 0) - 1);
    const reverted = getTableBeforeUncalledRemoval().slice(0, SCAN_APPROVAL_TABLE.rowCount).map((entry) => {
      const clauses = RESIGNED_CLAUSES.filter((candidate) => candidate.route === entry.route).reverse();
      return { ...entry, reason: clauses.reduce((reason, clause) => reason.replace(clause.signed, clause.replaced), entry.reason) };
    });
    assert.deepEqual([signedCounts, getReasonsDigest(reverted)], [RESIGNED_CLAUSES.map(() => 1), REASONS_SHA256.scan]);
  });

  test("each reason the browser-notification and device-notification sign-offs signed on a row the scan-reasons digest leaves out is the approved text whole, so one changed character fails", () => {
    const live = SIGNED_PUSH_REASONS.map(({ route }) => {
      const reason = REVIEWED_ROUTES.find((entry) => entry.route === route)?.reason ?? "";
      return { route, sha256: createHash("sha256").update(reason).digest("hex") };
    });
    assert.deepEqual(live, SIGNED_PUSH_REASONS);
  });

  test("with the two uncalled rows put back, each earlier table listed here verifies over the leading rows, so those two rows alone were removed and the rows after each listed table were appended, not inserted", () => {
    const restored = getTableBeforeUncalledRemoval();
    const rows = [
      { name: "before the pending-count append", routes: restored, table: SIGN_IN_TABLE },
      { name: "before the access and relay appends", routes: restored, table: SUPERSEDED_TABLE },
      { name: "before the relay append", routes: restored, table: ACCESS_TABLE },
      { name: "before the scan-approval append", routes: restored, table: SIGNAL_REMOVAL_TABLE },
      { name: "before the attachments append", routes: restored, table: SCAN_APPROVAL_TABLE },
      { name: "before the uncalled-routes removal", routes: restored, table: SESSION_IMAGES_TABLE },
      { name: "before the owner-acts append, the two uncalled rows left out", routes: REVIEWED_ROUTES, table: UNCALLED_REMOVAL_TABLE },
      { name: "before the permission-prompt append, the two uncalled rows left out", routes: REVIEWED_ROUTES, table: OWNER_ACTS_TABLE },
      { name: "before the held-call append, the two uncalled rows left out", routes: REVIEWED_ROUTES, table: PROMPT_TABLE },
      { name: "before the waiting-line append, the two uncalled rows left out", routes: REVIEWED_ROUTES, table: HELD_CALLS_TABLE },
      { name: "before the line-raise append, the two uncalled rows left out", routes: REVIEWED_ROUTES, table: WAITING_LINE_TABLE },
      { name: "before the change-stream append, the two uncalled rows left out", routes: REVIEWED_ROUTES, table: LINE_RAISE_TABLE },
      { name: "before the browser-notification append, the two uncalled rows left out", routes: REVIEWED_ROUTES, table: CHANGE_STREAM_TABLE },
      { name: "before the device-notification append, the two uncalled rows left out", routes: REVIEWED_ROUTES, table: PUSH_JOIN_TABLE },
      { name: "before the work-panel append, the two uncalled rows left out", routes: REVIEWED_ROUTES, table: DEVICE_PUSH_TABLE },
    ];
    for (const row of rows) assert.equal(getRouteClassDigest(row.routes.slice(0, row.table.rowCount)), row.table.sha256, row.name);
  });

  test("every earlier sign-off is kept as history, marked superseded by the sign-off after it re-signed its rows, with its row count and digest", () => {
    assert.deepEqual(
      ROUTE_CLASS_SIGNOFFS.slice(0, -1).map((signoff) => [signoff.cids, signoff.rowCount, signoff.sha256, signoff.supersededBy]),
      [
        [["2026-11-14T1420_lan-build_c5b9"], 94, "b76036b059ce1c7e0e5f860d94c8afcc678e1b98b8212d21854a7a72d24179fc", RESIGN_CIDS[0]],
        [["2026-11-14T1640_lan-route-classes_a93f"], 102, "3d234a90e3476fabcf110784cedbfbc535753e1bde142da98578bc95dbcfc61a", RESIGN_CIDS[0]],
        [["2026-11-14T2145_lan-cli-channel_5f0c"], 105, "7801ce43f3335b0f6fe0aad59b39425b951fe49ad60116cb601f5dc66ccc9e32", RESIGN_CIDS[0]],
        [[...RESIGN_CIDS, ...CARRIED_CIDS], SIGN_IN_TABLE.rowCount, SIGN_IN_TABLE.sha256, DEVICES_RESIGN_CID],
        [[DEVICES_RESIGN_CID, ...RESIGN_CIDS, ...CARRIED_CIDS], SIGN_IN_TABLE.rowCount, SIGN_IN_TABLE.sha256, PENDING_COUNT_CID],
        [[PENDING_COUNT_CID, DEVICES_RESIGN_CID, ...RESIGN_CIDS, ...CARRIED_CIDS], SUPERSEDED_TABLE.rowCount, SUPERSEDED_TABLE.sha256, OWNER_ROWS_CID],
        [[OWNER_ROWS_CID, PENDING_COUNT_CID, DEVICES_RESIGN_CID, ...RESIGN_CIDS, ...CARRIED_CIDS], SUPERSEDED_TABLE.rowCount, SUPERSEDED_TABLE.sha256, ONBOARDING_CID],
        [[RELAY_ROWS_CID, OWNER_ROWS_CID, PENDING_COUNT_CID, DEVICES_RESIGN_CID, ...RESIGN_CIDS, ...CARRIED_CIDS], RELAY_TABLE.rowCount, RELAY_TABLE.sha256, MERGE_CID],
        [[ONBOARDING_CID, OWNER_ROWS_CID, PENDING_COUNT_CID, DEVICES_RESIGN_CID, ...RESIGN_CIDS, ...CARRIED_CIDS], ACCESS_TABLE.rowCount, ACCESS_TABLE.sha256, CLOSE_CID],
        [[CLOSE_CID, ONBOARDING_CID, OWNER_ROWS_CID, PENDING_COUNT_CID, DEVICES_RESIGN_CID, ...RESIGN_CIDS, ...CARRIED_CIDS], ACCESS_TABLE.rowCount, ACCESS_TABLE.sha256, SIGN_LAST_CID],
        [[SIGN_LAST_CID, CLOSE_CID, ONBOARDING_CID, OWNER_ROWS_CID, PENDING_COUNT_CID, DEVICES_RESIGN_CID, ...RESIGN_CIDS, ...CARRIED_CIDS], ACCESS_TABLE.rowCount, ACCESS_TABLE.sha256, MERGE_CID],
        [[MERGE_CID, UNCONDITIONAL_CID, SIGN_LAST_CID, RELAY_ROWS_CID, CLOSE_CID, ONBOARDING_CID, OWNER_ROWS_CID, PENDING_COUNT_CID, DEVICES_RESIGN_CID, ...RESIGN_CIDS, ...CARRIED_CIDS], MERGED_TABLE.rowCount, MERGED_TABLE.sha256, FRAGMENT_READ_CID],
        [[FRAGMENT_READ_CID, SIGN_LAST_CID, CLOSE_CID, ONBOARDING_CID, OWNER_ROWS_CID, PENDING_COUNT_CID, DEVICES_RESIGN_CID, ...RESIGN_CIDS, ...CARRIED_CIDS], ACCESS_TABLE.rowCount, ACCESS_TABLE.sha256, FULL_TABLE_CID],
        [[FULL_TABLE_CID, FRAGMENT_READ_CID, BUILT_READ_CID, MERGE_CID, UNCONDITIONAL_CID, SIGN_LAST_CID, RELAY_ROWS_CID, CLOSE_CID, ONBOARDING_CID, OWNER_ROWS_CID, PENDING_COUNT_CID, DEVICES_RESIGN_CID, ...RESIGN_CIDS, ...CARRIED_CIDS], MERGED_TABLE.rowCount, MERGED_TABLE.sha256, ITEM_THREAD_CID],
        [[ITEM_THREAD_CID, FULL_TABLE_CID, FRAGMENT_READ_CID, BUILT_READ_CID, MERGE_CID, UNCONDITIONAL_CID, SIGN_LAST_CID, RELAY_ROWS_CID, CLOSE_CID, ONBOARDING_CID, OWNER_ROWS_CID, PENDING_COUNT_CID, DEVICES_RESIGN_CID, ...RESIGN_CIDS, ...CARRIED_CIDS], MERGED_TABLE.rowCount, MERGED_TABLE.sha256, RELAY_ROW_CID],
        [[RELAY_ROW_CID, ITEM_THREAD_CID, FULL_TABLE_CID, FRAGMENT_READ_CID, BUILT_READ_CID, MERGE_CID, UNCONDITIONAL_CID, SIGN_LAST_CID, RELAY_ROWS_CID, CLOSE_CID, ONBOARDING_CID, OWNER_ROWS_CID, PENDING_COUNT_CID, DEVICES_RESIGN_CID, ...RESIGN_CIDS, ...CARRIED_CIDS], MERGED_TABLE.rowCount, MERGED_TABLE.sha256, MERGED_TREE_CID],
        [[MERGED_TREE_CID, RELAY_ROW_CID, ITEM_THREAD_CID, FULL_TABLE_CID, FRAGMENT_READ_CID, BUILT_READ_CID, MERGE_CID, UNCONDITIONAL_CID, SIGN_LAST_CID, RELAY_ROWS_CID, CLOSE_CID, ONBOARDING_CID, OWNER_ROWS_CID, PENDING_COUNT_CID, DEVICES_RESIGN_CID, ...RESIGN_CIDS, ...CARRIED_CIDS], MERGED_TABLE.rowCount, MERGED_TABLE.sha256, MODELS_SERVER_CID],
        [[MODELS_SERVER_CID], AGENT_PIN_TABLE.rowCount, AGENT_PIN_TABLE.sha256, MODELS_SCREEN_CID],
        [[MODELS_SCREEN_CID], IMAGE_PATH_TABLE.rowCount, IMAGE_PATH_TABLE.sha256, ANSWER_IMAGES_CID],
        [[ANSWER_IMAGES_CID], IMAGE_PATH_TABLE.rowCount, IMAGE_PATH_TABLE.sha256, IMAGE_PATH_ROWS_CID],
        [[IMAGE_PATH_ROWS_CID], IMAGE_PATH_TABLE.rowCount, IMAGE_PATH_TABLE.sha256, SIGNAL_REMOVAL_CID],
        [[SIGNAL_REMOVAL_CID], SIGNAL_REMOVAL_TABLE.rowCount, SIGNAL_REMOVAL_TABLE.sha256, SCAN_APPROVAL_CIDS[0]],
        [SCAN_APPROVAL_CIDS, SCAN_APPROVAL_TABLE.rowCount, SCAN_APPROVAL_TABLE.sha256, SCAN_REASONS_CID],
        [[SCAN_REASONS_CID], SCAN_APPROVAL_TABLE.rowCount, SCAN_APPROVAL_TABLE.sha256, GONE_WITHDRAWAL_CID],
        [[GONE_WITHDRAWAL_CID], SCAN_APPROVAL_TABLE.rowCount, SCAN_APPROVAL_TABLE.sha256, LISTENER_OFF_RULING],
        [[LISTENER_OFF_RULING], SCAN_APPROVAL_TABLE.rowCount, SCAN_APPROVAL_TABLE.sha256, ORDER_SEND_KEY_RULING],
        [[ORDER_SEND_KEY_RULING], SCAN_APPROVAL_TABLE.rowCount, SCAN_APPROVAL_TABLE.sha256, INPUT_ALWAYS_RULING],
        [[INPUT_ALWAYS_RULING], SCAN_APPROVAL_TABLE.rowCount, SCAN_APPROVAL_TABLE.sha256, SESSION_IMAGES_RULING],
        [[SESSION_IMAGES_RULING], SESSION_IMAGES_TABLE.rowCount, SESSION_IMAGES_TABLE.sha256, UNCALLED_REMOVAL_CID],
        [[UNCALLED_REMOVAL_CID], UNCALLED_REMOVAL_TABLE.rowCount, UNCALLED_REMOVAL_TABLE.sha256, AGENT_EFFORT_CID],
        [[AGENT_EFFORT_CID], UNCALLED_REMOVAL_TABLE.rowCount, UNCALLED_REMOVAL_TABLE.sha256, AGENT_EFFORT_CHILD_CID],
        [[AGENT_EFFORT_CHILD_CID], UNCALLED_REMOVAL_TABLE.rowCount, UNCALLED_REMOVAL_TABLE.sha256, OWNER_ACTS_CID],
        [[OWNER_ACTS_CID], OWNER_ACTS_TABLE.rowCount, OWNER_ACTS_TABLE.sha256, RELAY_ANSWER_CID],
        [[RELAY_ANSWER_CID], OWNER_ACTS_TABLE.rowCount, OWNER_ACTS_TABLE.sha256, REOFFER_CID],
        [[REOFFER_CID], OWNER_ACTS_TABLE.rowCount, OWNER_ACTS_TABLE.sha256, RELAY_LIMITS_CID],
        [[RELAY_LIMITS_CID], OWNER_ACTS_TABLE.rowCount, OWNER_ACTS_TABLE.sha256, PROMPT_ROWS_CID],
        [[PROMPT_ROWS_CID], PROMPT_TABLE.rowCount, PROMPT_TABLE.sha256, PROMPT_REASONS_CID],
        [[PROMPT_REASONS_CID], PROMPT_TABLE.rowCount, PROMPT_TABLE.sha256, HELD_CALLS_CID],
        [[HELD_CALLS_CID], HELD_CALLS_TABLE.rowCount, HELD_CALLS_TABLE.sha256, WAITING_LINE_CID],
        [[WAITING_LINE_CID], WAITING_LINE_TABLE.rowCount, WAITING_LINE_TABLE.sha256, LINE_RAISE_CID],
        [[LINE_RAISE_CID], LINE_RAISE_TABLE.rowCount, LINE_RAISE_TABLE.sha256, CHANGE_STREAM_CID],
        [[CHANGE_STREAM_CID], CHANGE_STREAM_TABLE.rowCount, CHANGE_STREAM_TABLE.sha256, HELD_ASK_CID],
        [[HELD_ASK_CID], CHANGE_STREAM_TABLE.rowCount, CHANGE_STREAM_TABLE.sha256, WAITING_MARK_CID],
        [[WAITING_MARK_CID], CHANGE_STREAM_TABLE.rowCount, CHANGE_STREAM_TABLE.sha256, PUSH_JOIN_CID],
        [[PUSH_ROWS_CID], PUSH_TABLE.rowCount, PUSH_TABLE.sha256, PUSH_JOIN_CID],
        [[PUSH_JOIN_CID], PUSH_JOIN_TABLE.rowCount, PUSH_JOIN_TABLE.sha256, DEVICE_PUSH_CIDS[0]],
        [DEVICE_PUSH_CIDS, DEVICE_PUSH_TABLE.rowCount, DEVICE_PUSH_TABLE.sha256, WORK_PANEL_CID],
      ],
    );
  });

  test("every row past the first 94 of the table with the two uncalled rows put back is the reviewer's signed line at its place", () => {
    const added = getTableBeforeUncalledRemoval().slice(FIRST_SIGNED_ROW_COUNT).map((entry) => `${entry.route} ${entry.cls}`);
    assert.deepEqual(added, [...SIGNED_REMOTE_LINES, SIGNED_PENDING_COUNT_LINE, ...SIGNED_ACCESS_LINES, ...SIGNED_RELAY_LINES, SIGNED_AGENT_PIN_LINE, ...SIGNED_SCAN_APPROVAL_LINES, SIGNED_ATTACHMENTS_LINE, ...SIGNED_OWNER_ACT_LINES, ...PROMPT_LINES, ...HELD_CALL_LINES, SIGNED_WAITING_LINE_LINE, SIGNED_LINE_RAISE_LINE, SIGNED_CHANGE_STREAM_LINE, ...SIGNED_PUSH_LINES, ...SIGNED_DEVICE_PUSH_LINES, SIGNED_WORK_PANEL_LINE]);
  });

  test("the re-sign's class changes are in the table as signed", () => {
    const lines = new Set(REVIEWED_ROUTES.map((entry) => `${entry.route} ${entry.cls}`));
    assert.deepEqual(RESIGNED_CLASS_CHANGES.filter((line) => !lines.has(line)), []);
  });
});

test("the pre-auth set is exactly the three sign-in files and the code POST", () => {
  assert.deepEqual([...REMOTE_PRE_AUTH_ROUTES].sort(), ["GET /sign-in.css", "GET /sign-in.html", "GET /sign-in.js", "POST /api/remote/register"]);
});

test("the remote-cli class holds exactly the three signed lines, so a fourth cli route fails", () => {
  const cli = REVIEWED_ROUTES.filter((entry) => entry.cls === "remote-cli").map((entry) => `${entry.route} ${entry.cls}`);
  assert.deepEqual(cli, SIGNED_CLI_LINES);
});

test("each route has exactly one class entry", () => {
  const routes = REVIEWED_ROUTES.map((entry) => entry.route);
  assert.equal(new Set(routes).size, routes.length);
});

test("an unknown route has no class and HEAD reads its GET class", () => {
  const rows = [
    { name: "unknown path", method: "GET", path: "/api/not-a-route", expected: null },
    { name: "known path under another method", method: "POST", path: "/api/health", expected: null },
    { name: "HEAD of a page GET", method: "HEAD", path: "/api/health", expected: "page" },
    { name: "HEAD of an agent GET", method: "HEAD", path: "/api/dashboard/daemon-status", expected: "agent" },
    { name: "agent mutation", method: "POST", path: "/api/queue/items", expected: "agent" },
    { name: "loopback admin route", method: "DELETE", path: "/api/remote/devices/:id", expected: "remote-admin" },
  ] as const;
  for (const row of rows) assert.equal(getRouteClass(row.method, row.path), row.expected, row.name);
});

const PUBLIC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
// a base the page appends a computed sub-path to (queue.jsx → sendOwnerRequestQ) → covered when a class sits under it
const PAGE_API_BASES = new Set(["/api/queue/owner"]);
const API_LITERAL = /(["'`])(\/api\/[^"'`]*?)\1/g;

/** Every `/api/` path literal in the page sources, query dropped and `${…}` segments read as a route parameter. */
async function collectPageApiPaths(): Promise<Set<string>> {
  const entries = await readdir(path.join(PUBLIC_ROOT, "src"), { recursive: true });
  const files = [...entries.filter((entry) => /\.jsx?$/.test(entry)).map((entry) => path.join("src", entry)), "sign-in.js"];
  const sources = await Promise.all(files.map((file) => readFile(path.join(PUBLIC_ROOT, file), "utf8")));
  const paths = new Set<string>();
  for (const source of sources) {
    for (const match of source.matchAll(API_LITERAL)) {
      const pathPart = (match[2] ?? "").split("?")[0] ?? "";
      paths.add(pathPart.replace(/\$\{[^}]*\}/g, ":param"));
    }
  }
  return paths;
}

function isClassedPath(pagePath: string, classedPaths: readonly string[]): boolean {
  if (PAGE_API_BASES.has(pagePath)) return classedPaths.some((route) => route.startsWith(`${pagePath}/`));
  const segments = pagePath.split("/");
  return classedPaths.some((route) => {
    const routeSegments = route.split("/");
    return routeSegments.length === segments.length && routeSegments.every((part, index) => part === segments[index] || part.startsWith(":") || segments[index] === ":param");
  });
}

test("every API path the page calls has a route class, so a new page call cannot fail unseen on a phone", async () => {
  const classedPaths = REVIEWED_ROUTES.map((entry) => entry.route.split(" ")[1] ?? "");
  const pagePaths = await collectPageApiPaths();
  const unclassed = [...pagePaths].filter((pagePath) => !isClassedPath(pagePath, classedPaths));
  assert.ok(pagePaths.size > 50, `page API literals found: ${pagePaths.size}`);
  assert.deepEqual(unclassed, [], "classify these page calls in remote/route-classes.ts with a reviewer sign-off");
});
