// Mermaid flowchart → SystemFlowGraph edge extractor (parser.ts turns v2 mermaid blocks into flows[]/nodes[]).
// Split into its own module — the regex tables (edge syntax, label heuristics) are the parser's largest tuning surface, so they are isolated from parser.ts's doc-level concerns + heuristic tables stay greppable.
// Intentional subset (not a full parser): handled = node defs (incl. hyphen ids) · edges (solid/dashed/thick · compact/split-label/chained) · subgraph. Not handled (surfaced via unmappedLabels + warn) = linkStyle/classDef · click · exotic edge ops (--o, --x, ===).

import type {
  EdgeStyle,
  EdgeType,
  FlowEdge,
  FlowNodeType,
} from "../types/architecture.js";

export interface FlowExtractorLogger {
  warn(obj: object, msg?: string): void;
  info(obj: object, msg?: string): void;
}

export interface ExtractedNode {
  id: string;                       // raw mermaid id (e.g. "EXT", "DAEMON")
  label: string;                    // human label, <br> stripped
  shape: "rect" | "round" | "diamond" | "cylinder" | "default";
  subgraphId: string | null;        // owning subgraph id, null if top-level
}

export interface ExtractedSubgraph {
  id: string;
  label: string;
  members: string[];                // child node ids
}

export interface ExtractedFlow {
  nodes: ExtractedNode[];
  subgraphs: ExtractedSubgraph[];
  edges: FlowEdge[];
  unmappedLabels: string[];
}

// Per-section caller-supplied context — the extractor is purely syntactic and returns only raw nodes+edges keyed by mermaid id · the caller (parser.ts) maps them to the final SystemFlowGraph layer/node ids.
export interface ExtractFlowsOptions {
  // Prefix put in front of the mermaid id when building FlowEdge.from/to — per-section id scoping (e.g. "v2-overview.EXT") prevents collisions in the single flows[].
  idPrefix: string;
  // synthesized FlowEdge.id prefix ("v2-hooks.e0", ...).
  edgeIdPrefix: string;
  logger: FlowExtractorLogger;
}

/**
 * Parses a single mermaid flowchart source string into structured nodes,
 * subgraphs, and edges. Defensive: malformed lines are skipped + counted in
 * unmappedLabels rather than thrown.
 */
