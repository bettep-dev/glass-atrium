// SoT for the Claude system design diagrams — 7 v2 mermaid diagram sources + descriptions.
// Why a TS module (rejected: depending on Obsidian md) — dropping the md dependency blocks the fs.stat ENOENT regression · the Node loader's permanent import cache removes mtime polling · as const verifies the count of 7 at compile time.
// To apply after editing: npm run build → restart with launchctl kickstart.

import type { DetailGrade } from "./content-budget.js";

// 7 v2 mermaid diagrams. slug matches the frontend TAB_ORDER 1:1.
export interface DiagramSource {
	id: number;
	slug: string;
	title: string;
	description: string;
	mermaid_source: string;
}

// slug matches the v2-* mapping of parser.ts slugifySection — the frontend TAB_ORDER depends on it.
// Readability split: overview/loops/team each split into 2 (≈15-20 nodes/graph) + boundary nodes keep cross-graph links.
// Node labels compressed to 1 line — details are shown in the click modal (description / connected flows).
// Labels/titles/descriptions are English (shipped visible surface) · edge/node label vocabulary is coupled to the flow-extractor LABEL_RULES / NODE_TYPE_RULES keywords — label changes require the classification parity test (architecture.flow-extractor).

export const DIAGRAMS = [
	{
		id: 1,
		slug: "v2-overview-entry",
		title: "How work enters and gets assigned",
		description:
			"Three kinds of input — a code repository, a user's message, or a scheduled background job — wake the main orchestrator, which runs its four-step routine and hands the work to the right specialist agents. Agent tool calls pass through safety checks before any result is saved. Saved results flow onward into the data layer (the second overview diagram), from which finished documents are rendered for export by a headless Chromium.",
		mermaid_source: `flowchart LR
    subgraph entry["External inputs"]
        repo[Project repository]
        user[User input]
    end

    subgraph daemon["Scheduled background jobs (daemons)"]
        autoagent_d[Self-improvement loop daemon]
        wiki_d[Wiki daemon]
        cron["Scheduled background jobs"]
    end

    subgraph orch["Orchestrator (main session)"]
        main_session["Plans the work, then assigns it"]
    end

    subgraph agents["Specialist agents"]
        agent_layer["24 agents"]
    end

    subgraph hooks["Safety checks & tracking"]
        hook_pipeline["Hooks"]
    end

    subgraph data["Data layer (PostgreSQL glass_atrium DB)"]
        pg_db[("PostgreSQL")]
    end

    subgraph export["Document export"]
        doc_export["Export via Chromium"]
    end

    from_improvement[/"← Data · documents · improvement layer<br/>(boundary: instruction updates)"/]
    to_html_gate[/"→ Data · documents · improvement layer<br/>(boundary: document POST)"/]

    repo --> orch
    user --> orch
    daemon --> orch
    orch -- "assigns work" --> agents
    agents -- "tool calls" --> hooks
    agents -- "saves documents" --> to_html_gate
    hooks -- "saves results" --> data
    data -- "renders stored content" --> export
    from_improvement -- "instruction updates" --> agents`,
	},
	{
		id: 2,
		slug: "v2-overview-data",
		title: "Where results are stored and how the system learns",
		description:
			"Everything the hooks record lands in one PostgreSQL database; the monitor website reads that database to show dashboards. Finished documents are posted through a validation gate and stored once — as HTML if the user asked to share it, otherwise as a compact internal format. The learning loops read the same data to gradually improve the agents' instructions.",
		mermaid_source: `flowchart LR
    from_hooks[/"← Entry · orchestration layer<br/>(boundary: hook INSERT)"/]

    subgraph data["Data layer (PostgreSQL glass_atrium DB)"]
        pg_db[("PostgreSQL database")]
    end

    subgraph doc_storage["Document body storage (HTML only)"]
        html_root[/"Shareable HTML store"/]
    end

    subgraph improvement_loop["Learning loops"]
        learn_loop["Learning loop"]
        autoagent_loop["AutoAgent loop"]
    end

    subgraph ecc_fs["Learning-signal storage"]
        learning_files["Learning-signal files"]
    end

    subgraph monitor_web["Monitoring (route layer)"]
        monitor["Monitor website"]
        html_gate["Document validation gate"]
        monitor_api["Monitor web APIs"]
    end

    subgraph exposure_route["Share it or keep internal?"]
        request_branch{"Share it or keep internal?"}
        exposed_html["Shareable HTML"]
        hidden_token["Internal-only format"]
        request_branch -->|share| exposed_html
        request_branch -->|internal| hidden_token
    end

    to_agents[/"→ Entry · orchestration layer<br/>(boundary: 2-tier instruction update)"/]
    from_agents[/"← Entry · orchestration layer<br/>(boundary: document POST)"/]

    from_hooks -- "records" --> data
    data --> improvement_loop
    learning_files -- "confidence signals" --> autoagent_loop
    learning_files -. "feature-flag gate" .-> autoagent_loop
    data --> monitor_web
    data -- "learning data" --> monitor_api
    monitor_api -- "dashboard rows" --> monitor
    improvement_loop -. "improves agent instructions" .-> to_agents
    from_agents -- "posts finished document" --> html_gate
    html_gate -- "validated" --> monitor_api
    monitor_api -. "decide share vs internal" .-> request_branch
    exposed_html -- "HTML body" --> html_root
    hidden_token -- "internal body" --> pg_db
    monitor_api -- "stores document" --> html_root
    monitor_api -- "document row" --> pg_db
    monitor -- "mark done" --> monitor_api`,
	},
	{
		id: 3,
		slug: "v2-hooks",
		title: "The safety-check pipeline around each tool action",
		description:
			"When a session starts, every tool action passes through pre-execution safety gates; if a gate blocks, the action never runs. Actions that pass are executed, then post-action correctors clean up and lifecycle trackers record what happened into the database. A few advisory checks only warn and never block.",
		mermaid_source: `flowchart LR
    subgraph session_start["Session start"]
        s_orch[session-orchestrator]
    end

    subgraph pre_gate["Before the action runs"]
        safety_gates["Pre-execution safety gates"]
        advisories["Advisory checks (warnings only)"]
    end

    matrix["Rule-consistency check"]
    rule_loading["Rule loading"]
    telemetry["Agent telemetry hook"]

    tool_exec{tool execution}
    block_result[blocked]

    post_correct["Post-action correctors"]
    lifecycle["Lifecycle trackers"]
    eval_grader["Result grader"]
    pg_sink[("Database")]

    s_orch --> safety_gates
    s_orch --> matrix
    s_orch -- "on Agent call" --> telemetry
    matrix --> rule_loading
    rule_loading -. "supplies rules to" .-> safety_gates
    advisories -. "warn only" .-> safety_gates
    safety_gates -- "pass" --> tool_exec
    safety_gates -- "block" --> block_result
    telemetry --> pg_sink
    tool_exec --> post_correct
    post_correct --> lifecycle
    lifecycle --> pg_sink
    lifecycle -- "records outcome" --> eval_grader
    eval_grader -. "reads results" .-> pg_sink`,
	},
	{
		id: 4,
		slug: "v2-loops-learn",
		title: "How the system turns outcomes into patterns",
		description:
			"After each task an agent reports how it went; a collector gathers those signals plus correction and quality flags. An aggregator sorts the patterns into a 'what worked' bucket and a 'what failed' bucket, then a confidence gate decides which patterns are trustworthy enough to act on. The trusted patterns flow into the self-improvement loop (next diagram).",
		mermaid_source: `flowchart LR
    subgraph work["Task execution"]
        agent_work[agent task]
        outcome_block[COMPLETION report]
    end

    subgraph signal["Learning signal collection"]
        signal_collect["Collects learning signals"]
    end

    subgraph aggregate["Learning aggregation"]
        aggregator["Sorts patterns by outcome"]
        ctm["What worked"]
        epm["What failed"]
    end

    subgraph promotion["Confidence gate"]
        flag_gate{"Trustworthy enough to apply?"}
        ladder["Confidence scoring"]
        floor_node["Held back (not trusted yet)"]
    end

    measurement["Usage measurement"]

    to_autoagent[/"→ AutoAgent self-improvement loop<br/>(boundary: cycle input)"/]

    agent_work --> outcome_block
    outcome_block --> signal_collect
    signal_collect --> aggregator
    aggregator --> ctm
    aggregator --> epm

    agent_work --> measurement

    ctm --> flag_gate
    epm --> flag_gate
    flag_gate --> ladder
    flag_gate -. "not trusted yet" .-> floor_node
    ladder -- "trusted patterns" --> to_autoagent
    floor_node -. "held back, retried later" .-> to_autoagent
    measurement -. "evidence" .-> to_autoagent`,
	},
	{
		id: 5,
		slug: "v2-loops-autoagent",
		title: "How agent instructions get auto-improved",
		description:
			"A daily background job takes the trusted patterns, drafts one improvement per agent, and runs it through pre-checks, a cost cap, and a trial run. Safe changes apply automatically; risky ones wait for a person's approval. After a change is applied, the system watches whether results improve and feeds that back into the learning loop.",
		mermaid_source: `flowchart LR
    from_learn[/"← Learning loop<br/>(boundary: trusted patterns)"/]

    subgraph autoagent["Drafting & checking an improvement"]
        cycle["daemon-cycle.sh · daily run"]
        vet["Pre-checks & trial run"]
        tier_classify{"Safe to auto-apply?"}
    end

    subgraph apply["Applying the change"]
        auto_apply["Apply automatically"]
        safety_queue["Wait for human approval"]
        user_decision["Person approves or rejects"]
        applied["Instruction updated"]
        regression["Watch whether results improve"]
    end

    subgraph improvement_view["Dashboard"]
        dashboard["#improvement dashboard"]
    end

    to_learn[/"→ Learning loop<br/>(boundary: outcomes fed back)"/]

    from_learn --> cycle
    cycle --> vet
    vet --> tier_classify
    tier_classify -- "yes" --> auto_apply
    tier_classify -- "no" --> safety_queue
    safety_queue --> user_decision
    auto_apply --> applied
    user_decision -- "approve" --> applied
    applied --> regression
    regression -. "outcomes fed back" .-> to_learn

    applied -. "applied changes" .-> dashboard`,
	},
	{
		id: 6,
		slug: "v2-team-orchestration",
		title: "How the orchestrator runs and checks a build team",
		description:
			"The orchestrator plans the work, runs a series of safety probes, then assigns it to a coding team. For complex plans a direction-check team (a reviewer plus a developer) confirms the plan is feasible before any code is written. Code is reviewed before merge, and repeated failures escalate to a debugger; the document team is shown in the next diagram.",
		mermaid_source: `flowchart LR
    subgraph orchestrator["Orchestrator (main session)"]
        continuity_hook["Session start: reload open progress"]
        invest[Investigation]
        decision[Decision]
        delegate[Delegation + CID]
        monitor[Monitoring]
        continuity_hook --> invest
    end

    probes["Pre-delegation safety probes"]

    subgraph code_team["Coding team"]
        planner_c["glass-atrium-intel-planner (writes the plan)"]
        stage2_gate{"Plan feasible? (complex plans)"}
        cr_verdict["glass-atrium-qa-code-reviewer (plan check)"]
        dev_verdict["developer (plan check)"]
        dev_wave["DEV agents (write the code)"]
        reviewer["glass-atrium-qa-code-reviewer (reviews the code)"]
        glass-atrium-qa-debugger["glass-atrium-qa-debugger (handles repeat failures)"]
    end

    subgraph code_out["Coding team output"]
        git_pr[(Git PR merge)]
    end

    to_doc[document team → documents · storage graph]
    from_doc[← POST output · documents · storage graph]

    invest --> decision
    decision --> probes
    probes -- "all pass" --> delegate
    probes -. "any fails → halt + fix" .-> decision
    delegate --> to_doc
    delegate --> code_team

    %% progress-file resume — document team reached via boundary node
    continuity_hook -. "reads a progress file when resuming" .-> to_doc

    %% anti-slop skill binding
    reviewer -. "self-checks against anti-slop skill" .-> reviewer

    planner_c -- "complex plan" --> stage2_gate
    stage2_gate -- "both must approve" --> cr_verdict
    stage2_gate -- "both must approve" --> dev_verdict
    cr_verdict -- "approved → build" --> dev_wave
    dev_verdict -- "approved → build" --> dev_wave
    cr_verdict -. "needs changes → replan" .-> planner_c
    dev_verdict -. "not feasible → replan" .-> planner_c
    dev_wave -- "code" --> reviewer
    reviewer -- "approve" --> git_pr
    dev_wave -. "2nd failure" .-> glass-atrium-qa-debugger
    glass-atrium-qa-debugger -- "fix complete" --> reviewer

    from_doc --> monitor
    git_pr --> monitor
    monitor -- "blocked/fail" --> delegate`,
	},
	{
		id: 7,
		slug: "v2-team-docs",
		title: "How the document team produces and stores a document",
		description:
			"Research, planning, domain, and reporting agents work in sequence to produce a document, which is always saved through the document API into a single store (never written to disk directly). If the document needs strong visual quality, a designer joins to advise. Once posted, control returns to the orchestrator's monitoring step.",
		mermaid_source: `flowchart LR
    from_orch[← delegation · orchestration graph]
    to_monitor[Monitoring verification → orchestration graph]

    subgraph doc_team["Document team"]
        glass-atrium-intel-researcher["glass-atrium-intel-researcher (gathers sources)"]
        planner_d["glass-atrium-intel-planner (plans the doc)"]
        glass-atrium-design-designer["glass-atrium-design-designer (advises on visuals)"]
        domain["domain agents (fill in content)"]
        glass-atrium-intel-reporter["glass-atrium-intel-reporter (writes the doc)"]
    end

    subgraph clauded_routes["Document API"]
        post_api[/"Save document (POST)"/]
        put_api[/"Update document (PUT)"/]
        delete_api[/"Delete document (DELETE)"/]
        manage_api["Document management API"]
    end

    subgraph storage_html["Document store"]
        html_root[/"Saved documents (the single store)"/]
        docs_row[(Document database row)]
    end

    subgraph legacy_store["Old copies (read-only)"]
        md_root[/"Old document copies (read-only)"/]
    end

    from_orch --> glass-atrium-intel-researcher
    from_orch -. "reads a progress file when resuming" .-> planner_d

    glass-atrium-intel-researcher -- "research results" --> planner_d
    planner_d -- "plan document" --> domain
    domain -- "domain content" --> glass-atrium-intel-reporter
    glass-atrium-intel-reporter -- "save" --> post_api
    planner_d -- "save" --> post_api
    planner_d -. "if visually heavy" .-> glass-atrium-design-designer
    glass-atrium-design-designer -. "advice" .-> planner_d
    glass-atrium-design-designer -. "advice" .-> glass-atrium-intel-reporter

    post_api -- "stores file" --> html_root
    post_api -- "adds row" --> docs_row
    put_api -- "marks done/in-progress" --> docs_row
    delete_api -- "removes file" --> html_root
    delete_api -- "removes row" --> docs_row
    delete_api -. "old copies only" .-> md_root

    post_api --> to_monitor`,
	},
] as const satisfies readonly DiagramSource[];

