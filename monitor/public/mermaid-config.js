// Mermaid runtime config — the single source read by both the viewer and the HTML export.
// index.html passes this global straight to initialize, and the export injects this file's text
// into the render page. Writing the values separately on each surface invites drift where only one side gets fixed.

window.MERMAID_CONFIG = {
  startOnLoad: false,

  // At the default 5 (fatal), log.warn is a no-op, so unregistered-layout fallback warnings never reach the console → raise to 3 (warn) to surface them.
  logLevel: 3,

  // The source is a document body an LLM uploaded via the POST API — text inside <pre class="mermaid"> skips sanitize.ts and reaches the renderer (the export scrapes it straight from the stored body and only reverts entities).
  // 'antiscript' runs DOMPurify on that path and turns off click callbacks while keeping htmlLabels (<br/> labels) — only 'loose' skips that removal pre-pass entirely.
  securityLevel: 'antiscript',

  // Global default layout. Per-document opt-out is the one-line `%%{init: {"layout":"dagre"}}%%` directive.
  layout: 'elk',

  // All 7 keys are explicit — a directive passes only the first 4; the last 3 arrive only from this config.
  // Only mergeEdges differs from the default (fewer crossings); the rest pin current values so an upstream default change cannot silently alter layout.
  elk: {
    mergeEdges: true,
    nodePlacementStrategy: 'BRANDES_KOEPF',
    forceNodeModelOrder: false,
    considerModelOrder: 'NODES_AND_EDGES',
    nodePlacementAlignment: 'NONE',
    cycleBreakingStrategy: 'GREEDY',
    keepEntryNodeOnTop: false,
  },

  theme: 'dark',
  // Colours are written as hex only — a single space in `rgb(` notation is caught as an opener by the content-budget counter.
  themeVariables: {
    darkMode: true,

    // derived from tokens.css `:root`
    // background/edgeLabelBackground=--surface · clusterBkg=--sunken · nodeTextColor=--ink
    // lineColor = --ink at 40% composited over --surface.
    background: '#0c0a09',
    edgeLabelBackground: '#0c0a09',
    clusterBkg: '#181411',
    nodeTextColor: '#fafaf9',
    lineColor: '#6b6a69',
    // Three tones canvas < zone < node with their own borders — steps chained while keeping the same warmth (r>g>b).
    // The lower bound of the step is owned by the contrast check in architecture.merged-surface.e2e.
    clusterBorder: '#3d3733',
    mainBkg: '#332e2a',
    nodeBorder: '#5c534e',

    // ── mermaid 11 dark readability pins ────────────────────────────────────────
    // Stops per-type text defaults left at "calculated"/"black" from vanishing on the dark canvas.
    // primaryTextColor covers flowchart nodes only, so each per-type variable must be set explicitly.
    primaryColor: '#1e3a8a',
    primaryTextColor: '#e5e7eb',
    fontSize: '14px',
    // The measuring font and the drawing font must match so labels do not overflow their boxes — same value as the font the canvas CSS sets.
    fontFamily: 'Pretendard, system-ui, -apple-system, sans-serif',

    // The dark defaults of the labelTextColor→actorTextColor / textColor→primaryTextColor chains are "black"/"calculated".
    textColor: '#e5e7eb',
    labelTextColor: '#e5e7eb',
    titleColor: '#f1f5f9',
    noteTextColor: '#0a0a0a',     // noteBkg is a light yellow → note text stays dark (keeps contrast)
    noteBkgColor: '#fde68a',

    // Section fills — standardise dark fills so light text sits on them (avoids the automatic cScale light fills).
    secondaryColor: '#334155',
    tertiaryColor: '#475569',
    secondaryTextColor: '#e5e7eb',
    tertiaryTextColor: '#e5e7eb',

    // pie — title/section/legend text has no raw default (→ often black) → all light, stroke uses the line tone.
    pieTitleTextColor: '#f1f5f9',
    pieSectionTextColor: '#e5e7eb',
    pieLegendTextColor: '#e5e7eb',
    pieStrokeColor: '#0a0a0a',
    pieOuterStrokeColor: '#94a3b8',

    // journey — actor/task/label text + label box background (corrects the dark default actorTextColor="black").
    actorTextColor: '#e5e7eb',
    taskTextColor: '#e5e7eb',
    labelBoxBkgColor: '#1e293b',
    // Section title text (.section-type-N) uses fillType0..7, whose default is primaryColor, so it is invisible on the dark canvas.
    fillType0: '#e5e7eb', fillType1: '#e5e7eb', fillType2: '#e5e7eb', fillType3: '#e5e7eb',
    fillType4: '#e5e7eb', fillType5: '#e5e7eb', fillType6: '#e5e7eb', fillType7: '#e5e7eb',

    // stateDiagram-v2 — state labels + composite-state title background.
    labelColor: '#e5e7eb',
    stateLabelColor: '#e5e7eb',
    compositeTitleBackground: '#1e293b',

    // mindmap — label colours use cScaleLabel0..11 (= the labelTextColor invert chain), so
    // colourless/centre nodes vanish dark-on-dark. Setting all 12 explicitly breaks the invert fallback.
    cScaleLabel0: '#e5e7eb', cScaleLabel1: '#e5e7eb', cScaleLabel2: '#e5e7eb',
    cScaleLabel3: '#e5e7eb', cScaleLabel4: '#e5e7eb', cScaleLabel5: '#e5e7eb',
    cScaleLabel6: '#e5e7eb', cScaleLabel7: '#e5e7eb', cScaleLabel8: '#e5e7eb',
    cScaleLabel9: '#e5e7eb', cScaleLabel10: '#e5e7eb', cScaleLabel11: '#e5e7eb',
  },

  // With useMaxWidth true, mermaid stamps an inline max-width on the output <svg> that beats the container rule → all turned off so the container decides the width.
  // It belongs to BaseDiagramConfig, so there is no inheritance — it must be turned off per adopted type (diagram-types.json).
  // No curve here: under ELK the renderer pins it to rounded.
  flowchart: {
    htmlLabels: true,
    padding: 12,
    // Two consumers — the System map screen (architecture.jsx) and the document viewer/export (clauded-docs.jsx · html-export.ts).
    // The System map is the side that raised it from the default 8: the screen stretches zone rects upward to make a title band
    // (ZONE_TITLE_BAND), so 8 spills outside the viewBox. Document-body diagrams inherit the same padding as-is,
    // so this is not a place to fix by looking at one side only.
    diagramPadding: 16,
    nodeSpacing: 50,
    rankSpacing: 60,
    useMaxWidth: false,
  },
  sequence: { useMaxWidth: false },
  state: { useMaxWidth: false },
  er: { useMaxWidth: false },
  class: { useMaxWidth: false },
  gitGraph: { useMaxWidth: false },
  c4: { useMaxWidth: false },
};