export function extractFlows(
  mermaidSource: string,
  options: ExtractFlowsOptions,
): ExtractedFlow {
  const { idPrefix, edgeIdPrefix, logger } = options;
  const nodes = new Map<string, ExtractedNode>();
  const subgraphs: ExtractedSubgraph[] = [];
  const edges: FlowEdge[] = [];
  const unmappedLabels: string[] = [];

  // Subgraph stack — only 1-level nesting is used (deeper nests parse too, but the innermost is the membership owner).
  const subgraphStack: ExtractedSubgraph[] = [];
  let edgeOrdinal = 0;

  const lines = mermaidSource.split("\n");
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const rawLine = lines[lineIdx] ?? "";
    const line = rawLine.trim();
    if (line === "" || line.startsWith("%%")) {
      // Blank or mermaid comment — skip.
      continue;
    }
    // flowchart / graph header lines.
    if (/^(flowchart|graph)\b/i.test(line)) {
      continue;
    }
    // Subgraph entry/exit.
    if (/^subgraph\b/i.test(line)) {
      const sg = parseSubgraphHeader(line);
      if (sg !== null) {
        subgraphs.push(sg);
        subgraphStack.push(sg);
      } else {
        logger.warn({ line }, "subgraph header parse failed; treating as no-op");
      }
      continue;
    }
    if (/^end\b/i.test(line)) {
      subgraphStack.pop();
      continue;
    }
    // Mermaid styling directives — ignored (no node/edge semantics).
    if (
      line.startsWith("classDef") ||
      line.startsWith("class ") ||
      line.startsWith("style ") ||
      line.startsWith("linkStyle") ||
      line.startsWith("click ")
    ) {
      continue;
    }

    // Edge lines first — every edge line implicitly defines the nodes it touches.
    const containsEdge = EDGE_LINE_DETECT_RE.test(line);
    if (containsEdge) {
      const parsedEdges = parseEdgeLine(line, {
        idPrefix,
        edgeIdPrefix,
        edgeOrdinalSeed: edgeOrdinal,
        unmappedLabels,
      });
      for (const { edge, declaredNodes } of parsedEdges) {
        for (const node of declaredNodes) {
          registerNode(nodes, node, currentSubgraphId(subgraphStack));
        }
        edges.push(edge);
        edgeOrdinal++;
      }
      continue;
    }

    // Pure node def (no edge op on the line).
    const node = parseStandaloneNode(line);
    if (node !== null) {
      registerNode(nodes, node, currentSubgraphId(subgraphStack));
      continue;
    }

    // Unknown construct — surfaced via unmappedLabels (so new mermaid syntax in the SoT shows in the UI unmapped modal, not a log) + continue, no throw.
    unmappedLabels.push(`line-not-recognized: ${line}`);
    logger.warn({ line, lineIdx }, "mermaid line not recognized; skipped");
  }

  // Backfill subgraph membership from the node map.
  for (const sg of subgraphs) {
    sg.members = [];
  }
  for (const node of nodes.values()) {
    if (node.subgraphId === null) {
      continue;
    }
    const sg = subgraphs.find((candidate) => candidate.id === node.subgraphId);
    if (sg !== undefined) {
      sg.members.push(node.id);
    }
  }

  // Subgraph-container endpoint label backfill — cross-subgraph edges (e.g. `daemon --> orch`)
  // reference the subgraph id directly as an endpoint, so they are registered as bare-fallback nodes (label === id).
  // The human label lives only in the subgraph header (sg.label), so it is pulled into the node label here, so the downstream
  // connection row shows "Scheduled background jobs (daemons)" instead of a bare "daemon".
  const subgraphLabelById = new Map(subgraphs.map((sg) => [sg.id, sg.label]));
  for (const node of nodes.values()) {
    if (node.label !== node.id) {
      continue;
    }
    const humanLabel = subgraphLabelById.get(node.id);
    if (humanLabel !== undefined && humanLabel !== node.id) {
      node.label = humanLabel;
    }
  }

  // Containment-edge guard — removes edges between a real node and the subgraph container that wraps it
  // (e.g. `autoagent_d --> daemon`, autoagent_d ∈ subgraph daemon). Duplicates the subgraph box.
  // The relationship itself is already expressed by subgraph membership (which holds the human label sg.label) → no information lost by removing it.
  // Handles both directions (whether the container is source or target).
  const subgraphIds = new Set(subgraphs.map((sg) => sg.id));
  const keptEdges = edges.filter(
    (edge) => !isContainmentEdge(edge, idPrefix, subgraphIds, nodes),
  );

  return {
    nodes: Array.from(nodes.values()),
    subgraphs,
    edges: keptEdges,
    unmappedLabels,
  };
}

// prefixed edge endpoint (`${idPrefix}.${mermaidId}`) → raw mermaid id. Node ids contain no dot, so
// stripping only the known prefix is safe.
function stripIdPrefix(prefixedId: string, idPrefix: string): string {
  const head = `${idPrefix}.`;
  return prefixedId.startsWith(head) ? prefixedId.slice(head.length) : prefixedId;
}

// containment edge = real node ↔ the subgraph container that directly wraps it. Edges between subgraphs (daemon-->orch)
// or from a top-level node → another subgraph (from_improvement-->agents) are intended flows and kept.
function isContainmentEdge(
  edge: FlowEdge,
  idPrefix: string,
  subgraphIds: Set<string>,
  nodes: Map<string, ExtractedNode>,
): boolean {
  const from = stripIdPrefix(edge.from, idPrefix);
  const to = stripIdPrefix(edge.to, idPrefix);
  if (subgraphIds.has(to) && nodes.get(from)?.subgraphId === to) {
    return true;
  }
  if (subgraphIds.has(from) && nodes.get(to)?.subgraphId === from) {
    return true;
  }
  return false;
}