// Compile-time count check — the 7-diagram invariant parser.ts depends on (v2-team split in 2).
type _AssertDiagramCount = (typeof DIAGRAMS)["length"] extends 7 ? true : never;
const _diagramCount: _AssertDiagramCount = true;
// No usages → void reference to avoid the tsc unused-local error.
void _diagramCount;

// Explicit daemon → mermaid node id binding — the sole basis for lighting node rings in the live overlay.
// Node ids must exist in the DIAGRAMS mermaid_source above (verified by the architecture.daemon-binding test).
export const DAEMON_NODE_BINDINGS: Readonly<Record<string, readonly string[]>> = {
	autoagent: ["autoagent_d"],
	wiki: ["wiki_d"],
};

// Health parts (health-model.js HEALTH_CARD_DEFS) → canonical drawn node ids (ADR-11).
// The place that makes the ring and the table read the same roster — every part must have a drawn node, and
// an empty list is a failure (ADR-14: the governing value is part coverage, not the budget).
// The two daemons that overlap with DAEMON_NODE_BINDINGS point to the same nodes as that table (ADR-19).
export const PART_NODE_BINDINGS: Readonly<Record<string, readonly string[]>> = {
	pg: ["pg_db"],
	browser: ["doc_export"],
	"daemon-cycle": ["autoagent_d"],
	"glass-atrium-wiki-curator": ["wiki_d"],
	"hook-chain": ["hook_pipeline"],
};