// node parsing

// Single SoT for the Mermaid node id character class — internal hyphens allowed (`glass-atrium-design-designer`), but no trailing/consecutive hyphens:
// in spaceless forms like `A-->B`, hyphens only match between alnums so the bare id doesn't eat the edge op's `--`.
const NODE_ID_PATTERN = "[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*";

const NODE_DEF_RE_LIST: ReadonlyArray<{ re: RegExp; shape: ExtractedNode["shape"] }> = [
  // Order-dependent — more specific shapes first (e.g. so `[("...")]` doesn't mismatch as a plain `[...]`).
  { re: new RegExp(`^(${NODE_ID_PATTERN})\\(\\("([^"]*)"\\)\\)`), shape: "round" },     // ID(("label"))
  { re: new RegExp(`^(${NODE_ID_PATTERN})\\(\\(([^)]*)\\)\\)`), shape: "round" },       // ID((label))
  { re: new RegExp(`^(${NODE_ID_PATTERN})\\[\\("([^"]*)"\\)\\]`), shape: "cylinder" },  // ID[("label")]
  { re: new RegExp(`^(${NODE_ID_PATTERN})\\[\\(([^)]*)\\)\\]`), shape: "cylinder" },    // ID[(label)]
  { re: new RegExp(`^(${NODE_ID_PATTERN})\\{"([^"]*)"\\}`), shape: "diamond" },         // ID{"label"}
  { re: new RegExp(`^(${NODE_ID_PATTERN})\\{([^}]*)\\}`), shape: "diamond" },           // ID{label}
  { re: new RegExp(`^(${NODE_ID_PATTERN})\\["([^"]*)"\\]`), shape: "rect" },            // ID["label"]
  { re: new RegExp(`^(${NODE_ID_PATTERN})\\[([^\\]]*)\\]`), shape: "rect" },            // ID[label]
  { re: new RegExp(`^(${NODE_ID_PATTERN})\\("([^"]*)"\\)`), shape: "rect" },            // ID("label") — pill
  { re: new RegExp(`^(${NODE_ID_PATTERN})\\(([^)]*)\\)`), shape: "rect" },              // ID(label)
];

const BARE_NODE_ID_RE = new RegExp(`^(${NODE_ID_PATTERN})`);

interface ParsedNodeRef {
  id: string;
  label: string;
  shape: ExtractedNode["shape"];
}

/**
 * Tries to parse an entire trimmed line as a single node definition.
 * Returns null if the line doesn't match any node pattern.
 */
function parseStandaloneNode(line: string): ParsedNodeRef | null {
  const match = matchNodeRef(line);
  if (match === null) {
    return null;
  }
  // Reject if there's trailing content beyond the node — likely an edge.
  if (match.consumed !== line.length) {
    return null;
  }
  return match.node;
}

interface NodeRefMatch {
  node: ParsedNodeRef;
  consumed: number;                 // chars from start of `text` consumed
}

/**
 * Peel a node ref at the START of `text` — { node, consumed chars }, or null when there is no node prefix.
 * Bare-id fallback (`ABCD` without brackets) → label === id, shape "default".
 */
function matchNodeRef(text: string): NodeRefMatch | null {
  for (const { re, shape } of NODE_DEF_RE_LIST) {
    const m = re.exec(text);
    if (m !== null && m.index === 0) {
      const id = m[1] ?? "";
      const rawLabel = (m[2] ?? "").trim();
      if (id === "") {
        continue;
      }
      const label = sanitizeLabel(rawLabel === "" ? id : rawLabel);
      return {
        node: { id, label, shape },
        consumed: m[0].length,
      };
    }
  }
  // Bare-id fallback. Mermaid permits `A --> B` with no label decl.
  const bare = BARE_NODE_ID_RE.exec(text);
  if (bare !== null && bare.index === 0) {
    const id = bare[1] ?? "";
    if (id === "") {
      return null;
    }
    return {
      node: { id, label: id, shape: "default" },
      consumed: bare[0].length,
    };
  }
  return null;
}

function sanitizeLabel(rawLabel: string): string {
  // Fold the <br> soft-wraps in Mermaid labels into a single space (downstream UI/LLM use single-line labels) ·
  // fragment trim prevents `"foo  bar"` artifacts.
  //
  // Why a space and not a separator: `<br/>` is a soft-wrap placed between words to narrow the drawn width,
  // not a mark that splits meaning. It used to be joined with " · ", but once line breaks entered drawn, that
  // showed up verbatim in the detail panel's name and Layer fields (`Self-improvement · daemon`), splitting one word in two.
  // Three strings naming the same node diverged then — the drawn label · the aria-label taken from SVG textContent ·
  // the panel's name. Folding to a space makes the three equal again, and also matches the form that seven source pieces pin
  // as canonical (`Orchestrator (main session)` etc., architecture.flow-extractor.test).
  // A literal " · " that is genuinely part of a label (e.g. `design-designer · HTML Co-Emission`) is left
  // untouched — that one is a separator the author wrote, not one produced here.
  return rawLabel
    .split(/<br\s*\/?>/i)
    .map((fragment) => fragment.trim())
    .filter((fragment) => fragment !== "")
    .join(" ");
}

// edge parsing

// Compact edge operator — anchored at the cursor position. Longest-first so `-->` doesn't shadow `-.->`.
const COMPACT_EDGE_OP_RE = /^(==>|-\.->|-->|~~~|--o|--x)/;

// Split-label edge — the `A -- "label" --> B` family (solid/dotted/thick). Normalized to the canonical compact op so
// downstream style/edge_type derivation is shared with the compact path. Quoted variant first — so hyphens inside a label ("2-tier")
// don't corrupt the unquoted lazy stop.
const SPLIT_EDGE_RE_LIST: ReadonlyArray<{ re: RegExp; op: string }> = [
  { re: /^--\s*"([^"]*)"\s*-->/, op: "-->" },
  { re: /^-\.\s*"([^"]*)"\s*\.->/, op: "-.->" },
  { re: /^==\s*"([^"]*)"\s*==>/, op: "==>" },
  { re: /^--\s+([^|]+?)\s+-->/, op: "-->" },
  { re: /^-\.\s+([^|]+?)\s+\.->/, op: "-.->" },
  { re: /^==\s+([^|]+?)\s+==>/, op: "==>" },
];

// containsEdge gate — compact op + split-label closing token. `\.->` is the closing of the dotted split
// (a separate token from the compact `-.->`); the closing of solid/thick splits is covered by the `-->`/`==>` alternation.
const EDGE_LINE_DETECT_RE = /(==>|-\.->|-->|~~~|--o|--x|\.->)/;

// Captures the optional |"label"| (or |label|) between op and target.
// Used after a successful op match.
const EDGE_LABEL_RE = /^\s*\|\s*"?([^"|]+?)"?\s*\|\s*/;

interface EdgeParseContext {
  idPrefix: string;
  edgeIdPrefix: string;
  edgeOrdinalSeed: number;
  unmappedLabels: string[];
}

interface ParsedEdge {
  edge: FlowEdge;
  declaredNodes: ParsedNodeRef[];
}

/**
 * Parses an edge line into 1+ FlowEdges. Handles chained edges
 * (`A --> B --> C` -> 2 edges) by walking the line left-to-right.
 */