// Drawn node → the description the detail panel reads (ADR-20). The schema's FlowNode.description was declared
// for click details from the start (types/architecture.ts), but nothing filled it, so all nine nodes were
// empty — removing the table makes the details the only surface, so it is filled here.
// Keys are unscoped mermaid ids: nodes in the six source pieces that use the same id get the same description too,
// but those are documents that aren't drawn, and the same id means the same part, so they don't diverge.
// Content rule — don't rewrite the label (the panel already shows the label as the name). Write only what the drawn edges and the canonical
// description say: writing a fact not found there would make this table, not the map, the source.
export const NODE_DESCRIPTIONS: Readonly<Record<string, string>> = {
	user: "Where a run starts when a person types. The utterance goes to the orchestrator, which decides what work it implies.",
	autoagent_d:
		"Scheduled job that reads the recorded outcomes and proposes instruction improvements. It wakes the orchestrator rather than editing anything itself.",
	wiki_d:
		"Scheduled job that compiles and indexes the wiki store, then wakes the orchestrator with what it found.",
	cron: "The schedule itself — the launchd jobs that run the daemons' daily cycles.",
	main_session:
		"The orchestrator. It plans the work and assigns it; carrying the work out is the specialist agents' job, not its own.",
	agent_layer:
		"The specialist agents the orchestrator assigns work to. Their tool calls are what the hook pipeline sees.",
	hook_pipeline: "Checks every agent tool call, can stop it, and records what happened.",
	pg_db:
		"The PostgreSQL database. Agent documents and hook records both land here, and it is the single store the export path reads from.",
	doc_export: "Renders the stored documents for export through a headless Chromium.",
};

// This module's own name → parser.ts serves it as the doc_path response field.
// Repo-relative literal, never import.meta.url → the remote listener sends no absolute local path off the Mac.
export const DIAGRAMS_SOURCE_PATH = "monitor/src/server/architecture/diagrams-source.ts";

export type DiagramSlug = (typeof DIAGRAMS)[number]["slug"];

// The single canonical map actually drawn on screen. The budget (content-budget) applies only to this drawn string; the 7 source pieces stay unmodified
// — daemon-binding · flow-extractor parity keep targeting the source.
// Editing rule: always apply label/prose changes to mermaid_source and regenerate drawn by reapplying the reduction.
export interface CanonicalMap {
	slug: DiagramSlug;
	mermaid_drawn: string;
	detail: DetailGrade;
	// Self-description of the flow drawn (ADR-9). The source description must speak about the source, so the two diverge —
	// because the source description names `repo`, which isn't in drawn. When unset, the parser falls back to the source description.
	description?: string;
	// Title that speaks about what is drawn (ADR-16). The SVG's aria-label and embedded <title> carry this string, so
	// if the source title remained, screen readers would first read a picture that isn't drawn. When unset, it falls back to the source title in the same place as the description.
	title?: string;
	// Source node ids dropped from drawn. The budget test checks each entry's presence/absence, but no machine checks the list's completeness.
	omitted_node_ids: readonly string[];
}