function parseEdgeLine(line: string, ctx: EdgeParseContext): ParsedEdge[] {
  const out: ParsedEdge[] = [];
  let cursor = 0;
  const declared: ParsedNodeRef[] = [];

  // Peel off the first node.
  const firstMatch = matchNodeRef(line.slice(cursor));
  if (firstMatch === null) {
    ctx.unmappedLabels.push(`edge-line-no-source: ${line}`);
    return out;
  }
  let prevNode = firstMatch.node;
  declared.push(prevNode);
  cursor += firstMatch.consumed;

  let localOrdinal = ctx.edgeOrdinalSeed;

  while (cursor < line.length) {
    // Skip whitespace.
    while (cursor < line.length && line[cursor] === " ") {
      cursor++;
    }
    if (cursor >= line.length) {
      break;
    }
    // Match operator — compact first, split-label form on failure.
    const opMatch = matchEdgeOpAt(line.slice(cursor));
    if (opMatch === null) {
      // Trailing junk after a node — log + bail.
      ctx.unmappedLabels.push(`edge-line-trailing: ${line.slice(cursor)}`);
      break;
    }
    const op = opMatch.op;
    cursor += opMatch.consumed;

    // Skip styling-only operators (no semantic edge).
    if (op === "~~~" || op === "--o" || op === "--x") {
      ctx.unmappedLabels.push(`edge-op-skipped: ${op}`);
      // Advance past the next node ref so we don't loop forever.
      while (cursor < line.length && line[cursor] === " ") {
        cursor++;
      }
      const skipMatch = matchNodeRef(line.slice(cursor));
      if (skipMatch !== null) {
        cursor += skipMatch.consumed;
        prevNode = skipMatch.node;
      } else {
        break;
      }
      continue;
    }

    // Label — the split form has it embedded in the op match; the compact form tries a trailing |label|.
    // Edge labels are sanitized too, like node (matchNodeRef) and subgraph (parseSubgraph) labels — this was the only place
    // missing it, so `"assigns <br/>work"` went out with raw markup in the API response and unmapped_labels.
    // FlowList draws `f.label` as text, so the path reaches the screen, and it must be folded before deriveEdgeType
    // so keyword matching and the unmapped record see the same string.
    let label: string | null = opMatch.label === null ? null : sanitizeLabel(opMatch.label);
    if (label === null) {
      const labelMatch = EDGE_LABEL_RE.exec(line.slice(cursor));
      if (labelMatch !== null) {
        label = sanitizeLabel((labelMatch[1] ?? "").trim());
        cursor += labelMatch[0].length;
      }
    }

    // Skip whitespace before target.
    while (cursor < line.length && line[cursor] === " ") {
      cursor++;
    }
    const targetMatch = matchNodeRef(line.slice(cursor));
    if (targetMatch === null) {
      ctx.unmappedLabels.push(`edge-line-no-target: ${line}`);
      break;
    }
    const targetNode = targetMatch.node;
    declared.push(targetNode);
    cursor += targetMatch.consumed;

    // Style + edge_type derivation.
    const style: EdgeStyle = op === "-.->" ? "dashed" : "solid";
    const edgeType = deriveEdgeType(op, label, ctx.unmappedLabels);

    const edge: FlowEdge = {
      id: `${ctx.edgeIdPrefix}.e${localOrdinal}`,
      from: `${ctx.idPrefix}.${prevNode.id}`,
      to: `${ctx.idPrefix}.${targetNode.id}`,
      edge_type: edgeType,
    };
    if (label !== null && label !== "") {
      edge.label = label;
    }
    if (style !== "solid") {
      edge.style = style;
    }
    if (style === "dashed" && label !== null && label !== "") {
      // dashed + label = the source doc's condition idiom → surfaced as a condition for the downstream UI tooltip.
      edge.condition = label;
    }

    out.push({ edge, declaredNodes: declared.slice() });
    declared.length = 0;
    declared.push(targetNode);
    prevNode = targetNode;
    localOrdinal++;
  }

  return out;
}

interface EdgeOpMatch {
  op: string;                       // canonical compact op ("-->", "-.->", "==>", skip ops)
  label: string | null;             // label embedded in the split-label form — null for compact (|label| parsed separately)
  consumed: number;
}

/** Match an edge operator at the START of `text` — compact first, split-label form as fallback. */
function matchEdgeOpAt(text: string): EdgeOpMatch | null {
  const compact = COMPACT_EDGE_OP_RE.exec(text);
  if (compact !== null) {
    return { op: compact[1] ?? "", label: null, consumed: compact[0].length };
  }
  for (const { re, op } of SPLIT_EDGE_RE_LIST) {
    const m = re.exec(text);
    if (m !== null) {
      return { op, label: (m[1] ?? "").trim(), consumed: m[0].length };
    }
  }
  return null;
}

// edge_type heuristic mapping
// Mermaid has no semantic edge_type → derived from (1) operator style + (2) label keywords.
// operator defaults: `==>` thick → data_flow · `-->` solid / `-.->` dashed → control_flow (dashed label means condition) · `~~~`/`--o`/`--x` → skip.
// LABEL_RULES is the SoT for label keyword overrides.

interface LabelRule {
  // Korean + English keywords. Substring match (case-insensitive).
  keywords: string[];
  edgeType: EdgeType;
}

const LABEL_RULES: ReadonlyArray<LabelRule> = [
  // Order matters — earlier rules win on ambiguous labels. "writes" beats "data"
  // because "writes" implies a directional store action while "data" is generic.
  {
    // "instruction update" — narrow phrase keyword: a bare "update" would reclassify operator-default labels like "doc_status UPDATE".
    keywords: ["writes", "write_to", "writes_to", "instruction update", "적재", "저장", "기록", "갱신", "반영"],
    edgeType: "writes_to",
  },
  {
    keywords: ["reads", "reads_from", "read", "읽기", "조회"],
    edgeType: "reads_from",
  },
  {
    keywords: ["fires", "fire", "이벤트", "발사", "발송"],
    edgeType: "fires_event",
  },
  {
    // "failure" (not bare "fail") — state labels like "fail-CLOSED"/"blocked/fail" keep the operator default.
    keywords: ["escalates", "escalate", "failure", "에스컬레이션", "실패"],
    edgeType: "escalates_to",
  },
  {
    keywords: ["monitors", "monitor", "감시", "추적", "상태"],
    edgeType: "monitors",
  },
  {
    keywords: ["triggers", "trigger", "트리거", "기동", "수신", "정지", "되돌림"],
    edgeType: "triggers",
  },
  {
    // "plan document" — narrow phrase keyword: a bare "plan" would reclassify operator-default labels like "complex plan".
    keywords: ["data", "code", "results", "content", "plan document", "데이터", "결과", "콘텐츠", "보고", "조사 결과", "코드", "계획서"],
    edgeType: "data_flow",
  },
];

function deriveEdgeType(op: string, label: string | null, unmapped: string[]): EdgeType {
  // Operator-driven defaults.
  let baseType: EdgeType = "control_flow";
  if (op === "==>") {
    baseType = "data_flow";
  }
  if (label === null || label === "") {
    return baseType;
  }
  const lc = label.toLowerCase();
  for (const rule of LABEL_RULES) {
    for (const kw of rule.keywords) {
      if (lc.includes(kw.toLowerCase())) {
        return rule.edgeType;
      }
    }
  }
  // No rule matched — keep operator default but log so the heuristic table can
  // grow over time. This is a tuning signal, not a parse failure.
  unmapped.push(label);
  return baseType;
}

// subgraph parsing

const SUBGRAPH_HEADER_RE = new RegExp(
  `^subgraph\\s+(${NODE_ID_PATTERN})(?:\\s*\\["?([^"\\]]*)"?\\])?\\s*$`,
  "i",
);

function parseSubgraphHeader(line: string): ExtractedSubgraph | null {
  const m = SUBGRAPH_HEADER_RE.exec(line);
  if (m === null) {
    return null;
  }
  const id = m[1] ?? "";
  const rawLabel = (m[2] ?? "").trim();
  if (id === "") {
    return null;
  }
  return { id, label: rawLabel === "" ? id : sanitizeLabel(rawLabel), members: [] };
}