export const CANONICAL_MAP: CanonicalMap = {
	slug: "v2-overview-entry",
	// `faithful` reassignment (ADR-15) — the settled flow fails under `balanced` (9/6) with edges 7/6.
	// The cap row values are untouched; the assignment moves to an already declared row — a different act from fitting the gauge to the picture.
	// Honestly: `faithful` is a row never enforced until today, so it isn't a verified row but one being switched on for the first time.
	// The slack in the band (9/14) is covered not by the budget but by regression locks ①②③ and the coverage assertion.
	detail: "faithful",
	// Title that speaks about what is drawn (ADR-16) — the picture doesn't stop at assignment; it goes on to saving and export.
	title: "How a command is carried out",
	// Description that speaks about what is drawn (ADR-9) — names all seven steps of the flow and does not name `repo`.
	description:
		"A user utterance or a scheduled background job wakes the orchestrator; the orchestrator plans the work and assigns it to the specialist agents; every tool call the agents make passes through the hook pipeline's safety checks and tracking, and the resulting records are saved to the PostgreSQL database, from which finished documents are rendered for export by a headless Chromium.",
	/**
	 * Reduced version — shaped to pass the render constraints (width · content-budget counter).
	 * It is the flow by which a command is carried out, not a map (ADR-6): utterance · scheduled job → orchestrator → agents → hooks →
	 * PostgreSQL → document export. The last step isn't decoration but what the `/api/health` `browser` verdict actually
	 * measures — the startup result of the shared chromium used for clauded-docs export, and turning what was saved into a form
	 * people can take away is where the command ends (ADR-14: the governing value is part coverage, not the budget).
	 * Reduction: the 2 boundary node kinds and their edges are removed — the other six pieces aren't drawn, so they are markers with no destination.
	 * The source's document step exits through a boundary node (`to_html_gate`), but drawn erases that boundary, so the destination is
	 * pulled into the data zone — the same absorption 39546 ADR-7 did for `to_data`.
	 * `repo` has no step in the flow, so it is dropped (ADR-8) — it stays in the source and goes on the ledger.
	 * Not for lack of room: reverting it under `faithful` would still pass at 10 nodes · 8 edges (ADR-15 §8).
	 * Label headroom: `main_session`'s `Plans the work, then assigns it` is the longest label at 31 characters; the faithful label cap is 50.
	 * Labels are short display names drawn on one line in the 30px map font — long explanations are carried by NODE_DESCRIPTIONS.
	 * Labels don't start with the zone title, so every zone title is visible (titles are hidden only when a single member repeats the title).
	 * The words `daemon` · `Chromium` in labels are what flow-extractor NODE_TYPE_RULES reads the node type from; removing them makes FlowNode.type false.
	 * Nodes 9/14 · edges 7/18 are loose in the same direction — so what guards volume is not the band but
	 * the regression locks in `architecture.budget.test.ts`: ① (exact measured values pinned) ② (both cap rows pinned) ③ (drawn ⊆ source).
	 * Don't move this comment into the mermaid string — drawn is counted, so a comment would be counted as content.
	 * Direction LR — the same direction as the seven source pieces. If only drawn used a different direction, the counts would match (AC-10) but the form people read would diverge.
	 * The screen splits this string into two rows at render time and stacks them as ⊐ — top row LR (Inputs→Agents) · bottom row RL (Safety→Documents),
	 * with Safety standing under Agents. The two edges joining the rows are left out of the layout and drawn by the screen as orthogonal polylines
	 * (architecture.jsx getMapRowsAR · setMapRowLayoutAR) — the stored string is unchanged.
	 * The canvas's default view is an overview fitting the whole picture centered at `0.7 × min(contain, 1)` scale, with no floor so nothing is clipped
	 * (architecture.jsx getDefaultViewScaleAR) — details are read by zooming in, so the overview's text size is set by the graph's side length relative to the pane, not the direction.
	 * `<br/>` in labels · zone titles · edge labels doesn't decide the picture's lines — the screen (architecture.jsx buildSingleLineMapSourceAR) removes them all and draws one line.
	 * Why they stay: the flow-extractor ADR-20 section uses this string to measure whether the parser folds `<br/>` and reads it the same as the source labels.
	 * Not a single character is lost: `<br/>` was inserted next to existing spaces and the counter strips tags
	 * (content-budget getLabelText), so label character counts stay the same, and the screen's label→node id stamping also reads textContent and matches.
	 * The reduction goes into drawn only — the seven source pieces are documents that aren't drawn, but the flow-extractor test matches their zone title
	 * strings exactly, so adding the same `<br/>` to the source would only break that match while the drawing stays the same.
	 * Sides of the drawn ⊐ (mermaid 11.15.0 + ELK + public/mermaid-config.js, SVG user units, measured): 1452×853.
	 * pane width = viewport width - 290px · height = viewport height - 158px (measured 1396×800→1106×642 · 1512×850→1222×692 ·
	 * 1920×1080→1630×922) — an allocation where the map uses the whole pane (ADR-20).
	 * Why the height side is a constant, not a ratio: the chrome above (main padding · PageHeader · card border/margin) is
	 * fixed in pixels, so that share doesn't grow with the viewport. The measured 158 above is from the gauge fixture with the health
	 * storage alert strip (45) showing; without that strip it is 113 (687 · 737 · 967 at the same three viewports).
	 * Previously base.css's `.card-body { max-height: 70vh }` sat on top of this and clipped the height to 0.68 of the viewport
	 * (pane 540 at 1396×800); lifting that cap on this screen gave the current values.
	 * The ⊐ may hit height before width — the pane height is bounded so the title of the part health block below it stays on the first screen
	 * (architecture.jsx getFirstScreenCanvasHeightAR).
	 * Reverting the direction or adding nodes/labels changes the overview scale and the zoomed label size, so re-measure —
	 * the gauge is test/architecture.map-fit.e2e, which measures clipping at those three viewports directly by box position, not by scale.
	 * Layout/theme are supplied globally by public/mermaid-config.js — a `%%{init}%%` directive here would become a copy of that config.
	 * Carrying the same config as YAML frontmatter would count the two `---` lines as edges, raising the count by exactly 2
	 * (still within the cap under `faithful`, so the gauge measures that increment rather than a cap violation).
	 * Only role colors remain in the source — classDef assignment is content saying which node is the focus, so config can't replace it.
	 */
	mermaid_drawn: `flowchart LR
    subgraph entry["Inputs"]
        user[User input]
    end

    subgraph daemon["Daemons"]
        autoagent_d["Self-improvement <br/>loop daemon"]
        wiki_d[Wiki daemon]
        cron["Scheduled <br/>background jobs"]
    end

    subgraph orch["Orchestrator"]
        main_session["Plans the work, <br/>then assigns it"]
    end

    subgraph agents["Agents"]
        agent_layer["24 agents"]
    end

    subgraph hooks["Safety"]
        hook_pipeline["Hooks"]
    end

    subgraph data["Store"]
        pg_db[("PostgreSQL")]
    end

    subgraph export["Documents"]
        doc_export["Export via <br/>Chromium"]
    end

    user --> orch
    daemon --> orch
    orch -- "assigns <br/>work" --> agents
    agents -- "tool <br/>calls" --> hooks
    agents -- "saves <br/>documents" --> data
    hooks -- "saves <br/>results" --> data
    data -- "renders stored <br/>content" --> export

    classDef focal fill:#383c43,stroke:#2dd4bf,stroke-width:2px,color:#fafaf9
    classDef external fill:#332e2a,stroke:#544c47,color:#a09a96
    classDef security fill:#332e2a,stroke:#a78bfa80,stroke-width:2px,stroke-dasharray:4 4,color:#fafaf9
    class main_session focal
    class user external
    class hook_pipeline security`,
	omitted_node_ids: ["repo", "from_improvement", "to_html_gate"],
};