function currentSubgraphId(stack: ExtractedSubgraph[]): string | null {
  if (stack.length === 0) {
    return null;
  }
  return stack[stack.length - 1]?.id ?? null;
}

// node registry merge

function registerNode(
  registry: Map<string, ExtractedNode>,
  parsed: ParsedNodeRef,
  subgraphId: string | null,
): void {
  const existing = registry.get(parsed.id);
  if (existing === undefined) {
    registry.set(parsed.id, {
      id: parsed.id,
      label: parsed.label,
      shape: parsed.shape,
      subgraphId,
    });
    return;
  }
  // Merge — prefer the richer label (one with brackets) and the first
  // observed subgraph ownership.
  if (existing.label === existing.id && parsed.label !== parsed.id) {
    existing.label = parsed.label;
  }
  if (existing.shape === "default" && parsed.shape !== "default") {
    existing.shape = parsed.shape;
  }
  if (existing.subgraphId === null && subgraphId !== null) {
    existing.subgraphId = subgraphId;
  }
}

// node-type inference
// Used by parser.ts for the ExtractedNode → FlowNodeType mapping. Heuristic table colocated next to the edge table.

interface NodeTypeRule {
  keywords: string[];
  type: FlowNodeType;
}

// Order matters — earlier rules win on substring overlap. Agent rules MUST
// precede hook rules so "glass-atrium-sec-guard" (compound word containing "guard")
// resolves to agent, not hook. Daemon precedes both for the same reason.
const NODE_TYPE_RULES: ReadonlyArray<NodeTypeRule> = [
  { keywords: ["daemon", "데몬"], type: "daemon" },
  {
    keywords: [
      "agent",
      "에이전트",
      "glass-atrium-intel-researcher",
      "glass-atrium-intel-planner",
      "glass-atrium-intel-reporter",
      "glass-atrium-qa-code-reviewer",
      "glass-atrium-qa-debugger",
      "glass-atrium-design-designer",
      "glass-atrium-sec-guard",
      "오케스트레이터",
    ],
    type: "agent",
  },
  { keywords: ["hook", "훅", "scanner", "guard", "validator"], type: "hook" },
  { keywords: [".sh", "script", "스크립트", "cycle.sh", "apply.sh"], type: "script" },
  // Store keywords — "git pr" matches "Git PR" while "vault" catches Obsidian.
  // "repository" (not bare "repo") — "repo" is a substring of "glass-atrium-intel-reporter".
  { keywords: ["store", "vault", "obsidian", "DB", "저장소", "repository", "git pr", "queue"], type: "store" },
  // The headless browser is a separate process launched by playwright — without a rule the shape fallback makes it `agent`,
  // and the payload's FlowNode.type would carry a false classification (ADR-17).
  { keywords: ["chromium", "headless", "browser"], type: "external" },
  { keywords: ["external", "외부", "프로젝트"], type: "external" },
  // "blocked" (not bare "block") — so labels like "COMPLETION block output" aren't reclassified as gateway.
  { keywords: ["gate", "게이트", "차단", "blocked"], type: "gateway" },
];

/**
 * Infers a FlowNodeType from a node's label + raw mermaid id, using the
 * keyword table above. Falls back to a shape-based default:
 *   round    -> agent       (Mermaid convention for entry circles)
 *   cylinder -> store       (DB/queue convention)
 *   diamond  -> gateway     (decision diamond)
 *   rect / default -> agent (most v2 nodes are agent-shaped boxes)
 */
export function inferFlowNodeType(node: ExtractedNode): FlowNodeType {
  const haystack = `${node.id} ${node.label}`.toLowerCase();
  for (const rule of NODE_TYPE_RULES) {
    for (const kw of rule.keywords) {
      if (haystack.includes(kw.toLowerCase())) {
        return rule.type;
      }
    }
  }
  switch (node.shape) {
    case "round":
      return "agent";
    case "cylinder":
      return "store";
    case "diamond":
      return "gateway";
    default:
      return "agent";
  }
}
