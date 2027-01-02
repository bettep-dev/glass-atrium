// Shared UI atoms — screens/*.jsx import them by name from this module
const { useEffect, useLayoutEffect, useRef, useState } = React;

// Focusable-element selector SoT — shared by focus-trap entry/cycling (DetailSurface) · :disabled → also excludes controls under a disabled fieldset.
const FOCUSABLE_SELECTOR = 'a[href], button:not(:disabled), textarea:not(:disabled), input:not(:disabled), select:not(:disabled), summary, iframe, [contenteditable="true"], [tabindex]:not([tabindex="-1"])';

// Short aliases (the names call sites use) → Lucide UMD PascalCase keys; every other catalogue name works as it is.
//   warn→TriangleAlert · crit→CircleAlert reflect Lucide's
//   alert-triangle→triangle-alert / alert-circle→circle-alert renames.
//   arrow-right resolves as a kebab call site (getLucideKey separator capitalisation) → no separate alias needed.
const LUCIDE_ALIAS = {
  dashboard: 'LayoutDashboard', coin: 'CircleDollarSign', bot: 'Bot', target: 'Target', brain: 'Brain',
  spark: 'Sparkles', terminal: 'Terminal', bell: 'Bell', pulse: 'Activity', chevR: 'ChevronRight',
  chevD: 'ChevronDown', arrowU: 'ArrowUp', arrowD: 'ArrowDown', minus: 'Minus',
  check: 'Check', x: 'X', play: 'Play', refresh: 'RefreshCw', download: 'Download', filter: 'Filter',
  search: 'Search', moon: 'Moon', sun: 'Sun', cog: 'Settings', info: 'Info', warn: 'TriangleAlert',
  crit: 'CircleAlert', user: 'User', db: 'Database', chip: 'Cpu', flame: 'Flame',
  ban: 'Ban', pause: 'Pause', plus: 'Plus', circle: 'Circle',
};

// Normalises any notation (alias/kebab/snake/camel/Pascal) to a Lucide PascalCase key.
//   Alias first → otherwise capitalises the lowercase letter at the start/after a separator (-,_) (arrow-up·arrow_up·arrowUp → ArrowUp).
function getLucideKey(name) {
  if (LUCIDE_ALIAS[name]) return LUCIDE_ALIAS[name];
  return String(name).replace(/(^|[-_])([a-z])/g, (_, __, c) => c.toUpperCase());
}

// Lucide IconNode child attrs → React attrs (kebab → camel). The currently pinned version's child data has no kebab attrs
//   (kebab exists only in the parent default attrs, replaced here by our own svg attrs), but this keeps future versions safe.
function getReactAttrs(attrs) {
  const out = {};
  for (const k in attrs) out[k.includes('-') ? k.replace(/-([a-z])/g, (_, c) => c.toUpperCase()) : k] = attrs[k];
  return out;
}

// Cache of resolved Lucide key → pre-converted child React-element array. name is effectively a compile-time constant, so
//   the normalise + catalogue lookup + child attr conversion repeated on every render shrinks to once (removes the accumulated cost of polling re-renders).
//   Stores successful resolutions only — the not-loaded case (Lucide CDN async) is never cached so a later load fills it normally (no regression).
//   Caches child elements only (parent svg props = size/stroke/className/aria are assembled fresh each time) → behaviour unchanged.
const ICON_CHILDREN_CACHE = new Map();

function getIconChildren(key, node) {
  let children = ICON_CHILDREN_CACHE.get(key);
  if (!children) {
    children = node[2].map(([tag, attrs], i) => React.createElement(tag, { ...getReactAttrs(attrs), key: i }));
    ICON_CHILDREN_CACHE.set(key, children);
  }
  return children;
}

// a Tailwind display utility the caller set on purpose (hidden, block, sm:inline …) → Icon leaves display to it
const ICON_DISPLAY_CLASS = /(^|[\s:])(hidden|block|inline|inline-block|flex|inline-flex|grid|contents)(\s|$)/;

// ariaHidden defaults to true — icons are decorative and the adjacent text label carries the meaning (keeps the colour+symbol+text triple encoding).
// Keeps stroke='currentColor' → inherits the colour set by its own (className=text-{tone}) or an ancestor tone colour class (no colour-encoding regression).
// Implementation: looks up the IconNode by name from the single Lucide UMD global (window.lucide) and renders only the children —
//   unresolved/not loaded → a null-safe empty svg (no hand-copied path fallback). Keeps the public API (name/size/className/stroke/ariaHidden), vertical alignment and currentColor.
function Icon({ name, size=16, className='', stroke=1.6, ariaHidden=true }) {
  // Global additive default that vertically centres an svg next to inline (non-flex) text.
  //   · Yields when className has an explicit alignment (align-*/vertical-align) — inline style beats class, so applied only conditionally (no regression for SymI's align-middle).
  //   · vertical-align is ignored inside inline-flex containers (.pill etc.), so harmless for board badges.
  // inline-block unless className sets a display: Tailwind preflight blocks every svg, which drops an inline icon onto its own line
  const alignStyle = /align-|vertical-align/.test(className) ? undefined : { verticalAlign: '-0.125em' };
  const displayStyle = ICON_DISPLAY_CLASS.test(className) ? undefined : { display: 'inline-block' };
  const style = alignStyle || displayStyle ? { ...displayStyle, ...alignStyle } : undefined;
  const props = { width:size, height:size, viewBox:'0 0 24 24', fill:'none', stroke:'currentColor', strokeWidth:stroke, strokeLinecap:'round', strokeLinejoin:'round', className, style, 'aria-hidden': ariaHidden || undefined };
  // falsy name (e.g. HOOK_ERROR_KIND_MODEL's icon:null) → empty svg, no throw.
  if (!name) return <svg {...props} />;
  // First: look up in the Lucide UMD global (whole catalogue). icons[key] first, top-level key fallback. IconNode = [tag, attrs, children].
  const lucide = typeof window !== 'undefined' ? window.lucide : undefined;
  const key = getLucideKey(name);
  const node = lucide && ((lucide.icons && lucide.icons[key]) || lucide[key]);
  if (Array.isArray(node) && Array.isArray(node[2])) {
    return <svg {...props}>{getIconChildren(key, node)}</svg>;
  }
  // Lucide unresolved/not loaded → null-safe empty svg (no throw). The Lucide UMD is the only path source.
  return <svg {...props} />;
}

// Single badge SoT (canonical) — every screen renders badges only through Badge (no screen-local badge JSX/CSS).
//   .pill CSS family = styling layer (neutral shell SoT). 3 roles separate the meaning:
//   status   = lifecycle/health state the user must react to → a leading tone symbol (Icon/glyph) carries the tone.
//   metadata = descriptive non-state attribute (agent-only, md, model-id) → neutral, no glyph.
//   count    = plain quantity (+1, 27 agents) → neutral, no glyph, smallest size.
// Hard rules (DESIGN.md §4.2/§7.3 neutral shell):
//   · shell neutral in every tone (--sunken/--dim/--line) — no tone fill on the .pill shell.
//   · tone only on the inner symbol (Icon/glyph) via text-{tone} → dual-encode = shape (glyph) + color + adjacent label (DESIGN.md §8).
//   · label text stays --dim — a glyph=false status keeps a neutral label too.
//   · metadata/count stay neutral even when given a tone (color ≠ metadata/count).
// Variants: absent=true → .pill--absent (dashed/faint) · interactive=true → <button> + .pill--interactive (WCAG 2.2 §2.5.8 target)
// fill (DESIGN.md §7.3): quiet = the neutral shell above · solid = waits for the owner · tag = a fact worth a glance · warn = did not arrive.
//   A filled shell carries ink (or surface on solid) text, never a tone label; warn leads with ⚠ in that ink. A filled count takes the round count shape.
function Badge({ children, role='metadata', tone='neutral', fill='quiet', absent=false, glyph=true, icon=false, interactive=false, title, onClick, className='' }) {
  if (fill !== 'quiet') return <FilledBadge role={role} fill={fill} title={title} className={className}>{children}</FilledBadge>;
  const isStatus = role === 'status';
  const hasTone = isStatus && tone !== 'neutral';
  const toneTextClass = hasTone ? `text-${tone}` : '';   // tone → inner symbol/text colour (not the shell)
  const sizeClass = role === 'metadata' ? 'pill--meta' : role === 'count' ? 'pill--count' : '';
  const showLead = isStatus && glyph;
  // The leading symbol carries the tone — icon=true → <Icon> (TONE_ICON), otherwise the TONE_GLYPH string. Both set their own colour via text-{tone}
  //   (the shell is --dim, so tone does not arrive by inheritance). aria-hidden decoration; the adjacent label carries the meaning.
  const leadIcon = showLead && icon ? <Icon name={TONE_ICON[tone]} size={12} className={toneTextClass} /> : null;
  const leadGlyph = showLead && !icon ? <span className={toneTextClass}>{TONE_GLYPH[tone]} </span> : null;
  // className passthrough — lets the caller add a .pill variant (.pill--ctl-h etc.) to this instance only.
  const cls = ['pill', sizeClass, absent ? 'pill--absent' : '', interactive ? 'pill--interactive' : '', className].filter(Boolean).join(' ');
  const a11y = title ? { title } : {};
  const content = <>{leadIcon}{leadGlyph}{children}</>;
  return interactive
    ? <button type="button" className={cls} onClick={onClick} {...a11y}>{content}</button>
    : <span className={cls} {...a11y}>{content}</span>;
}

const BADGE_COUNT_CAP = 99;

function FilledBadge({ children, role, fill, title, className }) {
  const isCount = role === 'count';
  const cls = ['pill', `pill--${fill}`, isCount ? 'pill--num' : '', className].filter(Boolean).join(' ');
  const lead = fill === 'warn' ? <span aria-hidden="true">{`${TONE_GLYPH.warn} `}</span> : null;
  return <span className={cls} title={title}>{lead}{isCount ? getBadgeCount(children) : children}</span>;
}

/** A count badge's text: a whole number above the cap reads `99+`; any other content passes through. */
function getBadgeCount(value) {
  return Number.isInteger(value) && value > BADGE_COUNT_CAP ? `${BADGE_COUNT_CAP}+` : value;
}

let stableIdSeq = 0;

// Element id for an aria reference: the same on every render, shared by no other caller — works without useId (render-harness React stub).
function useStableId(prefix) {
  const idRef = useRef(null);
  if (idRef.current === null) idRef.current = `${prefix}-${++stableIdSeq}`;

  return idRef.current;
}

// Shared empty-state atom (canonical) — the single SoT for every empty screen, list and table state (design.md §7.10 · §12.5).
//   One structure, top to bottom on the card column: icon · title (+ an ⓘ when there is a description) · at most one action.
//   icon = a bare decorative Lucide glyph (aria-hidden; default by kind) · message = the title (what is missing) ·
//   hint = the description (when it fills, or the next step; left out where it would repeat the title) — never a line on the face:
//     it sits behind the ⓘ beside the title (hover reads it, a press opens it in the detail drawer) · action = one slot (a quiet button).
//   The atom owns the type — title 14/500 ink (.placeholder-title), not overridden by utility classes.
//   kind 'no-results' → a fixed title, the caller's sentence naming the filters behind the ⓘ, and a quiet reset (only when onReset is given) · 'first-use' → caller's copy.
const NO_RESULTS_TITLE = 'No results';
const EMPTY_STATE_ICON = { BY_KIND: { 'first-use': 'inbox', 'no-results': 'search-x' }, SIZE: 20 };

function EmptyState({ kind = 'first-use', icon, message, hint, action, onReset, role, className='' }) {
  const isNoResults = kind === 'no-results';
  const title = isNoResults ? NO_RESULTS_TITLE : message;
  const slot = isNoResults && onReset ? <QuietButton onClick={onReset}>Reset filters</QuietButton> : action;
  const titleId = useStableId('empty-title');

  return (
    <div role={role} className={`placeholder ${className}`.trim()}>
      <span className="placeholder-icon" aria-hidden="true"><Icon name={icon || EMPTY_STATE_ICON.BY_KIND[kind] || EMPTY_STATE_ICON.BY_KIND['first-use']} size={EMPTY_STATE_ICON.SIZE} /></span>
      <div className="placeholder-title">
        <span id={titleId}><DayTokens>{title}</DayTokens></span>
        {hint && <CardInfo label={INFO_LABEL.DESCRIPTION} title={titleOf(hint)} describedBy={titleId}><DayTokens>{hint}</DayTokens></CardInfo>}
      </div>
      {slot && <div className="placeholder-action">{slot}</div>}
    </div>
  );
}

// Content-level type scale consumption layer — step values live in the single tokens.css SoT; only the .fs-* classes are here
// .hero-stat = 30px for the single dominant figure per panel (one step above display 24) — decisively above the 20px name so they do not pair.
//   tabular-nums = fixed digit width (aligns drawer hero figures). negative tracking = legibility of large figures under 56px.
// SPA single-screen mount — each screen's <style> renders unconditionally → a guard would make its classes vanish on re-entry
function TypeScaleStyle() {
  return <style>{`
    .fs-display { font-size: var(--fs-display); }
    .fs-stat  { font-size: var(--fs-stat); }
    .fs-title { font-size: var(--fs-title); line-height: 1.4; }
    .fs-body  { font-size: var(--fs-body); line-height: 1.45; }
    .fs-meta  { font-size: var(--fs-meta); line-height: 1.4; }
    .fs-micro { font-size: var(--fs-micro); line-height: 1.45; }
    .hero-stat {
      font-size: 30px;
      line-height: 1.1;
      letter-spacing: -0.02em;
    }
    .tnum { font-variant-numeric: tabular-nums; }
  `}</style>;
}

// label → named image · no label → decorative, hidden from assistive tech
function getTrendSvgA11y(label) {
  return label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': 'true' };
}

function Sparkline({ data, w=60, h=22, color='currentColor', fill=true, label }) {
  if (!data || data.length < 2) return null;
  const min = Math.min(...data), max = Math.max(...data);
  const range = max - min || 1;
  const pts = data.map((v,i) => [i/(data.length-1) * w, h - ((v-min)/range)*h*0.85 - 1]);
  const path = pts.map(([x,y],i) => `${i===0?'M':'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const area = `${path} L${w},${h} L0,${h} Z`;
  return <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} {...getTrendSvgA11y(label)}>
    {fill && <path d={area} fill={color} opacity="0.12"/>}
    <path d={path} fill="none" stroke={color} strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"/>
  </svg>;
}

function MiniBars({ data, w=60, h=22, color='currentColor', label }) {
  const max = Math.max(...data) || 1;
  const bw = w / data.length - 1;
  return <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} {...getTrendSvgA11y(label)}>
    {data.map((v,i) => {
      const bh = (v/max) * h * 0.9;
      return <rect key={i} x={i*(bw+1)} y={h-bh} width={bw} height={bh} fill={color} opacity="0.85" rx="0.5"/>;
    })}
  </svg>;
}

// Panel-width day chart: viewBox x runs 0..CHART_VIEW_W and stretches to the panel (preserveAspectRatio none).
const CHART_VIEW_W = 100;
const CHART_MAX_TICKS = 7;
const CHART_PLOT_FILL = 0.85;
// bar inset per side, in slot widths → a bar fills the rest of its slot
const CHART_BAR_INSET = 0.1;
const CHART_BAR_FILL = 1 - 2 * CHART_BAR_INSET;
/** Minimum px between tick labels; Recharts axes get it through getChartXAxisProps. */
const CHART_TICK_MIN_GAP_PX = 8;
// ponytail: fixed per-char estimate of a --fs-meta sans tnum day label (Pretendard digit 0.614em × 13px ≈ 7.98px) → measure with canvas if labels grow wide or --fs-meta grows
const CHART_TICK_CHAR_PX = 8;
const CHART_TICK_SHIFT = { start: '0', middle: '-50%', end: '-100%' };

// Evenly spaced day-tick indices, always the first and last day, at most maxTicks.
function getChartTicks(count, maxTicks = CHART_MAX_TICKS) {
  if (count <= 0) return [];
  const cap = Math.max(2, maxTicks);
  if (count <= cap) return Array.from({ length: count }, (_, i) => i);
  const step = (count - 1) / (cap - 1);
  return Array.from({ length: cap }, (_, i) => Math.round(i * step));
}

// Pointer x ratio (0..1 of the plot width) → nearest point (line) or the bar under it; null when empty.
function getChartIndexAtRatio(ratio, count, kind = 'line') {
  if (count <= 0) return null;
  const clamped = Math.min(1, Math.max(0, ratio));
  const index = kind === 'bars' ? Math.floor(clamped * count) : Math.round(clamped * (count - 1));
  return Math.min(count - 1, index);
}

/** Anchor of the order-th of total visible ticks (SVG textAnchor words): first starts at its point, last ends at it. */
function getChartTickAnchor(order, total) {
  if (total <= 1) return 'middle';
  if (order === 0) return 'start';
  return order === total - 1 ? 'end' : 'middle';
}

/**
 * Day-tick slots for an HTML tick row: evenly spaced, latest day always kept, cap lowered until no two labels collide.
 * @param widthPx - measured row width; 0 (not yet measured) keeps the count-based ticks
 * @returns `{ index, left, anchor }` per label — left in % of the plot width
 */
function getChartTickLayout(labels, kind, widthPx, maxTicks = CHART_MAX_TICKS) {
  const count = labels.length;
  const ticks = widthPx > 0 ? getFittingTicks(labels, kind, widthPx, maxTicks) : getChartTicks(count, maxTicks);
  // a lone survivor of a crowded row is the latest day, which sits on the right edge
  const getAnchor = (order) => (ticks.length === 1 && count > 1 ? 'end' : getChartTickAnchor(order, ticks.length));
  return ticks.map((index, order) => {
    const anchor = getAnchor(order);
    return { index, left: getChartTickLeft(index, count, kind, anchor), anchor };
  });
}

// an edge-anchored bar label sits on its bar's outer edge, not mid-bar → each end date stays under its own bar, as ChartAxisTick does
function getChartTickLeft(index, count, kind, anchor) {
  if (kind !== 'bars' || anchor === 'middle') return getChartX(index, count, kind);
  const barLeft = getChartBarLeft(index, count);
  return anchor === 'start' ? barLeft : barLeft + getChartBarWidth(count);
}

function getFittingTicks(labels, kind, widthPx, maxTicks) {
  const count = labels.length;
  const top = Math.max(2, maxTicks);
  const hasEvenSteps = (cap) => (count - 1) % (Math.min(cap, count) - 1) === 0;
  // even steps at the caller's cap stay even → only caps dividing count-1 are tried
  const isEvenOnly = count >= 2 && hasEvenSteps(top);
  for (let cap = top; cap >= 2; cap--) {
    if (isEvenOnly && !hasEvenSteps(cap)) continue;
    const ticks = getChartTicks(count, cap);
    if (isTickRowClear(ticks, labels, kind, widthPx)) return ticks;
  }
  return [count - 1];
}

function isTickRowClear(ticks, labels, kind, widthPx) {
  const boxes = ticks.map((index, order) => {
    const width = labels[index].length * CHART_TICK_CHAR_PX;
    const anchor = getChartTickAnchor(order, ticks.length);
    const x = (getChartTickLeft(index, labels.length, kind, anchor) / CHART_VIEW_W) * widthPx;
    const start = anchor === 'start' ? x : anchor === 'end' ? x - width : x - width / 2;
    return { start, end: start + width };
  });
  return boxes.every((box, i) => i === 0 || box.start - boxes[i - 1].end >= CHART_TICK_MIN_GAP_PX);
}

/** Top/bottom y-axis labels matching ChartPlot's scale (bars from zero, lines from the low); null with no finite value. */
function getChartYScale(points, kind, formatValue = String) {
  const values = points.map((point) => point.value).filter(Number.isFinite);
  if (values.length === 0) return null;
  const bottom = kind === 'bars' ? 0 : Math.min(...values);
  return { top: formatValue(Math.max(...values)), bottom: formatValue(bottom) };
}

/** Spread onto the element wrapping a Recharts chart: a focusable image named by getChartSummary. */
function getChartImageProps(name, points, formatValue = String) {
  return { role: 'img', tabIndex: 0, 'aria-label': getChartSummary(name, points, formatValue) };
}

// sans by inheritance; tabular figures keep every digit at the width CHART_TICK_CHAR_PX assumes
const CHART_AXIS_TICK_STYLE = { fontSize: 'var(--fs-meta)', fill: 'rgb(var(--faint))', fontVariantNumeric: 'tabular-nums' };

/**
 * Recharts XAxis props for a day axis: shared tick, both ends kept, and a gap that holds with edge anchoring.
 * Recharts spaces labels as boxes centred on x, measured in the body font (never narrower than the tick font);
 * an end label anchored on its own point overhangs that box by at most half its width → the gap carries that half.
 */
function getChartXAxisProps(labels) {
  const widest = Math.max(0, ...labels.map((label) => String(label).length));
  return { tick: ChartAxisTick, interval: 'preserveStartEnd', minTickGap: CHART_TICK_MIN_GAP_PX + Math.ceil((widest * CHART_TICK_CHAR_PX) / 2) };
}

/** Recharts XAxis `tick` renderer — ends anchored by visible order, like the HTML tick row. */
function ChartAxisTick({ x, y, payload, index, visibleTicksCount }) {
  const anchor = getChartTickAnchor(index, visibleTicksCount);
  // Recharts clamps end labels to the whole chart box, not the plot → an edge label pins to its own point instead;
  // a band axis carries offset = half the band → the edge label sits on the bar's outer edge (Recharts' default 10% gap = CHART_BAR_INSET)
  const barHalf = (payload.offset ?? 0) * CHART_BAR_FILL;
  const labelX = anchor === 'middle' ? x : payload.coordinate + (anchor === 'start' ? -barHalf : barHalf);
  return <text x={labelX} y={y} dy="0.71em" textAnchor={anchor} style={CHART_AXIS_TICK_STYLE}>
    {payload.value}
  </text>;
}

function getChartReadout(point, formatValue = String) {
  if (!point) return '';
  return Number.isFinite(point.value) ? `${point.label}: ${formatValue(point.value)}` : `${point.label}: no data`;
}

// Accessible name for the chart image — range plus latest/low/high, since the plot itself is aria-hidden.
function getChartSummary(name, points, formatValue = String) {
  const values = points.map((point) => point.value).filter(Number.isFinite);
  if (values.length === 0) return `${name}: no data`;
  const latest = values[values.length - 1];
  const range = `${points.length} days from ${points[0].label} to ${points[points.length - 1].label}`;
  return `${name}, ${range}: latest ${formatValue(latest)}, low ${formatValue(Math.min(...values))}, high ${formatValue(Math.max(...values))}`;
}

function getChartX(index, count, kind) {
  if (kind === 'bars') return ((index + 0.5) / count) * CHART_VIEW_W;
  return count > 1 ? (index / (count - 1)) * CHART_VIEW_W : CHART_VIEW_W / 2;
}

function getChartBarLeft(index, count) {
  const slot = CHART_VIEW_W / count;
  return index * slot + slot * CHART_BAR_INSET;
}

function getChartBarWidth(count) {
  return (CHART_VIEW_W / count) * CHART_BAR_FILL;
}

// null values lift the pen → a gap, never a line drawn through a missing day
function getChartLinePath(values, getY) {
  let isPenDown = false;
  return values.map((value, i) => {
    if (value === null) { isPenDown = false; return ''; }
    const command = isPenDown ? 'L' : 'M';
    isPenDown = true;
    return `${command}${getChartX(i, values.length, 'line').toFixed(2)},${getY(value).toFixed(2)}`;
  }).join(' ');
}

/** Chart paint roles (design.md §4.3) the shared plot reads — a quantity series takes `data`, the hovered mark `hover`. */
const CHART_COLOR = Object.freeze({
  data: 'rgb(var(--data))',
  hover: 'rgb(var(--ink))',
});

function ChartPlot({ points, kind, h, activeIndex }) {
  const values = points.map((point) => (Number.isFinite(point.value) ? point.value : null));
  const finite = values.filter((value) => value !== null);
  const min = kind === 'bars' || finite.length === 0 ? 0 : Math.min(...finite);
  const range = (finite.length ? Math.max(...finite) : 1) - min || 1;
  const getY = (value) => h - ((value - min) / range) * h * CHART_PLOT_FILL - 1;
  const crossX = activeIndex === null ? null : getChartX(activeIndex, points.length, kind);
  return <svg width="100%" height={h} viewBox={`0 0 ${CHART_VIEW_W} ${h}`} preserveAspectRatio="none" aria-hidden="true" style={{ display: 'block' }}>
    {kind === 'bars' && <line data-chart-baseline="" x1={0} x2={CHART_VIEW_W} y1={h - 0.5} y2={h - 0.5} stroke="rgb(var(--line))" strokeWidth="1" vectorEffect="non-scaling-stroke"/>}
    {kind === 'bars'
      ? <ChartBars values={values} h={h} getY={getY} activeIndex={activeIndex}/>
      : <path d={getChartLinePath(values, getY)} fill="none" stroke={CHART_COLOR.data} strokeWidth="1.6" vectorEffect="non-scaling-stroke" strokeLinejoin="round"/>}
    {crossX !== null && <line x1={crossX} x2={crossX} y1={0} y2={h} stroke={toneVarColor('neutral')} strokeDasharray="3 3" vectorEffect="non-scaling-stroke"/>}
  </svg>;
}

// a zero day draws nothing — a 1px stub would read as a measured sliver; the baseline already marks zero
function ChartBars({ values, h, getY, activeIndex }) {
  const width = getChartBarWidth(values.length);
  return <>{values.map((value, i) => {
    if (value === null || value === 0) return null;
    const y = getY(value);
    const fill = activeIndex === i ? CHART_COLOR.hover : CHART_COLOR.data;
    return <rect key={i} x={getChartBarLeft(i, values.length)} y={y} width={width} height={h - y} fill={fill}/>;
  })}</>;
}

function ChartTicks({ points, kind, maxTicks }) {
  const [rowRef, widthPx] = useElementWidth();
  const labels = points.map((point) => point.label);
  return <div ref={rowRef} aria-hidden="true" className="text-faint" style={{ position: 'relative', height: 18, fontSize: 'var(--fs-meta)' }}>
    {getChartTickLayout(labels, kind, widthPx, maxTicks).map(({ index, left, anchor }) =>
      <span key={index} data-chart-tick="" style={{ position: 'absolute', left: `${left}%`, transform: `translateX(${CHART_TICK_SHIFT[anchor]})`, whiteSpace: 'nowrap' }}>{labels[index]}</span>)}
  </div>;
}

// Live width of the ref'd element; 0 until the first layout measure.
function useElementWidth() {
  const ref = useRef(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

// Max label level with ChartPlot's highest value, min label on the baseline.
// Both labels share one in-flow grid cell → the TrendChart's auto column takes the wider label's width, never 0.
function ChartYScale({ scale, h }) {
  return <div aria-hidden="true" data-chart-y-scale="" className="text-faint tnum" style={{ display: 'grid', gridTemplateRows: `${h}px`, justifyItems: 'end', fontSize: 'var(--fs-meta)' }}>
    <span style={{ gridArea: '1 / 1', alignSelf: 'start', marginTop: h * (1 - CHART_PLOT_FILL) - 1, transform: 'translateY(-50%)', whiteSpace: 'nowrap' }}>{scale.top}</span>
    <span style={{ gridArea: '1 / 1', alignSelf: 'end', whiteSpace: 'nowrap' }}>{scale.bottom}</span>
  </div>;
}

// Active-day state + the pointer/keyboard handlers that move it; the pure index helpers carry the rules.
function useChartReadout(count, kind) {
  const [activeIndex, setActiveIndex] = useState(null);
  const onKeyDown = (event) => {
    // no active day → the first arrow press starts on the latest day
    const next = getRovingIndex(event.key, activeIndex, count, 'horizontal', 'last');
    if (next === undefined) return;
    event.preventDefault();
    setActiveIndex(next);
  };
  const onPointerMove = (event) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width > 0) setActiveIndex(getChartIndexAtRatio((event.clientX - rect.left) / rect.width, count, kind));
  };
  const onFocus = () => setActiveIndex((index) => (index === null ? count - 1 : index));
  const onClear = () => setActiveIndex(null);
  return { activeIndex, handlers: { onKeyDown, onPointerMove, onFocus, onPointerLeave: onClear, onBlur: onClear } };
}

/**
 * Day-series chart that fills its panel: named image, day ticks, crosshair + polite live readout on hover and focus.
 * @param points - `{ label, value }` per day, oldest first; a null value renders as a gap
 * @param formatValue - formats values in the readout, the accessible summary and the y-scale
 * @param yScale - true adds a max/min label column beside the plot
 */
function TrendChart({ label, points, kind = 'line', h = 64, formatValue = String, maxTicks = CHART_MAX_TICKS, yScale = false }) {
  const count = points ? points.length : 0;
  const { activeIndex, handlers } = useChartReadout(count, kind);
  if (count === 0) return <p className="text-faint" style={{ fontSize: 'var(--fs-meta)', margin: 0 }}>No data in range</p>;
  const readout = activeIndex === null ? '' : getChartReadout(points[activeIndex], formatValue);
  const scale = yScale ? getChartYScale(points, kind, formatValue) : null;
  const plot = <div {...getChartImageProps(label, points, formatValue)} style={{ cursor: 'crosshair', minWidth: 0 }} {...handlers}>
    <ChartPlot points={points} kind={kind} h={h} activeIndex={activeIndex}/>
  </div>;
  const ticks = <ChartTicks points={points} kind={kind} maxTicks={maxTicks}/>;
  return <figure className="trend-chart" style={{ margin: 0, minWidth: 0 }}>
    {scale
      ? <div style={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', columnGap: 6 }}>
          <ChartYScale scale={scale} h={h}/>{plot}<span/>{ticks}
        </div>
      : <>{plot}{ticks}</>}
    <div aria-live="polite" style={{ minHeight: 18, fontSize: 'var(--fs-meta)', fontVariantNumeric: 'tabular-nums' }}>{readout}</div>
  </figure>;
}

// tone KEY → colour token var name. neutral is a muted line (--faint) for unmeasured/neutral bars.
// Consumed as rgb(var(--token) / opacity) — the house proportional-bar idiom (cost.jsx TurnStopReasonTable) as-is.
// data = the chart data colour (design.md §4.3), not a tone — a quantity bar that carries no severity
const BAR_TONE_VAR = { ok:'--ok', warn:'--warn', crit:'--crit', info:'--info', neutral:'--faint', data:'--data' };

// tone KEY → inline CSS colour string `rgb(var(--tone))` — replaces hardcoded rgb literals in SVG fill/stroke etc.
//   Repaints automatically when token values change (colour SoT = tokens.css). Undefined tone → neutral (--faint).
function toneVarColor(tone) {
  return `rgb(var(${BAR_TONE_VAR[tone] || BAR_TONE_VAR.neutral}))`;
}

// CSS width:% horizontal bar. tone takes a KEY, not a CSS class, and maps it to a token internally.
// Colour is never the sole encoding — length carries magnitude and aria-label the figure (dual-encoding a11y). The bar shows position only — the visible figure is the stat's own value.
function Bar({ value, tone='neutral', max=1, ariaLabel }) {
  const ratio = Math.min(Math.max((value ?? 0) / (max || 1), 0), 1);
  const pct = ratio * 100;
  const toneVar = BAR_TONE_VAR[tone] || BAR_TONE_VAR.neutral;
  const label = ariaLabel || `${pct.toFixed(0)}%`;
  // Minimum visible width: rows above 0 whose % is sub-px and invisible (haiku 0.2% etc.) still render as a sliver.
  // A 0 value stays unrendered (empty track) — keeps the "measured vs not" distinction.
  const fillStyle = ratio > 0
    ? { minWidth: '3px', width: `${pct}%`, background: `rgb(var(${toneVar}) / 0.7)` }
    : { width: '0%' };
  return (
    <div className="bar-line flex items-center" role="img" aria-label={label}>
      <div className="flex-1 h-1.5 bg-sunken rounded-sm overflow-hidden">
        <div className="h-full rounded-sm" style={fillStyle} />
      </div>
    </div>
  );
}

// Bar composite — measured fill + optional zone bands (background) + optional target marker.
// zones are CONFIGURABLE — the same atom handles both a 0-1 health index and rate-vs-target.
// fill tone = the zone the value falls in (else the tone prop). Zone bands cover prev.upTo→upTo at low opacity.
function BulletBar({ value, target, zones, tone='neutral', ariaLabel }) {
  const v = Math.min(Math.max(value ?? 0, 0), 1);
  let prev = 0;
  const bands = (zones || []).map((z) => {
    const band = { from: prev, to: Math.min(Math.max(z.upTo, 0), 1), tone: z.tone };
    prev = band.to;
    return band;
  });
  // STRICT < cut-points to mirror agents.jsx qualityHealthVerdict (index 0.5→warn, 0.7→ok at exact boundaries).
  // No zone match (e.g. v=1.0 past the last upTo) → fall back to the LAST zone, not the neutral tone prop.
  const zoneList = zones || [];
  const hit = zoneList.find((z) => v < z.upTo) || zoneList[zoneList.length - 1];
  const fillTone = hit ? hit.tone : tone;
  const fillVar = BAR_TONE_VAR[fillTone] || BAR_TONE_VAR.neutral;
  const label = ariaLabel
    || (target != null ? `${(v*100).toFixed(0)}% (target ${(target*100).toFixed(0)}%)` : `${(v*100).toFixed(0)}%`);
  // one meta text line tall, the bar centred on it → the block under a stat keeps its line rhythm
  return (
    <div className="flex items-center fs-meta" style={{ minHeight: '1lh' }} role="img" aria-label={label}>
      <div className="relative flex-1 h-2 bg-sunken rounded-sm overflow-hidden">
        {bands.map((b, i) => (
          <div
            key={i}
            className="absolute inset-y-0"
            style={{ left: `${b.from*100}%`, width: `${(b.to-b.from)*100}%`, background: `rgb(var(${BAR_TONE_VAR[b.tone] || BAR_TONE_VAR.neutral}) / 0.14)` }}
          />
        ))}
        <div
          className="absolute inset-y-0 left-0 rounded-sm"
          style={{ width: `${v*100}%`, background: `rgb(var(${fillVar}) / 0.75)` }}
        />
        {target != null && (
          <div
            className="absolute inset-y-0 w-px"
            style={{ left: `${Math.min(Math.max(target,0),1)*100}%`, background: 'rgb(var(--dim))' }}
          />
        )}
      </div>
    </div>
  );
}

// tone = TONE_GLYPH shape + colour + a word for AT → state survives without colour. Unknown status gets its own mark, not info's.
const STATUS_DOT_WORD = { ok: 'OK', warn: 'Warning', crit: 'Critical', info: 'Info' };

/**
 * @param word - the state's word for AT in place of the tone's own (a procedure's "Done:")
 * @param isInText - set inside a line of text → the line's own size and spacing, and the line's words name the state, so no tooltip
 */
function StatusDot({ status, word, isInText = false }) {
  const isKnown = Object.hasOwn(STATUS_DOT_WORD, status);
  const glyph = isKnown ? TONE_GLYPH[status] : '–';
  const text = word ?? (isKnown ? STATUS_DOT_WORD[status] : 'Unknown');
  const toneClass = isKnown ? `text-${status}` : 'text-faint';

  return (
    <span className={isInText ? toneClass : `inline-block fs-meta leading-none mr-1.5 align-middle ${toneClass}`} title={isInText ? undefined : text}>
      <span aria-hidden="true">{glyph}</span>
      <span className="sr-only">{text}</span>
    </span>
  );
}

const AGENT_NAME_PREFIX = 'glass-atrium-';

/** Display form of an agent name — the shared install prefix dropped; a missing name → '—'. */
function getAgentDisplayName(name) {
  const full = typeof name === 'string' ? name.trim() : '';

  if (!full) return '—';
  if (!full.startsWith(AGENT_NAME_PREFIX) || full.length === AGENT_NAME_PREFIX.length) return full;
  return full.slice(AGENT_NAME_PREFIX.length);
}

// generic span takes no aria-label → full name travels as sr-only text, the short form stays visual only
function AgentName({ name, className = '' }) {
  const full = typeof name === 'string' ? name.trim() : '';
  const short = getAgentDisplayName(name);

  if (short === full || !full) return <span className={className}>{short}</span>;
  return (
    <span className={className} title={full}>
      <span aria-hidden="true">{short}</span>
      <span className="sr-only">{full}</span>
    </span>
  );
}

const EMPTY_VALUE_TEXT = 'None';
const NOT_LOADED_TEXT = 'Not loaded';

/** The word for a kind of nothing — 'none' = known and empty · anything else (never read) = Not loaded, never claimed empty. */
function getAbsentText(kind) {
  return kind === 'none' ? EMPTY_VALUE_TEXT : NOT_LOADED_TEXT;
}

/**
 * The look of "nothing" in a value slot — never a dash, a dot or a blank.
 * @param kind - 'none' = known and empty · 'not-loaded' = never read; required → a missing kind reads Not loaded, never claims empty
 * @param title - the cause, on hover
 */
function AbsentValue({ kind, title }) {
  return <span className="text-faint" title={title}>{getAbsentText(kind)}</span>;
}

/**
 * One card's top-line numbers, a hairline between stats — never a tile per stat.
 * @param stats - each { label, value, unit?, context?, href?, isLoading?, source?, key? }: context = the one period or delta line,
 *   href → the value is a Link to its drill-down; an absent value reads None; a 0 stays 0;
 *   isLoading → the shared loading value in place of value, unit, link and context, read "Loading {source}…"
 */
function StatRow({ stats, className = '' }) {
  return <dl className={`stat-row ${className}`.trim()}>
    {stats.map((stat) => {
      if (stat.isLoading) return <LoadingStat key={stat.key ?? stat.label} label={stat.label} source={stat.source}/>;
      const isAbsent = stat.value == null;
      const value = <>{isAbsent ? EMPTY_VALUE_TEXT : stat.value}{!isAbsent && stat.unit && <span className="unit">{stat.unit}</span>}</>;
      return <div key={stat.key ?? stat.label} className="stat">
        <dt className="stat-label">{stat.label}</dt>
        <dd className={`stat-value${isAbsent ? ' text-faint' : ''}`}>{stat.href ? <Link href={stat.href}>{value}</Link> : value}</dd>
        {stat.context && <dd className="stat-context">{stat.context}</dd>}
      </div>;
    })}
  </dl>;
}

/**
 * A stat card's one ⓘ drawer body: the detail past each stat's context line, each note led by its stat label in ink.
 * @param stats - each { label, info, key? }, only the stats that carry a note; info = a string or a node (a note kept whole through `DayTokens`)
 */
function StatNotes({ stats }) {
  return <Stack gap="list">
    {stats.map((stat) => <p key={stat.key ?? stat.label}>
      <strong className="font-medium text-ink">{stat.label}</strong>
      {' — '}{stat.info}
    </p>)}
  </Stack>;
}

/**
 * The alarm-size tone mark: the alarm row's glyph in a one-line box, hidden from assistive tech, its word read before what follows.
 * @param tone - a severity tone · 'unknown' = a check that could not run (dim minus, read Unknown) · null = an empty glyph-size slot, nothing read
 * @param label - the word a screen reader hears first; defaults to the tone's severity word
 * @param title - hover text on the glyph
 */
function ToneGlyph({ tone, label = ALERT_SEVERITY_WORD[tone], title }) {
  if (tone === null) return <span className="one-line-box tone-glyph" aria-hidden="true" style={EMPTY_GLYPH_SLOT_STYLE}/>;
  return <>
    <span className={`one-line-box tone-glyph text-${TONE_TEXT[tone] ?? tone}`} aria-hidden="true" title={title}><Icon name={TONE_ICON[tone]} size={ALARM_GLYPH_SIZE}/></span>
    <span className="sr-only">{`${label}: `}</span>
  </>;
}

/**
 * Status glyph + words at meta size — card-head sub, drawer field, row verdict (System map `System parts` head and rows).
 * Top-aligned → the glyph-borne baseline never grows the line it sits in.
 * The words alone take part in baseline alignment → a baseline-aligned row reads the atom's baseline off the words, not the glyph's foot.
 * @param className - the spacing between glyph and words; defaults to the label gap
 */
function HeadStatus({ tone, className = 'gap-label-inline', children }) {
  return <span data-role="head-status" data-tone={tone} className={`inline-flex items-center align-top fs-meta text-dim ${className}`}>
    <ToneGlyph tone={tone}/><span className="self-baseline">{children}</span>
  </span>;
}

// the figure's 600 is not the placeholder's → regular weight; the empty context line keeps the settled height (design.md §3.3)
// source = the noun the read fetches; a caller that passes none still reads its label
function LoadingStat({ label, source = label.toLowerCase() }) {
  return <div className="stat">
    <dt className="stat-label">{label}</dt>
    <dd className="stat-value"><span className="inline-flex"><LoadingPlaceholder label={source} className="font-normal"/></span></dd>
    <dd className="stat-context"><span aria-hidden="true">{'\u00a0'}</span></dd>
  </div>;
}

// Shared overlay surface — the variant switches placement only; the interaction contract is single (presentation-only).
//   drawer     = right slide-in record detail (default)
//   fullscreen = opaque long-form reading surface (fade)
//   confirm    = centred small dialog (a question before an act → ConfirmDialog)
// Contract: 3 ways to close (X·Esc·backdrop) · focus-trap (entry focus + Tab cycling + trigger restore) ·
//   body scroll-lock · footer Prev/Next + Arrow bindings when nav is given.
// Token reuse — z-index/motion/surface colours come from the single tokens.css · base.css SoT (no ad-hoc values).
// open surfaces in mount order — the last one owns the keyboard (a confirm over a drawer); a modal one locks body scroll.
const openSurfaces = [];
// body overflow before the first modal surface opened; null while no modal surface is open
let unlockedOverflow = null;
// background node → how many open modal surfaces hold it inert; a node leaves inert only when its last holder closes
const inertHolds = new Map();

// an ⓘ's name and its drawer's title, wherever the ⓘ sits — design.md §5.3
//   DEFAULT = the terms of a card, a fold or a detail surface · DESCRIPTION = one sentence, an empty state's or a "?" mark's
const INFO_LABEL = { DEFAULT: 'How this is counted', DESCRIPTION: 'More information' };

// the panel mounts only while open → a closed surface (a page at rest) never locks, traps or registers
function DetailSurface({ open, ...props }) {
  return open ? <DetailSurfacePanel {...props}/> : null;
}

/**
 * The open surface: head (title, ⓘ, close), scrolling body, foot.
 * @param info - what the surface's own terms mean; opens from an ⓘ in the head, before Close (a bare surface draws no head → no ⓘ)
 * @param infoLabel - the ⓘ's name and its drawer's title
 * @param isBusy - the owner's act is running → no way out closes the surface that will tell its answer, and Close says so
 */
function DetailSurfacePanel({ onClose, isBusy = false, variant = 'drawer', title, sub, footer, children, labelledBy, suppressOutsideClose, nav, bare = false, panelClassName = '', bodyClassName = '', info, infoLabel = INFO_LABEL.DEFAULT }) {
  const overlayRef = useRef(null);
  const panelRef = useRef(null);
  const isBackdropPressRef = useRef(false);
  const triggerRef = useFocusTrigger(panelRef);
  const ownTitleId = useStableId('detail-title');
  const onDismiss = isBusy ? () => undefined : onClose;

  // Mount-only — focus capture/restore + scroll-lock are tied only to the surface lifecycle (open → closed).
  // No onClose/nav dependency — a parent re-render (a new inline onClose) would re-run capture/restore,
  // overwriting triggerRef mid-interaction and making focus jump to the trigger (regression blocked).
  useEffect(() => {
    setSurfaceOpen(panelRef, true, true);

    // opens on the panel, never a control → a mouse open rings nothing; Tab enters at the first control
    panelRef.current?.focus();

    const inertTargets = overlayRef.current ? getInertTargets(overlayRef.current) : [];
    setInertHeld(inertTargets, true);

    return () => {
      setSurfaceOpen(panelRef, false);
      setInertHeld(inertTargets, false);
    };
  }, []);

  // declared after the mount effect → its refocus runs once the background is live again (an inert trigger rejects focus).
  useDismissFocus({ onDismiss, isKeyOwner: () => getTopSurface() === panelRef, panelRef, triggerRef });

  // keydown handler — Tab cycling · Arrow nav. Needs the latest onClose/nav closure →
  // rebinding is harmless (only listener add/remove repeats; focus/scroll state unaffected).
  useEffect(() => {
    const onKey = (e) => {
      if (getTopSurface() !== panelRef) return;
      if (e.key === 'Tab') {
        const panel = panelRef.current;
        if (!panel) return;
        const focusables = Array.from(panel.querySelectorAll(FOCUSABLE_SELECTOR));
        const target = getTrapFocusTarget({ focusables, active: document.activeElement, panel, shiftKey: e.shiftKey });
        if (target) {
          e.preventDefault();
          target.focus();
        }
        return;
      }
      // Record nav — ArrowUp = previous · ArrowDown = next (bound only when given).
      if (nav && e.key === 'ArrowUp' && nav.hasPrev) { e.preventDefault(); nav.onPrev(); }
      else if (nav && e.key === 'ArrowDown' && nav.hasNext) { e.preventDefault(); nav.onNext(); }
    };

    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, nav]);

  // Click-outside blocking option for confirm only — prevents misfires on destructive dialogs.
  const onBackdrop = (variant === 'confirm' && suppressOutsideClose) ? undefined : onDismiss;
  // a drag across the panel's edge clicks the overlay too (the common ancestor of its two ends) → a backdrop press has both ends on the overlay
  const backdropProps = {
    onMouseDown: (e) => { isBackdropPressRef.current = e.target === e.currentTarget; },
    onMouseUp: (e) => { if (e.target !== e.currentTarget) isBackdropPressRef.current = false; },
    onClick: () => { if (isBackdropPressRef.current) onBackdrop?.(); },
  };
  // non-string title never becomes aria-label → labelledby the rendered title node (bare → hidden node).
  const isElementTitle = title != null && typeof title !== 'string';
  const titleId = labelledBy || (isElementTitle ? ownTitleId : undefined);
  const dialogProps = titleId ? { 'aria-labelledby': titleId } : { 'aria-label': title };
  const bareTitle = bare && isElementTitle && !labelledBy ? <div id={titleId} hidden>{title}</div> : null;

  // aria-disabled, never disabled → a focused Close keeps the focus while the act runs
  const closeBtn = <button className="btn ghost sm icon" onClick={onDismiss} aria-disabled={isBusy ? 'true' : undefined} aria-label="Close details" title="Close details"><Icon name="x" size={16}/></button>;
  // the ⓘ is described by the head's title → a string title (the dialog's aria-label) takes an id only for that
  const headTitleId = titleId || (info ? ownTitleId : undefined);
  const head = <div className="detail-head">
    <div className="flex-1 min-w-0">
      <div id={headTitleId} className="detail-title">{title}</div>
      {sub && <div className="detail-sub">{sub}</div>}
    </div>
    {info && <CardInfo label={infoLabel} describedBy={headTitleId}>{info}</CardInfo>}
    {closeBtn}
  </div>;

  // When nav is given, Prev/Next are promoted to the footer — coexists with an explicit footer.
  // Glyph buttons (design §7.4): the list runs top to bottom → up / down, as the Queue's item steps; the name and the tooltip carry the words.
  const navFoot = nav ? <div className="detail-nav">
    <button type="button" className="btn ghost icon" onClick={nav.onPrev} disabled={!nav.hasPrev} aria-label="Previous record" title="Previous record">
      <Icon name="chevron-up" size={16}/>
    </button>
    <button type="button" className="btn ghost icon" onClick={nav.onNext} disabled={!nav.hasNext} aria-label="Next record" title="Next record">
      <Icon name="chevron-down" size={16}/>
    </button>
  </div> : null;
  const foot = (footer || navFoot) ? <div className="detail-foot">{navFoot}{footer}</div> : null;

  // bare — omits only the head/body-padding chrome (children own their header/close). Overlay and contract are the same.
  //   The body zeroes only its padding via .detail-body--bare → keeps scroll behaviour such as overflow/flex.
  const panelCls = `detail-panel${panelClassName ? ` ${panelClassName}` : ''}`;
  const bodyCls = `detail-body${bare ? ' detail-body--bare' : ''}${bodyClassName ? ` ${bodyClassName}` : ''}`;

  return <div ref={overlayRef} className={`detail-overlay detail-${variant}`} {...backdropProps}>
    <div ref={panelRef} role="dialog" aria-modal="true" tabIndex={-1} {...dialogProps}
         className={panelCls} onClick={(e) => e.stopPropagation()}>
      {bare ? bareTitle : head}
      <div className={bodyCls}>{children}</div>
      {foot}
    </div>
  </div>;
}

const isAlwaysKeyOwner = () => true;

/**
 * The control a surface gives the focus back to (useDismissFocus).
 * Call it BEFORE the owner's own mount effect, which moves the focus into the surface.
 */
function useFocusTrigger(panelRef) {
  const triggerRef = useRef(null);

  // layout phase → captured before any passive effect moves focus into the surface.
  useLayoutEffect(() => { triggerRef.current = document.activeElement; }, []);

  // a surface closing in the commit that opens this one returns its focus after the layout phase → body until then, read again here
  useEffect(() => {
    if (triggerRef.current === document.body && !isFocusLost(panelRef.current)) triggerRef.current = document.activeElement;
  }, []);

  return triggerRef;
}

/**
 * Esc-close + focus return shared by the modal DetailSurface and the non-modal Popover.
 * Call it AFTER the owner's own mount effect — cleanups run in declaration order, so the refocus lands after the owner's teardown.
 * @param isKeyOwner - Esc gate; a surface stacked under another ignores the key
 * @param panelRef - surface node; focus an outside click moved elsewhere is never pulled back
 * @param triggerRef - from useFocusTrigger
 */
function useDismissFocus({ onDismiss, isKeyOwner = isAlwaysKeyOwner, panelRef, triggerRef }) {
  useEffect(() => {
    const panel = panelRef.current;

    return () => {
      const trigger = triggerRef.current;
      if (!isFocusLost(panel)) return;
      if (trigger && typeof trigger.focus === 'function') trigger.focus();
    };
  }, []);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape' && isKeyOwner()) onDismiss();
    };

    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onDismiss, isKeyOwner]);
}

// focus dropped with the removed surface (body) or still inside it → the trigger may take it back.
function isFocusLost(panel) {
  const active = document.activeElement;
  return !active || active === document.body || (panel != null && panel.contains(active));
}

/**
 * Non-modal popover anchored under a card-head trigger button — the page beside it stays live (no inert, no scroll lock, no trap).
 * @param label - trigger content; also the panel's accessible name when `title` is omitted and `label` is a string
 */
function Popover({ label, title, children, className = '' }) {
  const [isOpen, setOpen] = useState(false);
  const rootRef = useRef(null);
  const id = useStableId('popover');
  const panelTitle = title || (typeof label === 'string' ? label : undefined);

  return <div ref={rootRef} className={`popover-root ${className}`.trim()}>
    <button type="button" className="btn ghost sm" aria-haspopup="dialog" aria-expanded={isOpen}
      aria-controls={isOpen ? id : undefined} onClick={() => setOpen((v) => !v)}>{label}</button>
    {isOpen && <PopoverPanel id={id} title={panelTitle} rootRef={rootRef} onClose={() => setOpen(false)}>{children}</PopoverPanel>}
  </div>;
}

// Mounted only while open → focus capture/return follows the open→close lifecycle.
function PopoverPanel({ id, title, rootRef, onClose, children }) {
  const panelRef = useRef(null);
  const triggerRef = useFocusTrigger(panelRef);

  // joins the surface stack → one Esc closes one layer, whichever of popover and modal is on top
  useEffect(() => {
    setSurfaceOpen(panelRef, true);
    // opens on the panel, never a control → a mouse open rings nothing; Tab enters at the first control
    panelRef.current?.focus();

    return () => setSurfaceOpen(panelRef, false);
  }, []);

  useDismissFocus({ onDismiss: onClose, isKeyOwner: () => getTopSurface() === panelRef, panelRef, triggerRef });

  useOutsidePress(rootRef, onClose);

  return <div ref={panelRef} id={id} role="dialog" aria-label={title} tabIndex={-1} className="popover-panel">{children}</div>;
}

// press, not click — closes before the pressed control takes focus; the trigger (inside root) keeps its own toggle.
function useOutsidePress(rootRef, onClose) {
  useEffect(() => {
    const onPointerDown = (e) => {
      const root = rootRef.current;
      if (root && !root.contains(e.target)) onClose();
    };

    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [onClose, rootRef]);
}

/**
 * Focus target that keeps Tab inside a modal panel; null leaves the move to the browser.
 * @param active - element holding focus at the Tab press
 * @param panel - dialog node, the fallback target when it holds no control
 */
function getTrapFocusTarget({ focusables, active, panel, shiftKey }) {
  if (focusables.length === 0) return panel;

  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const isInsideControl = active != null && active !== panel && panel.contains(active);

  if (!isInsideControl) return shiftKey ? last : first;
  if (shiftKey && active === first) return last;
  if (!shiftKey && active === last) return first;
  return null;
}

// modal background = every sibling along the overlay's ancestor path up to <body>; a node inert by another owner excluded → restore never revives it.
function getInertTargets(overlay) {
  const targets = [];
  let node = overlay;
  while (node.parentElement && node.tagName !== 'BODY') {
    for (const sibling of Array.from(node.parentElement.children)) {
      if (sibling !== node && (!sibling.inert || inertHolds.has(sibling))) targets.push(sibling);
    }
    node = node.parentElement;
  }
  return targets;
}

// one hold per open modal surface → any close order keeps the background inert until the last holder releases it
function setInertHeld(nodes, isHeld) {
  for (const node of nodes) {
    const count = (inertHolds.get(node) ?? 0) + (isHeld ? 1 : -1);
    if (count > 0) inertHolds.set(node, count);
    else inertHolds.delete(node);
    node.inert = count > 0;
  }
}

/**
 * Registers or releases a surface; a repeated open never stacks the same surface twice.
 * @param isModal - the surface locks body scroll while it is open
 */
function setSurfaceOpen(entry, isOpen, isModal = false) {
  const index = openSurfaces.findIndex((surface) => surface.entry === entry);
  if (index !== -1) openSurfaces.splice(index, 1);
  if (isOpen) openSurfaces.push({ entry, isModal });
  setBodyLock(openSurfaces.some((surface) => surface.isModal));
}

// one saved value for the whole stack → any release order restores the overflow from before the first lock
function setBodyLock(isLocked) {
  if (isLocked === (unlockedOverflow !== null)) return;
  if (isLocked) {
    unlockedOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return;
  }
  document.body.style.overflow = unlockedOverflow;
  unlockedOverflow = null;
}

/** Surface that owns Tab/Esc/Arrow handling, or null when none is open. */
function getTopSurface() {
  return openSurfaces.length > 0 ? openSurfaces[openSurfaces.length - 1].entry : null;
}

// a red outline with no fill of its own → the act that destroys, short of the filled .btn.danger (design.md §7.4)
const DESTRUCTIVE_OUTLINE_STYLE = { color: 'rgb(var(--crit))', borderColor: 'rgb(var(--crit))', background: 'transparent' };

/**
 * The question before an act, open while mounted: the way back first, the commit last, a press outside answers nothing.
 * @param cancelLabel - the way back's word
 * @param commit - `label` = the button's word · `busy` = its word while the act runs · `name` = its accessible name, where that says more than the word
 * @param isDestructive - the commit wears the red outline in place of the primary fill
 * @param isBusy - the act is running; only the commit says so, every way back stays live
 * @param isEnteredOnCancel - opens on the way back → Enter never commits by reflex; otherwise on the panel, where Enter answers nothing
 */
function ConfirmDialog({ title, cancelLabel = 'Cancel', commit, isDestructive = false, isBusy = false, isEnteredOnCancel = false, onCommit, onCancel, children }) {
  const cancelRef = useRef(null);
  // a parent's effect follows its child's → lands after the surface's own mount focus
  useEffect(() => { if (isEnteredOnCancel) cancelRef.current?.focus(); }, []);

  const look = isDestructive ? { className: 'btn sm', style: DESTRUCTIVE_OUTLINE_STYLE } : { className: 'btn primary sm' };
  const footer = <>
    <button ref={cancelRef} type="button" className="btn ghost sm" onClick={onCancel}>{cancelLabel}</button>
    <button type="button" {...look} aria-label={commit.name} aria-busy={isBusy || undefined} onClick={onCommit}>{isBusy ? commit.busy : commit.label}</button>
  </>;

  return <DetailSurface open variant="confirm" suppressOutsideClose title={title} onClose={onCancel} footer={footer}>{children}</DetailSurface>;
}

/**
 * One-line card header: title + meta, then the ⓘ trigger and actions on the right.
 * @param info - long explanation moved off the card; opens in the detail drawer
 * @param infoLabel - trigger name and drawer title
 * @param isCompact - a viewer's thin header: the title at the control size
 * @param mark - a warn mark about the card's content; leads the right group, before ⓘ
 */
function CardHead({ title, sub, mark, info, infoLabel = INFO_LABEL.DEFAULT, right, isCompact = false }) {
  const titleId = useStableId('card-title');

  return <div className={isCompact ? 'card-head card-head--compact' : 'card-head'}>
    <div className="card-head-text">
      <h2 id={titleId} className="card-title">{title}</h2>
      {sub && <span className="card-sub" title={window.UI.titleOf(sub)}>{sub}</span>}
    </div>
    {(mark || info || right) && <div className="ml-auto flex items-center gap-2 shrink-0">
      {mark}
      {info && <CardInfo label={infoLabel} describedBy={titleId}>{info}</CardInfo>}
      {right}
    </div>}
  </div>;
}

/**
 * ⓘ trigger: a real button (click + keyboard), named by `label` for a screen reader and for a pointer (its tooltip), described by the title of the card or surface it sits in → opens the detail drawer.
 * @param title - a tooltip other than the name: the sentence itself, where the drawer holds no more than that
 * @param isHint - the "?" form, for one short sentence: shown in place beside the mark, no drawer (InfoHint)
 * @param hintId - id of the "?" form's sentence, where another control is described by it too
 */
function CardInfo({ label = INFO_LABEL.DESCRIPTION, title = label, describedBy, isHint = false, hintId, children }) {
  const [isOpen, setOpen] = useState(false);

  if (isHint) return <InfoHint label={label} id={hintId}>{children}</InfoHint>;
  return <>
    <button type="button" className="btn ghost sm icon" aria-label={label} title={title} aria-describedby={describedBy}
      aria-haspopup="dialog" aria-expanded={isOpen} onClick={() => setOpen(true)}>
      <Icon name="info" size={16} />
    </button>
    {isOpen && <DetailSurface open title={label} onClose={() => setOpen(false)}>{children}</DetailSurface>}
  </>;
}

/**
 * "?" mark whose sentence shows under the pointer, on focus and on a tap; Escape or a press elsewhere puts it away.
 * The sentence is in the page at rest too → the mark is described by it, and it opens in the top layer → no card, scroller or dialog clips it.
 */
function InfoHint({ label, id, children }) {
  const [isOpen, setOpen] = useState(false);
  const rootRef = useRef(null);
  const textRef = useRef(null);
  const ownId = useStableId('info-hint');
  const textId = id ?? ownId;
  const close = () => setOpen(false);
  // a focused mark keeps its sentence when the pointer leaves it
  const onLeave = () => { if (!rootRef.current?.contains(document.activeElement)) close(); };

  useHintPlace(isOpen, rootRef, textRef);
  useHintEscape(isOpen, close);
  useOutsidePress(rootRef, close);

  return <span ref={rootRef} className="info-hint" onMouseEnter={() => setOpen(true)} onMouseLeave={onLeave}>
    {/* title at rest alone → the browser's tooltip never covers the shown sentence */}
    <button type="button" className="btn ghost sm icon" aria-label={label} title={isOpen ? undefined : label} aria-describedby={textId}
      onFocus={() => setOpen(true)} onBlur={close} onClick={() => setOpen(true)}>
      <Icon name="circle-help" size={16} />
    </button>
    <span ref={textRef} id={textId} role="tooltip" popover="manual" className="info-hint-text">{children}</span>
  </span>;
}

// open → the sentence stands in the top layer and follows its mark through a scroll or a resize
function useHintPlace(isOpen, rootRef, textRef) {
  useLayoutEffect(() => {
    const text = textRef.current;
    // a browser without the popover attribute draws the sentence in the page
    if (!isOpen || typeof text?.showPopover !== 'function') return undefined;
    const place = () => putHintPlace(rootRef.current, text);
    text.showPopover();
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
      text.hidePopover();
    };
  }, [isOpen]);
}

// heard on the way down and stopped → one Escape puts the sentence away and leaves the surface under it open
function useHintEscape(isOpen, onClose) {
  useEffect(() => {
    if (!isOpen) return undefined;
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      onClose();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [isOpen]);
}

function putHintPlace(mark, text) {
  const { clientWidth, clientHeight } = document.documentElement;
  const { left, top } = getHintPlace(mark.getBoundingClientRect(), text.getBoundingClientRect(), { width: clientWidth, height: clientHeight });
  text.style.left = `${left}px`;
  text.style.top = `${top}px`;
}

const HINT_EDGE_PX = 8;

/** Where a "?" sentence stands: under its mark from the mark's left edge, above it where the screen ends first, and never nearer a side edge than HINT_EDGE_PX. */
function getHintPlace(mark, text, screen) {
  const isUnder = mark.bottom + text.height + HINT_EDGE_PX <= screen.height;
  const left = Math.max(HINT_EDGE_PX, Math.min(mark.left, screen.width - text.width - HINT_EDGE_PX));
  return { left, top: isUnder ? mark.bottom : mark.top - text.height };
}

// S/M/L card slots — visible list rows and chart plot height; peers in one row share a slot so their ends align.
const CARD_SLOTS = Object.freeze({
  S: Object.freeze({ rowCount: 5, plotPx: 160 }),
  M: Object.freeze({ rowCount: 8, plotPx: 220 }),
  L: Object.freeze({ rowCount: 12, plotPx: 300 }),
});

// Caps a list at its slot's row budget → the rows to render + how many a "Show all N" foot stands for.
function getSlotRows(items, size = 'M') {
  const { rowCount } = CARD_SLOTS[size] || CARD_SLOTS.M;
  return { rows: items.slice(0, rowCount), hiddenCount: Math.max(0, items.length - rowCount) };
}

/**
 * Card anatomy: one-line header, a body that fills the card, an optional foot pinned to the bottom edge.
 * @param size - 'S' | 'M' | 'L' slot; S/M bodies never scroll inside the card
 * @param bar - filter bar or toolbar between the head and the body
 * @param foot - "Show all N" / "Other" / one footnote
 */
function Card({ size, title, sub, mark, info, infoLabel, right, bar, foot, isFlush = false, children, className = '' }) {
  const sizeClass = CARD_SLOTS[size] ? `card--${size.toLowerCase()}` : '';

  return <div className={`card ${sizeClass} ${className}`.replace(/\s+/g, ' ').trim()}>
    {title && <CardHead title={title} sub={sub} mark={mark} info={info} infoLabel={infoLabel} right={right} />}
    {bar && <div className="card-bar">{bar}</div>}
    <div className={`card-body ${isFlush ? 'flush' : ''}`.trim()}>{children}</div>
    {foot && <div className="card-foot">{foot}</div>}
  </div>;
}

// Section title as a real outline heading, wearing the uppercase section-label style.
function SectionLabel({ children, level = 2, id, className = '' }) {
  const Tag = level === 3 ? 'h3' : 'h2';
  return <Tag id={id} className={`section-label ${className}`.trim()}>{children}</Tag>;
}

// The one column-header idiom → every table's headers read alike and carry scope="col".
// style merges over the sticky style (a column's min width); rest carries cell attributes only (a sortable header's aria-sort).
function TableHead({ children, isNumeric = false, isSticky = false, className = '', style, ...rest }) {
  const thStyle = isSticky ? { ...STICKY_TH_STYLE, ...style } : style;
  return <th {...rest} scope="col" className={`${isNumeric ? 'num' : ''} ${className}`.trim() || undefined}
    style={thStyle}>{children}</th>;
}

/**
 * Data table named by its caption (visually hidden unless isCaptionShown), inside its own measured wrapper.
 * The wrapper is one node in both modes → useElementWidth observes it once; a measured width below stackBelowPx stacks the rows.
 * Rows, bodies and foot take a node or `(view) => rows`; view `{ isStacked, columnCount }` feeds TableRow and TableCell.
 * @param columns - `{ key, label, isNumeric, sort }` per column, sort → aria-sort; omit to render no thead.
 * @param widths - CSS width per column → a colgroup, dropped when stacked.
 * @param bodies - `{ key, rows, isBusy, onKeyDown, className }` per tbody; omit to render children as the one body.
 * @param foot - tfoot rows, after the last body.
 * @param isNested - a ledger inside a padded card body → its caption, edge cells and stacked rows sit on that body's column, no inset of their own
 */
function Table({ caption, isCaptionShown = false, isHeadSticky = false, isNested = false, columns, widths, stackBelowPx, bodies, foot, children, className = '' }) {
  const [wrapRef, widthPx] = useElementWidth();
  const mode = getTableMode(widthPx, stackBelowPx);
  const view = { isStacked: mode === 'stacked', columnCount: columns?.length ?? widths?.length ?? 0 };
  const groupRole = view.isStacked ? 'rowgroup' : undefined;
  const sections = bodies ?? [{ key: 'body', rows: children }];
  const tableClass = `tbl ${isNested ? 'tbl--nested' : ''} ${view.isStacked ? 'tbl--stacked' : ''} ${className}`.replace(/\s+/g, ' ').trim();
  return <div ref={wrapRef} className="tbl-wrap" data-table-mode={mode}>
    <table role={view.isStacked ? 'table' : undefined} className={tableClass}>
      <caption className={isCaptionShown ? 'tbl-caption section-label' : 'sr-only'}>{caption}</caption>
      {widths && !view.isStacked && <colgroup>{widths.map((width, i) => <col key={i} style={{ width }} />)}</colgroup>}
      {columns && <TableColumns columns={columns} view={view} isSticky={isHeadSticky} />}
      {sections.map((body) => <tbody key={body.key} role={groupRole} aria-busy={body.isBusy ? 'true' : undefined}
        onKeyDown={body.onKeyDown} className={body.className}>{getTableRows(body.rows, view)}</tbody>)}
      {foot && <tfoot role={groupRole}>{getTableRows(foot, view)}</tfoot>}
    </table>
  </div>;
}

// Stacked only for a positive measured width below the threshold → unmeasured (0, absent, non-number) and every non-DOM render stay wide.
function getTableMode(widthPx, stackBelowPx) {
  const isMeasured = Number.isFinite(widthPx) && widthPx > 0;
  return isMeasured && Number.isFinite(stackBelowPx) && widthPx < stackBelowPx ? 'stacked' : 'wide';
}

function getTableRows(rows, view) {
  return typeof rows === 'function' ? rows(view) : rows;
}

function TableColumns({ columns, view, isSticky }) {
  const role = view.isStacked ? 'columnheader' : undefined;
  return <thead role={view.isStacked ? 'rowgroup' : undefined} className={isSticky ? 'is-sticky' : undefined}><TableRow view={view}>
    {columns.map((c) => <TableHead key={c.key} isNumeric={c.isNumeric} isSticky={isSticky} role={role} aria-sort={c.sort}>{c.label}</TableHead>)}
  </TableRow></thead>;
}

// Stacked mode restates the row role: table display changes can drop native table semantics.
function TableRow({ view, children, ...rest }) {
  return <tr {...rest} role={view?.isStacked ? 'row' : undefined}>{children}</tr>;
}

/**
 * One cell of four kinds; stacked mode restates its role and prefixes a meta cell with its column label, aria-hidden.
 * @param kind - 'data' (textRole 'label' | 'primary' | 'meta') · 'span' (start → rest of the row) · 'row-header' · 'group-header' (heading anchor at level, id)
 * @param start - columns before a span or group-header cell; the row's width is view.columnCount, from Table columns or widths → a table with neither spans one column
 * @param rest - cell attributes only (title, aria-label)
 */
function TableCell({ view, kind = 'data', textRole = 'primary', label, start = 0, level = 3, id, isNumeric = false, className = '', children, ...rest }) {
  const isStacked = view?.isStacked ?? false;
  const span = Math.max(1, (view?.columnCount ?? 0) - start);
  const cellClass = `tbl-cell tbl-cell--${kind === 'data' ? textRole : kind} ${isNumeric ? 'num' : ''} ${className}`.replace(/\s+/g, ' ').trim();
  if (kind === 'row-header') return <th {...rest} scope="row" role={isStacked ? 'rowheader' : undefined} className={cellClass}>{children}</th>;
  if (kind === 'group-header') {
    return <th {...rest} scope="colgroup" colSpan={span} role="heading" aria-level={level} id={id} tabIndex={-1} className={cellClass}>{children}</th>;
  }
  const isPrefixed = isStacked && kind === 'data' && textRole === 'meta' && Boolean(label);
  return <td {...rest} colSpan={kind === 'span' ? span : undefined} role={isStacked ? 'cell' : undefined} className={cellClass}>
    {isPrefixed && <span aria-hidden="true" className="tbl-cell-label">{label}</span>}
    {children}
  </td>;
}

/**
 * A row's actions, two at most: the visible action, then the overflow menu only when items exist.
 * The trigger's menu-button keys and every key inside the open menu stop here → a row or body key handler never acts on them.
 * @param label - accessible name of the overflow trigger, naming its row
 * @param items - MenuPanel action items
 * @param isRowControl - the row is a getRowFocusProps row → the trigger leaves the Tab order and ArrowRight reaches it
 */
function RowActions({ label, action, items = [], onPick, isRowControl = false }) {
  const menu = useMenuButton();
  return <div ref={menu.rootRef} className="row-actions" onKeyDown={(event) => putRowActionsKey(event, menu.close)}>
    {action}
    {items.length > 0 && <button type="button" className="btn ghost icon row-actions-more" aria-label={label} title={label} {...menu.triggerProps}
      {...(isRowControl ? ROW_CONTROL_PROPS : null)}>
      <Icon name="ellipsis" size={16} />
    </button>}
    {menu.isOpen && <MenuPanel id={menu.menuId} label={label} kind="action" items={items}
      rootRef={menu.rootRef} onPick={onPick} onClose={menu.close} />}
  </div>;
}

const MENU_TRIGGER_KEYS = Object.freeze(['Enter', ' ', 'ArrowDown']);

function putRowActionsKey(event, onClose) {
  const isInMenu = event.target.closest('[role="menu"]') !== null;
  const isTriggerKey = event.target.getAttribute('aria-haspopup') === 'menu' && MENU_TRIGGER_KEYS.includes(event.key);

  if (!isInMenu && !isTriggerKey) return;
  event.stopPropagation();
  // stopped → the document dismiss listener never hears this Escape, so the menu closes here
  if (isInMenu && event.key === 'Escape') onClose();
}

const DISCLOSURE_CHEVRON_PX = 14;

// Brightens with its `group` ancestor's hover; a 90° turn marks the open state — through isOpen, or through details[open] in a summary.
function DisclosureChevron({ isOpen }) {
  return <Icon name="chevR" size={DISCLOSURE_CHEVRON_PX}
    className={`disclosure-chevron text-dim group-hover:text-ink ${isOpen ? 'rotate-90' : ''}`.trim()} />;
}

// Expand/collapse control on the .disclosure atom: state rides aria-expanded, the visible label names it.
function DisclosureButton({ isOpen, onToggle, label, controls, className = '' }) {
  return <button type="button" onClick={onToggle} aria-expanded={isOpen} aria-controls={controls}
    className={`group disclosure ${className}`.trim()}>
    <DisclosureChevron isOpen={isOpen} />
    <span>{label}</span>
  </button>;
}

const DISCLOSURE_ALERT_TONES = new Set(['warn', 'crit']);

// Status cards start open; detail folds start collapsed unless they hold a warn/crit item.
function getDisclosureOpen(kind, tone) {
  return kind === 'status' || DISCLOSURE_ALERT_TONES.has(tone);
}

/**
 * Card-level fold carrying the one status/detail rule every page shares.
 * kind 'status' — headline state, starts open · kind 'detail' — per-row lists / history / breakdowns, starts collapsed.
 * A detail fold opens itself when `tone` escalates to warn/crit; a later recovery never force-closes it.
 * @param isFlush - unpadded body, for a table whose edge cells carry the card padding; other content insets itself
 * @param isInline - a fold nested in a card body: trigger row + body on the host's inset, no card box of its own
 * @param info - definitions of the fold's own terms: a focusable ⓘ beside the trigger (never inside it) → the detail drawer
 */
function Disclosure({ kind = 'detail', title, sub, tone, level = 2, isFlush = false, isInline = false, info, infoLabel = INFO_LABEL.DEFAULT, children, className = '' }) {
  const [isOpen, setOpen] = useState(() => getDisclosureOpen(kind, tone));
  const id = useStableId('disclosure');
  const isAlerting = DISCLOSURE_ALERT_TONES.has(tone);
  const Heading = `h${level}`;
  const box = isInline ? '' : `card ${isOpen ? '' : 'is-collapsed'}`;

  useEffect(() => { if (isAlerting) setOpen(true); }, [isAlerting]);

  const titleId = `${id}-title`;
  const heading = <Heading className={`m-0 py-1 fs-body font-normal ${isInline ? '' : 'px-4'} ${info ? 'flex-1 min-w-0' : ''}`.replace(/\s+/g, ' ').trim()}>
    <DisclosureButton isOpen={isOpen} onToggle={() => setOpen((v) => !v)} controls={isOpen ? id : undefined}
      className="w-full text-left gap-2"
      label={<><span id={titleId} className="font-medium text-ink">{title}</span>{sub && <span className="text-faint fs-meta ml-2">{sub}</span>}</>} />
  </Heading>;

  return <div className={`${box} ${className}`.replace(/\s+/g, ' ').trim() || undefined}>
    {/* the ⓘ is the trigger's sibling: a button never nests in the fold's own button */}
    {info ? <div className="flex items-center">
      {heading}
      <div className={`shrink-0 ${isInline ? '' : 'pr-4'}`.trim()}>
        <CardInfo label={infoLabel} describedBy={titleId}>{info}</CardInfo>
      </div>
    </div> : heading}
    {isOpen && <div id={id} className={isFlush || isInline ? undefined : 'px-4 pb-4'}>{children}</div>}
  </div>;
}

// ratio preset → base.css modifier; stacked below xl, side by side at xl · rest:content = the second column at its content width.
// '1:1-wide' pairs only from 1920 → each half then holds a five-column table
const SPLIT_ROW_RATIOS = Object.freeze({ '1:1': '1-1', '1:1-wide': '1-1-wide', '2:1': '2-1', 'rest:content': 'rest-content' });

// layout → base.css modifier: equal = peer cards match heights · content = each column its own height (rails, non-peer rows)
// · divided = two in-card blocks parted by one hairline · aligned = peer cards share the row's tracks, so head, body and foot sit on one y.
const SPLIT_ROW_LAYOUTS = Object.freeze({ aligned: 'aligned', content: 'content', divided: 'divided', equal: 'equal' });

// Two cards (or two in-card columns) side by side at xl in a ratio preset · layout: 'equal' (default) | 'content' | 'divided' | 'aligned'.
function SplitRow({ ratio = '1:1', layout = 'equal', children, className = '' }) {
  const modifier = SPLIT_ROW_RATIOS[ratio] || SPLIT_ROW_RATIOS['1:1'];
  const layoutModifier = SPLIT_ROW_LAYOUTS[layout] || SPLIT_ROW_LAYOUTS.equal;

  return <div className={`split-row split-row--${modifier} split-row--${layoutModifier} ${className}`.trim()}>{children}</div>;
}

// One SplitRow column holding a card stack (16px apart) · isRail → sticky 24px from the top at xl.
function SplitColumn({ isRail = false, children, className = '' }) {
  return <div className={`split-col ${isRail ? 'split-col--rail' : ''} ${className}`.replace(/\s+/g, ' ').trim()}>{children}</div>;
}

const ROVING_KEY_STEP = {
  horizontal: { ArrowLeft: -1, ArrowRight: 1 },
  vertical: { ArrowUp: -1, ArrowDown: 1 },
};

/**
 * Next item of a roving-focus set for a key press; undefined = key not handled, left to the page.
 * Stops at the ends rather than wrapping.
 * @param start - 'first' | 'last': where an arrow press lands when no item is active yet
 */
function getRovingIndex(key, index, count, orientation = 'horizontal', start = 'first') {
  if (count <= 0) return undefined;
  const last = count - 1;
  if (key === 'Home') return 0;
  if (key === 'End') return last;
  const step = ROVING_KEY_STEP[orientation]?.[key];
  if (step === undefined) return undefined;
  if (index === null || index === undefined) return start === 'last' ? last : 0;
  return Math.min(last, Math.max(0, index + step));
}

// an active index outside the set falls back to the first item → the set never loses its Tab stop
function getRovingTabIndex(index, activeIndex, count) {
  const isActiveInSet = Number.isInteger(activeIndex) && activeIndex >= 0 && activeIndex < count;
  return index === (isActiveInSet ? activeIndex : 0) ? 0 : -1;
}

// spread onto every in-row control → out of the Tab order, reached by ArrowRight from its row
const ROW_CONTROL_PROPS = Object.freeze({ tabIndex: -1, 'data-row-control': '' });

/**
 * Grid-row keys: Up/Down/Home/End move between rows, ArrowRight enters the row's controls,
 * ArrowLeft past the first control or Escape returns to the row, Enter on the row activates it.
 * undefined = left to the browser (Tab, and Enter on a control, which clicks it natively).
 */
function getRowKeyAction({ key, rowIndex, rowCount, controlIndex, controlCount }) {
  const nextRow = getRovingIndex(key, rowIndex, rowCount, 'vertical');
  if (nextRow !== undefined) return { focus: 'row', index: nextRow };
  if (controlIndex === null || controlIndex === undefined) return getRowOwnKeyAction(key, controlCount);
  if (key === 'Escape' || (key === 'ArrowLeft' && controlIndex === 0)) return { focus: 'row', index: rowIndex };
  const nextControl = getRovingIndex(key, controlIndex, controlCount, 'horizontal');
  return nextControl === undefined ? undefined : { focus: 'control', index: nextControl };
}

function getRowOwnKeyAction(key, controlCount) {
  if (key === 'Enter') return { activate: true };
  if (key === 'ArrowRight' && controlCount > 0) return { focus: 'control', index: 0 };
  return undefined;
}

/**
 * Props for one row of a roving set, spread onto its `tr` so table semantics stay intact.
 * The page owns activeIndex; onActiveChange follows focus into any row, onActivate runs on Enter.
 */
function getRowFocusProps({ index, activeIndex, count, onActivate, onActiveChange }) {
  return {
    tabIndex: getRovingTabIndex(index, activeIndex, count),
    'data-roving-row': index,
    onFocus: () => onActiveChange?.(index),
    onKeyDown: (event) => putRowKeyFocus(event, { index, count, onActivate, onActiveChange }),
  };
}

function putRowKeyFocus(event, { index, count, onActivate, onActiveChange }) {
  const row = event.currentTarget;
  const controls = [...row.querySelectorAll('[data-row-control]')];
  const controlIndex = controls.indexOf(event.target);
  const action = getRowKeyAction({ key: event.key, rowIndex: index, rowCount: count, controlIndex: controlIndex < 0 ? null : controlIndex, controlCount: controls.length });

  if (!action) return;
  event.preventDefault();
  if (action.activate) {
    onActivate?.(index);
    return;
  }
  const target = action.focus === 'row' ? row.parentElement.querySelectorAll('[data-roving-row]')[action.index] : controls[action.index];
  target?.focus();
  onActiveChange?.(action.focus === 'row' ? action.index : index);
}

/**
 * Arrow press inside a roving single-choice set (segmented range, tabs) → chooses and focuses the next item.
 * Choice follows focus, so the set keeps one Tab stop on its chosen item.
 */
function putRovingChoice(event, keys, onChange) {
  const items = [...event.currentTarget.querySelectorAll('[data-choice]')];
  const index = items.indexOf(event.target);
  const next = getRovingIndex(event.key, index < 0 ? null : index, items.length);

  if (next === undefined) return;
  event.preventDefault();
  items[next].focus();
  onChange(keys[next]);
}

// A page-wide window (range 7d/30d/90d), never a list filter.
function Segmented({ label, options, value, onChange, className = '' }) {
  const chosenIndex = options.findIndex((option) => option.key === value);
  const keys = options.map((option) => option.key);

  return <div role="radiogroup" aria-label={label} className={`seg ${className}`.trim()}
    onKeyDown={(event) => putRovingChoice(event, keys, onChange)}>
    {options.map((option, i) => <button key={option.key} type="button" role="radio" data-choice=""
      aria-checked={i === chosenIndex} tabIndex={getRovingTabIndex(i, chosenIndex, options.length)}
      onClick={() => onChange(option.key)}>{option.label}</button>)}
  </div>;
}

const getTabId = (id, key) => `${id}-tab-${key}`;
const getTabPanelId = (id, key) => `${id}-panel-${key}`;

// Switch between distinct views; the caller renders the one panel through getTabPanelProps.
function Tabs({ id, label, tabs, value, onChange, className = '' }) {
  const chosenIndex = tabs.findIndex((tab) => tab.key === value);
  const keys = tabs.map((tab) => tab.key);

  return <div role="tablist" aria-label={label} className={`tabs ${className}`.trim()}
    onKeyDown={(event) => putRovingChoice(event, keys, onChange)}>
    {tabs.map((tab, i) => <button key={tab.key} type="button" role="tab" data-choice="" id={getTabId(id, tab.key)}
      aria-selected={i === chosenIndex} aria-controls={getTabPanelId(id, tab.key)}
      tabIndex={getRovingTabIndex(i, chosenIndex, tabs.length)} onClick={() => onChange(tab.key)}>{tab.label}</button>)}
  </div>;
}

function getTabPanelProps(id, key) {
  return { role: 'tabpanel', id: getTabPanelId(id, key), 'aria-labelledby': getTabId(id, key), tabIndex: 0 };
}

const MENU_ITEM_ROLES = Object.freeze({ radio: 'menuitemradio', checkbox: 'menuitemcheckbox', action: 'menuitem' });

/**
 * Key inside an open menu → { focus: index } or { leave: true } on Tab; undefined = left to the browser.
 * Escape is the surface stack's (useDismissFocus), Enter and Space click the focused item natively.
 */
function getMenuKeyAction(key, index, count) {
  if (key === 'Tab') return { leave: true };
  const next = getRovingIndex(key, index, count, 'vertical');
  return next === undefined ? undefined : { focus: next };
}

/**
 * Open state + trigger props of a menu button; Enter and Space open through the button's native click, ArrowDown opens too.
 * Wrap trigger and MenuPanel in an element carrying rootRef → a press on the trigger is never an outside press.
 */
function useMenuButton() {
  const [isOpen, setOpen] = useState(false);
  const rootRef = useRef(null);
  const menuId = useStableId('menu');

  const triggerProps = {
    'aria-haspopup': 'menu',
    'aria-expanded': isOpen,
    'aria-controls': isOpen ? menuId : undefined,
    onClick: () => setOpen((v) => !v),
    onKeyDown: (event) => {
      if (event.key !== 'ArrowDown' || isOpen) return;
      event.preventDefault();
      setOpen(true);
    },
  };
  return { isOpen, close: () => setOpen(false), rootRef, menuId, triggerProps };
}

/**
 * Menu surface of a menu button, mounted only while open: focus lands on the first checked item (else the first),
 * a radio or action pick closes it and focus returns to the trigger, a checkbox pick keeps it open.
 * @param items - { key, label, isChecked } — isChecked read for the radio and checkbox kinds only
 */
function MenuPanel({ id, label, kind = 'action', items, rootRef, onPick, onClose }) {
  const panelRef = useRef(null);
  const triggerRef = useFocusTrigger(panelRef);
  const role = MENU_ITEM_ROLES[kind];
  const isCheckable = kind !== 'action';

  const openIndex = Math.max(0, isCheckable ? items.findIndex((item) => item.isChecked) : -1);

  useEffect(() => {
    setSurfaceOpen(panelRef, true);
    panelRef.current.querySelectorAll('[role^="menuitem"]')[openIndex]?.focus();

    return () => setSurfaceOpen(panelRef, false);
  }, []);

  useDismissFocus({ onDismiss: onClose, isKeyOwner: () => getTopSurface() === panelRef, panelRef, triggerRef });

  useOutsidePress(rootRef, onClose);

  const onItemClick = (key) => {
    onPick(key);
    if (kind !== 'checkbox') onClose();
  };

  return <div ref={panelRef} id={id} role="menu" aria-label={label} className="menu" onKeyDown={(event) => putMenuKeyFocus(event, onClose)}>
    {items.map((item) => <button key={item.key} type="button" role={role} tabIndex={-1} className="menu-item"
      aria-checked={isCheckable ? Boolean(item.isChecked) : undefined} onClick={() => onItemClick(item.key)}>
      {isCheckable && item.isChecked && <span aria-hidden="true" className="menu-item-check">✓</span>}
      {item.label}
    </button>)}
  </div>;
}

function putMenuKeyFocus(event, onClose) {
  const nodes = [...event.currentTarget.querySelectorAll('[role^="menuitem"]')];
  const action = getMenuKeyAction(event.key, nodes.indexOf(event.target), nodes.length);

  if (!action) return;
  // Tab keeps its default → focus leaves from the trigger the closed menu hands it back to
  if (action.leave) {
    onClose();
    return;
  }
  event.preventDefault();
  nodes[action.focus].focus();
}

/**
 * One filter axis on a bar: dim axis name + ink value, no colon; the menu checks the chosen value(s).
 * @param kind - 'radio' (one value, a pick closes) | 'checkbox' (several, the menu stays open)
 * @param chosenKeys - keys of the chosen options
 * @param icon - a Lucide name → the glyph form: axis and value in its name and tooltip, the value word drawn only while applied
 */
function FilterTrigger({ axis, value, kind = 'radio', options, chosenKeys, onPick, icon, isApplied = false, className = '' }) {
  const menu = useMenuButton();
  const items = options.map((option) => ({ ...option, isChecked: chosenKeys.includes(option.key) }));

  return <div ref={menu.rootRef} className={`filter-trigger-root ${className}`.trim()}>
    {icon ? <FilterGlyphButton axis={axis} value={value} icon={icon} isApplied={isApplied} triggerProps={menu.triggerProps} />
      : <button type="button" className="filter-trigger" {...menu.triggerProps}>
        <span className="filter-trigger-axis">{axis}</span>
        <span className="filter-trigger-value">{value}</span>
        {/* points at the menu it opens and never turns — aria-expanded and the sunken fill carry the open state */}
        <Icon name="chevD" size={DISCLOSURE_CHEVRON_PX} className="filter-trigger-chevron text-dim" />
      </button>}
    {menu.isOpen && <MenuPanel id={menu.menuId} label={axis} kind={kind} items={items}
      rootRef={menu.rootRef} onPick={onPick} onClose={menu.close} />}
  </div>;
}

// at defaults the glyph alone in its icon square; applied → a word button, the value beside the glyph
function FilterGlyphButton({ axis, value, icon, isApplied, triggerProps }) {
  const name = `${axis}: ${value}`;
  return <button type="button" className={isApplied ? 'btn ghost' : 'btn ghost icon'} aria-label={name} title={name} {...triggerProps}>
    <Icon name={icon} size={16} />{isApplied && <span className="filter-glyph-value">{value}</span>}
  </button>;
}

const RESET_HIDDEN_STYLE = Object.freeze({ visibility: 'hidden' });

/**
 * Filter triggers in one bar; the reset glyph button (design §7.4, named and titled Reset filters) shows only while a filter is applied and holds its slot at defaults.
 * A reset moves focus to the bar's first control — the hidden reset would otherwise drop it to the page.
 */
function FilterBar({ label, isApplied, onReset, children, className = '' }) {
  const barRef = useRef(null);
  const onResetClick = () => {
    onReset();
    barRef.current?.querySelector('[aria-haspopup]')?.focus();
  };

  return <div ref={barRef} role="group" aria-label={label} className={`filter-bar ${className}`.trim()}>
    {children}
    <button type="button" className="btn ghost icon filter-bar-reset" style={isApplied ? undefined : RESET_HIDDEN_STYLE}
      aria-label="Reset filters" title="Reset filters" onClick={onResetClick}><Icon name="filter-x" size={16} /></button>
  </div>;
}

// An action inside a bar or header line: no edge or fill at rest, dim label + optional icon.
function QuietButton({ icon, className = '', children, ...props }) {
  return <button type="button" className={`btn ghost ${className}`.trim()} {...props}>
    {icon && <Icon name={icon} size={14} />}{children}
  </button>;
}

// Navigation to another page or document: ink text + a trailing arrow the accessible name leaves out.
function Link({ href, className = '', children, ...props }) {
  return <a href={href} className={`link ${className}`.trim()} {...props}>
    {children}<span aria-hidden="true" className="link-arrow">→</span>
  </a>;
}

// Free-text filter on a bar: the sunken fill carries the field's focus ring; a <label> fill → a press on the icon or padding focuses the field.
// The list filters as the text changes → a phone's keyboard shows Search on its action key, and the browser offers no earlier entries over the rows.
// The placeholder ends with an ellipsis (design.md §5.3): it names what the field searches and says that typing goes on from there.
const BAR_SEARCH_PLACEHOLDER = 'Search…';

function BarSearch({ label, value, onChange, placeholder = BAR_SEARCH_PLACEHOLDER, className = '' }) {
  return <label className={`bar-search ${className}`.trim()}>
    <Icon name="search" size={14} />
    <input type="search" className="bar-search-field" aria-label={label} value={value} placeholder={placeholder}
      autoComplete="off" spellCheck={false} enterKeyHint="search"
      onChange={(event) => onChange(event.target.value)} />
  </label>;
}

/**
 * The one checkbox: the 16 .ctl-checkbox box, its check or minus mark over it, and its 24 hit area.
 * @param id - the input's id → a `<label for>` elsewhere in the row names it
 * @param isMixed - the DOM's indeterminate state, a property no attribute sets → written by ref; draws the minus
 * @param isInLabel - the caller already draws the enclosing <label> (a whole row) → the hit area is a span, never a nested label
 * @param isRowControl - a control inside a roving row: out of the tab order, reached by the row's arrows
 */
function Checkbox({ id, isChecked = false, isMixed = false, isDisabled = false, isInLabel = false, isRowControl = false, onChange, ariaLabel, describedBy }) {
  const Hit = isInLabel ? 'span' : 'label';
  const setMixed = (input) => { if (input) input.indeterminate = isMixed; };
  return <Hit className="inline-target ctl-checkbox-hit">
    <input ref={setMixed} id={id} type="checkbox" className="ctl-checkbox" checked={isChecked} disabled={isDisabled} onChange={onChange}
      aria-label={ariaLabel} aria-describedby={describedBy} {...(isRowControl ? ROW_CONTROL_PROPS : null)} />
    {(isChecked || isMixed) && <Icon name={isMixed ? 'minus' : 'check'} size={12} stroke={3} className="ctl-checkbox-mark pointer-events-none absolute" />}
  </Hit>;
}

/**
 * Form select with its label above it; extra props (title, aria-describedby) land on the <select>.
 * @param options - { key, label, title? } — `title` = that option's tooltip
 * @param isLabelHidden - a row header already names the field on screen → the label stays for assistive tech only, on no line of its own
 * @param isError - crit edge + aria-invalid; the caller renders the worded message
 * @param children - entry slot under the select (e.g. a custom-value field), inside the same field group
 */
function Select({ id, label, value, options, onChange, isLabelHidden = false, isError = false, className = '', children, ...props }) {
  return <Stack gap="label" className={className}>
    <label htmlFor={id} className={isLabelHidden ? 'sr-only' : 'field-label'}>{label}</label>
    <select id={id} className={`field field-select${isError ? ' is-error' : ''}`} value={value} aria-invalid={isError ? 'true' : undefined}
      onChange={(event) => onChange(event.target.value)} {...props}>
      {options.map((option) => <option key={option.key} value={option.key} title={option.title}>{option.label}</option>)}
    </select>
    {children}
  </Stack>;
}

const STACK_GAPS = Object.freeze(['block', 'label', 'stack', 'list']);
const CLUSTER_GAPS = Object.freeze(['control', 'control-group']);

// Vertical flow spaced by a role name: 'block' | 'label' | 'stack' | 'list'.
function Stack({ gap = 'block', className = '', children }) {
  return <div className={`${getGapClass('stack', STACK_GAPS, gap)} ${className}`.trim()}>{children}</div>;
}

// Wrapping row of controls: 'control' inside a group | 'control-group' between groups.
function Cluster({ gap = 'control', className = '', children }) {
  return <div className={`${getGapClass('cluster', CLUSTER_GAPS, gap)} ${className}`.trim()}>{children}</div>;
}

// a number or an unknown role throws → a screen never spaces by value
function getGapClass(base, gaps, gap) {
  if (!gaps.includes(gap)) throw new Error(`${base}: "${gap}" is not a gap role (${gaps.join(' | ')})`);
  return `${base} ${base}--${gap}`;
}

/**
 * Text a program wrote that a person copies or matches character by character — the one mono use.
 * Kinds: id · hash · path · config key · config pattern · command line or CLI flag · model id · version stamp.
 * Never a number, amount, date, time, count, label, status word, sentence or error line → those stay sans.
 * @param isBlock - multi-line machine text (a patch, a payload) as its own wrapping block
 */
function MachineString({ isBlock = false, className = '', children }) {
  const Tag = isBlock ? 'pre' : 'code';
  return <Tag className={`machine${isBlock ? ' machine--block' : ''} ${className}`.trim()}>{children}</Tag>;
}

/**
 * Agent-written Markdown → headings, paragraphs, lists, tables, quotes, rules, code and document links, built as React elements — never set as HTML.
 * Unlike the document viewer's markdown pipeline: no images, no author links and no HTML, so queue text stays text.
 * @param linkedDocIds - the item's declared document ids; a digit run equal to one becomes a link
 * @param isCompact - the 14 / 22 form inside an order bubble
 * @param canFoldCode - a fence over PROSE_FOLD_LINES shows its head under a disclosure; off → every line, as a decision's text needs
 */
function ProseText({ text, linkedDocIds = [], isCompact = false, canFoldCode = false, className = '' }) {
  const { blocks } = getProseBlocks(text, linkedDocIds);
  const classes = `prose-text${isCompact ? ' prose-text--compact' : ''} ${className}`.trim();
  return <div className={classes}>{blocks.map((block, index) => <ProseBlock key={index} block={block} canFoldCode={canFoldCode} />)}</div>;
}

// every block and table cell takes dir="auto" → a bidi control in one block never reorders its neighbour
function ProseBlock({ block, canFoldCode }) {
  if (block.kind === 'code') return canFoldCode && block.lineCount > PROSE_FOLD_LINES ? <ProseFoldedCode block={block} /> : <pre className="prose-pre" dir="auto">{block.text}</pre>;
  if (block.kind === 'heading') return block.level === 1 ? <h4 dir="auto">{block.inlines.map(renderProseInline)}</h4> : <h5 dir="auto">{block.inlines.map(renderProseInline)}</h5>;
  if (block.kind === 'list') return <ProseList list={block} />;
  if (block.kind === 'table') return <ProseTable table={block} />;
  if (block.kind === 'quote') return <blockquote dir="auto">{renderProseLines(block.lines)}</blockquote>;
  if (block.kind === 'rule') return <hr />;
  return <p dir="auto">{renderProseLines(block.lines)}</p>;
}

// only the frame scrolls sideways, so it is a named, focusable region under the global focus ring
function ProseTable({ table }) {
  const getClass = (index) => PROSE_ALIGN_CLASSES[table.aligns[index]];
  return <div className="prose-table-frame" tabIndex={0} role="region" aria-label={PROSE_TABLE_LABEL}>
    <table className="prose-table">
      <thead><tr>{table.head.map((inlines, index) => <th key={index} scope="col" className={getClass(index)} dir="auto">{inlines.map(renderProseInline)}</th>)}</tr></thead>
      <tbody>{table.rows.map((cells, rowIndex) => <tr key={rowIndex}>
        {cells.map((inlines, index) => <td key={index} className={getClass(index)} dir="auto">{inlines.map(renderProseInline)}</td>)}
      </tr>)}</tbody>
    </table>
  </div>;
}

// the thread's own `Show all N lines` control; open → every line
function ProseFoldedCode({ block }) {
  const [isOpen, setOpen] = useState(false);
  const text = isOpen ? block.text : block.text.split('\n', PROSE_FOLD_LINES).join('\n');
  return <>
    <pre className="prose-pre" dir="auto">{text}</pre>
    <details className="prose-fold" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="group disclosure fs-meta"><DisclosureChevron /><span>{`Show all ${block.lineCount} lines`}</span></summary>
    </details>
  </>;
}

function ProseList({ list }) {
  const items = list.items.map((item, index) => <li key={index} value={list.isOrdered ? item.value : undefined} dir="auto">
    {renderProseLines(item.lines)}
    {item.lists.map((child, childIndex) => <ProseList key={childIndex} list={child} />)}
  </li>);
  return list.isOrdered ? <ol dir="auto">{items}</ol> : <ul dir="auto">{items}</ul>;
}

function renderProseLines(lines) {
  return lines.map((inlines, index) => <React.Fragment key={index}>
    {index > 0 && <br />}{inlines.map(renderProseInline)}
  </React.Fragment>);
}

function renderProseInline(node, index) {
  if (typeof node === 'string') return node;
  if (node.kind === 'code') return <MachineString key={index}>{node.text}</MachineString>;
  if (node.kind === 'link') return <a key={index} className="prose-link" href={`${PROSE_DOC_ROUTE}${node.id}`}>{node.text}</a>;
  return <strong key={index}>{node.children.map(renderProseInline)}</strong>;
}

// every pattern is line-anchored with no nested quantifier; inline scans only move forward → linear in the text
const PROSE_BULLET = /^( *)[-*•] (.*)$/;
const PROSE_NUMBER = /^( *)(\d{1,9})[.)] (.*)$/;
const PROSE_HEADING = /^(#{1,6}) (.*)$/;
const PROSE_HEADING_TOP_MARKS = 2;
const PROSE_QUOTE = /^>(?: (.*))?$/;
const PROSE_RULES = Object.freeze(new Set(['---', '***', '___']));
const PROSE_FENCE = '```';
const PROSE_TABLE_DELIMITER = /^:?-+:?$/;
const PROSE_TABLE_COLUMNS_MAX = 12;
const PROSE_TABLE_LABEL = 'Table, scrolls sideways';
const PROSE_ALIGN_CLASSES = Object.freeze({ start: undefined, center: 'prose-cell--center', end: 'prose-cell--end' });
const PROSE_FOLD_LINES = 20;
const PROSE_NEST_INDENT = 2;
const PROSE_LIST_DEPTH = 3;
const PROSE_STAR = Object.freeze({ kind: 'star' });
const PROSE_DOC_ROUTE = '#clauded-docs?doc=';
const PROSE_DOC_PATH = 'clauded-docs';
const PROSE_DOC_FORMS = Object.freeze(['/', '?doc=']);
const PROSE_DOC_DIGITS_MAX = 9;
// the texts the open sheet and its rows show → a 15 s re-read finds its texts still parsed
const PROSE_PARSED_MAX = 32;
const PROSE_PARSED = new Map();

/**
 * Body-text parser: text → blocks, plus the declared ids the text itself turned into links.
 * Parsed once per text and id list: an equal pair returns the same result, which no caller mutates.
 * @param linkedDocIds - declared ids; only these link as a bare digit run, and only these are returned
 * @returns `linkedIds` — the declared ids linked in either form, in `linkedDocIds` order → the caller lists the rest separately
 */
function getProseBlocks(text, linkedDocIds = []) {
  const key = `${linkedDocIds.join(',')}\n${text ?? ''}`;
  const parsed = PROSE_PARSED.get(key) ?? buildProseBlocks(text, linkedDocIds);
  PROSE_PARSED.delete(key);
  PROSE_PARSED.set(key, parsed);
  if (PROSE_PARSED.size > PROSE_PARSED_MAX) PROSE_PARSED.delete(PROSE_PARSED.keys().next().value);
  return parsed;
}

function buildProseBlocks(text, linkedDocIds) {
  const state = { blocks: [], open: null, item: null, levels: [], declared: new Set(linkedDocIds.map(String)), linked: new Set() };
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  for (let index = 0; index < lines.length; index += 1) index = putProseLine(state, lines, index);
  return { blocks: state.blocks, linkedIds: linkedDocIds.filter((id) => state.linked.has(String(id))) };
}

// returns the index of the last line consumed; block precedence: fence · table · rule · heading · quote · list item · continuation · paragraph
function putProseLine(state, lines, index) {
  const line = lines[index];
  if (line.trimStart().startsWith(PROSE_FENCE)) return putProseFence(state, lines, index);
  const head = getProseTableHead(line, lines[index + 1]);
  if (head) return putProseTable(state, lines, index, head);
  if (line.trim() === '') state.open = null;
  else if (PROSE_RULES.has(line.trim())) putProseBlock(state, { kind: 'rule' }, false);
  else putProseMarked(state, line);
  return index;
}

function putProseMarked(state, line) {
  const heading = PROSE_HEADING.exec(line);
  const quote = heading ? null : PROSE_QUOTE.exec(line);
  const item = heading || quote ? null : getProseItem(line);
  if (heading) putProseBlock(state, { kind: 'heading', level: heading[1].length <= PROSE_HEADING_TOP_MARKS ? 1 : 2, inlines: getProseInlines(heading[2], state) }, false);
  else if (quote) putProseQuote(state, quote[1] ?? '');
  else if (item) putProseItem(state, item);
  else putProseText(state, line);
}

// a quote's lines take inline rules only → a quote never holds a block
function putProseQuote(state, line) {
  const quote = state.open?.kind === 'quote' ? state.open : putProseBlock(state, { kind: 'quote', lines: [] }, true);
  quote.lines.push(getProseInlines(line, state));
}

// a fence with no closing line runs to the end of the text; the opening line's info string is dropped
function putProseFence(state, lines, index) {
  let close = index + 1;
  while (close < lines.length && !lines[close].trimStart().startsWith(PROSE_FENCE)) close += 1;
  const content = lines.slice(index + 1, close);
  putProseBlock(state, { kind: 'code', text: content.join('\n'), lineCount: content.length }, false);
  return Math.min(close, lines.length - 1);
}

// a header line over a delimiter line of as many cells, both holding a bar, at most PROSE_TABLE_COLUMNS_MAX → over the cap stays text
function getProseTableHead(line, next) {
  if (!line.includes('|') || !next?.includes('|')) return null;
  const cells = getProseCells(line);
  const delimiters = getProseCells(next);
  if (cells.length > PROSE_TABLE_COLUMNS_MAX || delimiters.length !== cells.length) return null;
  if (!delimiters.every((cell) => PROSE_TABLE_DELIMITER.test(cell))) return null;
  return { cells, aligns: delimiters.map(getProseAlign) };
}

function getProseAlign(delimiter) {
  if (!delimiter.endsWith(':')) return 'start';
  return delimiter.startsWith(':') ? 'center' : 'end';
}

// body lines run to a blank line or a line with no bar
function putProseTable(state, lines, index, head) {
  const getRow = (cells) => getProseRowCells(cells, head.cells.length).map((cell) => getProseInlines(cell, state));
  const table = putProseBlock(state, { kind: 'table', aligns: head.aligns, head: getRow(head.cells), rows: [] }, false);
  let last = index + 1;
  while (last + 1 < lines.length && lines[last + 1].trim() !== '' && lines[last + 1].includes('|')) {
    last += 1;
    table.rows.push(getRow(getProseCells(lines[last])));
  }
  return last;
}

// a short row ends in empty cells; a long row's extra cells join its last one → no text dropped
function getProseRowCells(cells, count) {
  if (cells.length <= count) return [...cells, ...Array(count - cells.length).fill('')];
  return [...cells.slice(0, count - 1), cells.slice(count - 1).join(' | ')];
}

// cells split on `|` outside code spans, `\|` a literal bar; a bar at either end of the line opens or closes the row
function getProseCells(line) {
  const row = line.trim();
  const cells = [''];
  for (const span of getProseSpans(row)) {
    if (typeof span === 'string') putProseCellText(cells, span);
    else cells[cells.length - 1] += `\`${span.text}\``;
  }
  if (row.startsWith('|')) cells.shift();
  if (cells.length > 1 && cells.at(-1) === '') cells.pop();
  return cells.map((cell) => cell.trim());
}

function putProseCellText(cells, text) {
  text.split('\\|').forEach((piece, index) => {
    if (index > 0) cells[cells.length - 1] += '|';
    piece.split('|').forEach((part, partIndex) => {
      if (partIndex > 0) cells.push('');
      cells[cells.length - 1] += part;
    });
  });
}

function putProseBlock(state, block, isOpen) {
  state.blocks.push(block);
  state.open = isOpen ? block : null;
  state.item = null;
  return block;
}

function getProseItem(line) {
  const bullet = PROSE_BULLET.exec(line);
  if (bullet) return { isOrdered: false, indent: bullet[1].length, value: null, text: bullet[2] };
  const number = PROSE_NUMBER.exec(line);
  if (number) return { isOrdered: true, indent: number[1].length, value: Number.parseInt(number[2], 10), text: number[3] };
  return null;
}

function putProseItem(state, item) {
  const entry = { value: item.value, lines: [getProseInlines(item.text, state)], lists: [] };
  getProseItemList(state, item).items.push(entry);
  state.item = entry;
}

// further indented than the item above → nested under it, to PROSE_LIST_DEPTH; shallower → the level whose indent it reaches
function getProseItemList(state, item) {
  const levels = state.open?.kind === 'list' ? state.levels : [];
  const top = levels.at(-1);
  if (!top) return putProseTopList(state, item);
  if (item.indent > top.indent && levels.length < PROSE_LIST_DEPTH) {
    const list = getProseChildList(top.list.items.at(-1).lists, item.isOrdered);
    levels.push({ indent: item.indent, list });
    return list;
  }
  while (levels.length > 1 && levels.at(-2).indent >= item.indent) levels.pop();
  const level = levels.at(-1);
  if (level.list.isOrdered === item.isOrdered) return level.list;
  if (levels.length === 1) return putProseTopList(state, item);
  level.list = getProseChildList(levels.at(-2).list.items.at(-1).lists, item.isOrdered);
  return level.list;
}

function putProseTopList(state, item) {
  const list = putProseBlock(state, { kind: 'list', isOrdered: item.isOrdered, items: [] }, true);
  state.levels = [{ indent: item.indent, list }];
  return list;
}

function getProseChildList(lists, isOrdered) {
  const last = lists.at(-1);
  if (last?.isOrdered === isOrdered) return last;
  const list = { kind: 'list', isOrdered, items: [] };
  lists.push(list);
  return list;
}

// an indented line after an item continues it; any other line joins the open paragraph or starts one
function putProseText(state, line) {
  if (state.open?.kind === 'list' && line.startsWith(' '.repeat(PROSE_NEST_INDENT))) {
    state.item.lines.push(getProseInlines(line.trimStart(), state));
    return;
  }
  const paragraph = state.open?.kind === 'paragraph' ? state.open : putProseBlock(state, { kind: 'paragraph', lines: [] }, true);
  paragraph.lines.push(getProseInlines(line, state));
}

// code spans first (opaque), then link and image syntax, then `**` pairs over the rest, then document links inside text — an unpaired marker stays literal
function getProseInlines(line, state) {
  const tokens = getProseSpans(line).flatMap(getProseMdLinkTokens).flatMap(getProseStarTokens);
  let starsLeft = tokens.filter((token) => token === PROSE_STAR).length;
  const nodes = [];
  let strong = null;
  for (const token of tokens) {
    if (token !== PROSE_STAR) {
      putProseToken(strong ? strong.children : nodes, token, state);
      continue;
    }
    starsLeft -= 1;
    if (strong) {
      nodes.push(strong.children.length ? strong : '****');
      strong = null;
    } else if (starsLeft > 0) strong = { kind: 'strong', children: [] };
    else nodes.push('**');
  }
  return nodes;
}

// text strings and `{ kind: 'code' }` spans; an empty or unclosed backtick pair stays literal
function getProseSpans(line) {
  const spans = [];
  let start = 0;
  let open = line.indexOf('`');
  while (open !== -1) {
    const close = line.indexOf('`', open + 1);
    if (close === -1) break;
    if (close > open + 1) {
      spans.push(line.slice(start, open), { kind: 'code', text: line.slice(open + 1, close) });
      start = close + 1;
    }
    open = line.indexOf('`', close + 1);
  }
  spans.push(line.slice(start));
  return spans.filter((span) => span !== '');
}

// `[label](target)` and `![label](target)` → one token; every scan moves forward past the last match → linear
function getProseMdLinkTokens(span) {
  if (typeof span !== 'string') return [span];
  const tokens = [];
  let start = 0;
  let open = span.indexOf('[');
  while (open !== -1) {
    const middle = span.indexOf('](', open + 1);
    const close = middle === -1 ? -1 : span.indexOf(')', middle + 2);
    if (close === -1) break;
    const labelStart = span.lastIndexOf('[', middle);
    const markStart = labelStart > start && span[labelStart - 1] === '!' ? labelStart - 1 : labelStart;
    tokens.push(span.slice(start, markStart), { kind: 'mdLink', label: span.slice(labelStart + 1, middle), target: span.slice(middle + 2, close) });
    start = close + 1;
    open = span.indexOf('[', start);
  }
  tokens.push(span.slice(start));
  return tokens.filter((token) => token !== '');
}

function getProseStarTokens(span) {
  if (typeof span !== 'string') return [span];
  return span.split('**').flatMap((piece, index) => (index === 0 ? [piece] : [PROSE_STAR, piece])).filter((token) => token !== '');
}

function putProseToken(nodes, token, state) {
  if (typeof token === 'string') putProseLinks(nodes, token, state);
  else if (token.kind === 'mdLink') putProseMdLink(nodes, token, state);
  else nodes.push(token);
}

// `label (target)`: the label never becomes a link's words; only a document address inside the target links
function putProseMdLink(nodes, token, state) {
  nodes.push(token.label ? `${token.label} (` : '(');
  putProseLinks(nodes, token.target, state);
  nodes.push(')');
}

function putProseLinks(nodes, text, state) {
  let literalStart = 0;
  let index = 0;
  while (index < text.length) {
    const ref = getProseRef(text, index, state);
    if (!ref) {
      index += 1;
      continue;
    }
    if (ref.isLink) {
      if (ref.start > literalStart) nodes.push(text.slice(literalStart, ref.start));
      nodes.push(getProseLink(text.slice(ref.start, ref.end), state));
      literalStart = ref.end;
    }
    index = ref.end;
  }
  if (text.length > literalStart) nodes.push(text.slice(literalStart));
}

// the one generated href value: a digit run re-serialized as an integer
function getProseLink(digits, state) {
  const id = String(Number.parseInt(digits, 10));
  state.linked.add(id);
  return { kind: 'link', text: digits, id };
}

// a whole digit run is consumed at once, linked or not → no position is scanned twice
function getProseRef(text, index, state) {
  if (text.startsWith(PROSE_DOC_PATH, index)) return getProseAddressRef(text, index);
  if (!isProseDigit(text[index])) return null;
  const end = getProseDigitEnd(text, index);
  const isLink = end - index <= PROSE_DOC_DIGITS_MAX && state.declared.has(text.slice(index, end)) && !isProseLatin(text[index - 1]) && !isProseLatin(text[end]);
  return { start: index, end, isLink };
}

function getProseAddressRef(text, index) {
  if (isProseLatin(text[index - 1])) return null;
  const formStart = index + PROSE_DOC_PATH.length;
  const form = PROSE_DOC_FORMS.find((candidate) => text.startsWith(candidate, formStart));
  if (!form) return null;
  const start = formStart + form.length;
  const end = getProseDigitEnd(text, start);
  return end > start && end - start <= PROSE_DOC_DIGITS_MAX ? { start, end, isLink: true } : null;
}

function getProseDigitEnd(text, index) {
  let end = index;
  while (isProseDigit(text[end])) end += 1;
  return end;
}

function isProseDigit(char) {
  return char !== undefined && char >= '0' && char <= '9';
}

function isProseLatin(char) {
  return char !== undefined && /[A-Za-z]/.test(char);
}

/**
 * Pagination bar: the row range left, Previous · current page · Next right, the two steps glyph buttons (design §7.4) named and titled with their words; nothing renders for an empty result.
 * An end step stays focusable (aria-disabled + click guard) → pressing Next onto the last page never drops focus to the body.
 * @param page - 0-based page index; caller clamps its own held page to `ceil(total / pageSize) - 1` when total shrinks → the rows it slices match the range shown
 * @param total - matched row count
 */
function Pagination({ page, pageSize, total, onPageChange, label = 'Pages', className = '' }) {
  if (!(total > 0)) return null;
  const pageCount = Math.ceil(total / pageSize);
  const current = Math.min(page, pageCount - 1); // a total that shrank under a held page → read the last page, never a start past the end
  const last = Math.min((current + 1) * pageSize, total);
  const hasPrev = current > 0;
  const hasNext = last < total;
  const getStepHandler = (isEnabled, next) => () => { if (isEnabled) onPageChange(next); };

  return <nav className={`pagination ${className}`.trim()} aria-label={label}>
    <span className="pagination-range">{`${formatInt(current * pageSize + 1)}–${formatInt(last)} of ${formatInt(total)}`}</span>
    <div className="pagination-steps">
      <button type="button" className="btn ghost icon" aria-label="Previous page" title="Previous page" aria-disabled={hasPrev ? undefined : 'true'}
        onClick={getStepHandler(hasPrev, current - 1)}><Icon name="chevron-left" size={16} /></button>
      <span className="pagination-current" aria-current="page"><span className="sr-only">Page </span>{current + 1}<span className="sr-only">{` of ${pageCount}`}</span></span>
      <button type="button" className="btn ghost icon" aria-label="Next page" title="Next page" aria-disabled={hasNext ? undefined : 'true'}
        onClick={getStepHandler(hasNext, current + 1)}><Icon name="chevron-right" size={16} /></button>
    </div>
  </nav>;
}

// ----- View state in the address ---------------------------------------------
// A screen's filters, search text, sort, tab and page live in the query part of the hash: `#outcomes?q=timeout&result=fail&page=3`.
// A screen declares them once — `{ screen: 'outcomes', keys: { page: { kind: 'int', min: 1, max: 9999, fallback: 1 }, … } }` — and
// reads, writes and watches through the four functions below (design.md §12.13).
//   kind 'choice' → one of `values` (matched as text, returned as declared) · 'int' → digits within min…max · 'text' → what the person typed.
const VIEW_TEXT_MAX_LENGTH = 200;

function getWindowHash() {
  return typeof window.location?.hash === 'string' ? window.location.hash : '';
}

// '+' reads as a space → links written by URLSearchParams keep working; a part that does not decode reads as absent
function getDecodedPart(text) {
  try {
    return decodeURIComponent(text.replace(/\+/g, ' '));
  } catch (_error) {
    return null;
  }
}

// `#screen?key=value&…` → the screen id and the decoded pairs in address order
function getHashParts(hash) {
  const raw = String(hash ?? '').replace(/^#/, '');
  const queryIndex = raw.indexOf('?');
  if (queryIndex < 0) return { screen: raw, pairs: [] };

  const pairs = [];
  for (const part of raw.slice(queryIndex + 1).split('&')) {
    const equalsIndex = part.indexOf('=');
    const key = getDecodedPart(equalsIndex < 0 ? part : part.slice(0, equalsIndex));
    const value = equalsIndex < 0 ? '' : getDecodedPart(part.slice(equalsIndex + 1));
    if (key && value !== null) pairs.push([key, value]);
  }
  return { screen: raw.slice(0, queryIndex), pairs };
}

// address text → the key's value, undefined when the text is not one the key accepts
function getViewValue(rule, raw) {
  if (rule.kind === 'choice') return rule.values.find((value) => String(value) === raw);
  if (rule.kind === 'int') {
    const number = /^\d{1,15}$/.test(raw) ? Number(raw) : NaN;
    return number >= rule.min && number <= rule.max ? number : undefined;
  }
  return raw.length <= (rule.maxLength ?? VIEW_TEXT_MAX_LENGTH) ? raw : undefined;
}

/**
 * The view state the address names: every declared key, its fallback where the address has no accepted value for it.
 * Another screen's address, an unknown key and an unaccepted value all read as the fallback; nothing here throws.
 */
function getViewState(view, hash = getWindowHash()) {
  const { screen, pairs } = getHashParts(hash);
  const state = {};
  for (const [key, rule] of Object.entries(view.keys)) {
    const pair = screen === view.screen ? pairs.find(([name]) => name === key) : undefined;
    state[key] = (pair && getViewValue(rule, pair[1])) ?? rule.fallback;
  }
  return state;
}

/**
 * The address for a view state: the declared keys in declared order, a fallback left out → an untouched screen stays a bare `#screen`.
 * Keys this view does not declare (a record id another reader of the same screen owns) keep their place ahead of the declared ones.
 */
function getViewHash(view, state, hash = getWindowHash()) {
  const { screen, pairs } = getHashParts(hash);
  const kept = screen === view.screen ? pairs.filter(([key]) => !Object.hasOwn(view.keys, key)) : [];
  const own = [];
  for (const [key, rule] of Object.entries(view.keys)) {
    const value = getViewValue(rule, String(state[key] ?? ''));
    if (value !== undefined && value !== rule.fallback) own.push([key, String(value)]);
  }
  const query = [...kept, ...own].map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&');
  return query ? `#${view.screen}?${query}` : `#${view.screen}`;
}

/**
 * Writes a view state into the address by replacing the current history entry — typing, picking and paging add no entry of their own.
 * A write from a screen the address no longer names is dropped → a late write never puts one screen's query on another.
 */
function setViewState(view, state) {
  const hash = getWindowHash();
  if (getHashParts(hash).screen !== view.screen) return;

  const next = getViewHash(view, state, hash);
  if (next === hash) return;
  try {
    window.history.replaceState(null, '', next);
  } catch (_error) {
    // the browser refused the write (rate limit, sandboxed frame) → the screen keeps working, only the address lags
  }
}

/**
 * Back, Forward and a hand-edited address → `onState` receives the view state the address now names, while it names this screen.
 * @returns the function that stops watching (an effect's cleanup)
 */
function watchViewState(view, onState) {
  if (typeof window.addEventListener !== 'function') return () => {};

  const onHashChange = () => {
    if (getHashParts(getWindowHash()).screen === view.screen) onState(getViewState(view));
  };
  window.addEventListener('hashchange', onHashChange);
  return () => window.removeEventListener('hashchange', onHashChange);
}

const BLANK_FIELD_TEXT = new Set(['', '—', '-', 'unknown', 'n/a', 'null', 'undefined']);

// placeholder text counts as empty → the field is hidden instead of printing "unknown"
function hasFieldValue(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === 'number') return !Number.isNaN(value);
  if (typeof value !== 'string') return true;
  return !BLANK_FIELD_TEXT.has(value.trim().toLowerCase());
}

const MODEL_FAMILIES = new Set(['opus', 'sonnet', 'haiku', 'fable', 'mythos']);
// minor is 1-2 digits, a trailing date segment 3+ → a dated id never reads its date as the minor
const MODEL_ID_PATTERN = /^(?:claude-)?([a-z]+)(?:-(\d+)(?:[-.](\d{1,2}))?)?(?:-\d{3,})?$/i;

function getModelDisplayName(id) {
  const match = id.match(MODEL_ID_PATTERN);
  if (!match || !MODEL_FAMILIES.has(match[1].toLowerCase())) return id;
  const [, family, major, minor] = match;
  const version = major ? ` ${major}${minor ? `.${minor}` : ''}` : '';
  return `${family.charAt(0).toUpperCase()}${family.slice(1).toLowerCase()}${version}`;
}

// snake/kebab machine key → sentence-case words; casing inside the key is kept (acronyms survive)
function getKeyWords(key) {
  const words = key.replace(/[-_]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const DISPLAY_NAME_FORMATTERS = { model: getModelDisplayName, pattern: getKeyWords, edge: getKeyWords };

/**
 * One display-name map for machine labels shown on screen (model id, pattern key, edge type).
 * null for an empty or placeholder value → the caller hides the field; an unknown kind passes the value through.
 */
function getDisplayName(kind, value) {
  if (!hasFieldValue(value)) return null;
  const text = String(value).trim();
  const format = DISPLAY_NAME_FORMATTERS[kind];
  return format ? format(text) : text;
}

// One drawer fact as a one-pair dl (valid without a caller's dl wrapper); an empty or placeholder value renders nothing.
// isStacked → label above value on the start edge, for a prose value (a description) that would wrap ragged on the right.
function DetailField({ label, value, mono = false, isStacked = false }) {
  if (!hasFieldValue(value)) return null;
  return <dl className={isStacked ? 'detail-fact detail-fact--stacked' : 'detail-fact'}>
    <dt className="detail-fact-label">{label}</dt>
    <dd className="detail-fact-value">{mono ? <MachineString>{value}</MachineString> : value}</dd>
  </dl>;
}

/**
 * Page title row: the h1 (callers pass the nav label), then the right-anchored cluster.
 * Cluster, left → right: actions · 24 · freshness · range · refresh, gap 12 — Refresh is always right-most.
 * @param freshness - the status group: the FreshnessStamp and any status token read beside it
 * @param range - the time-range control · @param refresh - the RefreshButton
 * @param actions - optional page actions, set apart from the status group
 * @param back - back link of a detail page, before the h1 · @param status - the record's status pill, after the h1
 * @param primary - the page's one primary button, right-most
 */
// O5 one line box: back · h1 · status left, the cluster right; no sub-line (a caller's `sub` renders nothing)
function PageHeader({ title, back, status, actions, freshness, range, refresh, primary }) {
  const hasStatus = Boolean(freshness || range || refresh);
  const hasCluster = Boolean(actions || hasStatus || primary);
  return <div className="page-head">
    <div className="page-head-lead">
      {back}
      <h1 className="page-head-title fs-display font-semibold">{title}</h1>
      {status}
    </div>
    {hasCluster && <div className="page-head-cluster">
      {actions && <div className="page-head-group">{actions}</div>}
      {hasStatus && <div className="page-head-group">{freshness}{range}{refresh}</div>}
      {primary}
    </div>}
  </div>;
}

// hover-tooltip title guard SoT — only strings pass through as title; non-strings become undefined (keeps objects/elements from leaking into title).
const titleOf = (v) => (typeof v === 'string' ? v : undefined);

// Text utilities shared with other screens such as cost.jsx
function stripHtmlTags(input) {
  if (!input) return '';
  return String(input)
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

// ISO timestamp → "5m ago" / "in 5m" relative time — falsy/unparseable input is '—' (blocks a NaN label)
function formatRelativeTime(iso, now = Date.now()) {
  if (!iso) return '—';
  const target = new Date(iso).getTime();
  if (!Number.isFinite(target)) return '—';
  const diffSec = Math.round((target - now) / 1000);
  const abs = Math.abs(diffSec);
  const past = diffSec <= 0; // sub-second past rounds to -0 → must still read "ago"
  let label;
  if (abs < 60)         label = `${abs}s`;
  else if (abs < 3600)  label = `${Math.round(abs / 60)}m`;
  else if (abs < 86400) label = `${Math.round(abs / 3600)}h`;
  else                  label = `${Math.round(abs / 86400)}d`;
  return past ? `${label} ago` : `in ${label}`;
}

// The API provides UTC ISO (Z) → the display tz is the server's (config [meta].timezone) — independent of the browser's
// local tz. The server sends it twice: with the shell document (the ga_zone cookie, src/server/display-zone.ts), so the
// first render is already in it, and as /api/health timezone, which seeds it again on every read.
// Default UTC = what every time reads when the shell brought no valid zone and until a health read brings one (the same
// last resort as the server's timezone.ts). A page that starts on the default mounts again when the zone arrives,
// unless it holds unsaved input (app.jsx → displayTimezone).
// formatKst* convert to DISPLAY_TIMEZONE, whatever their names say.
function readShellZone() {
  try {
    const sent = /(?:^|;\s*)ga_zone=([^;]*)/.exec(document.cookie ?? '');
    if (!sent) return null;
    const tz = decodeURIComponent(sent[1]);
    // the Intl constructor throwing is the validity check, as in setDisplayTimezone
    new Intl.DateTimeFormat('ko-KR', { timeZone: tz });
    return tz;
  } catch (_e) {
    // no document, a mangled value or an unknown zone → the default
    return null;
  }
}

let DISPLAY_TIMEZONE = readShellZone() ?? 'UTC';

// Seeded at boot from the server response timezone. An invalid IANA name → default kept
// (the Intl constructor throwing is the validity check — keeps a wrong tz from breaking every screen's formatters).
function setDisplayTimezone(tz) {
  if (!tz) return;
  try {
    new Intl.DateTimeFormat('ko-KR', { timeZone: tz });
    DISPLAY_TIMEZONE = tz;
  } catch (_e) {
    // ignored — keeping the default tz is the intended fallback
  }
}

function getDisplayTimezone() { return DISPLAY_TIMEZONE; }

/**
 * Display tz abbreviation label — Asia/Seoul is pinned to the conventional 'KST' (Intl en-US returns 'GMT+9'); otherwise the Intl short name (EDT/GMT+N etc.).
 * @param at - the moment the label stands beside: a daylight-saving zone has two names; none → now
 */
function tzShortLabel(at = new Date()) {
  if (DISPLAY_TIMEZONE === 'Asia/Seoul') return 'KST';
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: DISPLAY_TIMEZONE, timeZoneName: 'short' })
      .formatToParts(at);
    return parts.find((p) => p.type === 'timeZoneName')?.value || DISPLAY_TIMEZONE;
  } catch (_e) {
    return DISPLAY_TIMEZONE;
  }
}

// Uses formatToParts — assembles the MM-DD HH:mm layout directly, independent of locale string quirks
function kstParts(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat('ko-KR', {
    timeZone: DISPLAY_TIMEZONE,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(date);
  const pick = (type) => parts.find((p) => p.type === type)?.value ?? '';
  // corrects environments where hour12:false gives midnight as '24' → '00'
  const hour = pick('hour') === '24' ? '00' : pick('hour');
  return { year: pick('year'), month: pick('month'), day: pick('day'), hour, minute: pick('minute'), second: pick('second') };
}

// UTC ISO → "MM-DD HH:mm" (display tz)
function formatKstDateTime(iso) {
  const p = kstParts(iso);
  if (!p) return iso || '—';
  return `${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

const DAY_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// UTC ISO → "MM-DD" (display tz) · a bare YYYY-MM-DD day key is already a display-zone day → no zone shift
function formatKstDay(iso) {
  if (DAY_KEY_PATTERN.test(String(iso))) return String(iso).slice(5);
  const p = kstParts(iso);
  if (!p) return iso || '—';
  return `${p.month}-${p.day}`;
}

// UTC ISO → "HH:mm" (display tz)
function formatKstTime(iso) {
  const p = kstParts(iso);
  if (!p) return iso || '—';
  return `${p.hour}:${p.minute}`;
}

// UTC ISO → "YYYY-MM-DD" (display tz)
function formatKstDate(iso) {
  const p = kstParts(iso);
  if (!p) return iso || '—';
  return `${p.year}-${p.month}-${p.day}`;
}

/** A time on the day of `dayIso` → "HH:mm"; on another day → `formatOtherDay`'s form of it. */
function formatKstTimeOnDay(iso, dayIso, formatOtherDay) {
  return formatKstDate(iso) === formatKstDate(dayIso) ? formatKstTime(iso) : formatOtherDay(iso);
}

// UTC ISO → "YYYY-MM-DD HH:mm:ss <tz abbreviation>" — for hover/title detail
function formatKstFull(iso) {
  const p = kstParts(iso);
  if (!p) return iso || '—';
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second} ${tzShortLabel(new Date(iso))}`;
}

/**
 * Server-anchored period → "MM-DD – MM-DD", never re-derived from the browser clock.
 * A plain string, so a title, an aria-label and the clipboard read it as is; render it whole through DateRange.
 * @param period - { period_start, period_end } as YYYY-MM-DD; period_end is exclusive → the last day shown is the day before it
 */
function formatDayRange({ period_start: start, period_end: end }) {
  return `${String(start).slice(5, 10)} – ${getDayBefore(end).slice(5, 10)}`;
}

const DAY_MS = 24 * 60 * 60 * 1000;

// YYYY-MM-DD → the calendar's day before, counted in UTC: a display-zone day the clocks change in is 23 or 25 hours long
function getDayBefore(day) {
  return new Date(Date.parse(`${day}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);
}

/** One unbreakable token (a date, a range, a clock time, a number with a spaced unit) → the line wraps around it, never inside it. */
function NoWrap({ children, className = '' }) {
  return <span className={`whitespace-nowrap ${className}`.trim()}>{children}</span>;
}

// a day count or day range + its unit — the number + unit token the sentence wraps around, in three forms:
// spaced ("30 days", "1 day", "3–7 days"), dashed compound ("7-day", "30-day", "3–7-day") and qualified noun ("28 cycle days")
const DAY_TOKEN_RE = /\d[\d,]*(?:\s*[–-]\s*\d[\d,]*)?(?:\s+cycle)?(?:\s+|-)days?\b/g;

// one string → its parts, each day token in its own NoWrap; keyed by the part's place and the token's offset
function getDayTokenParts(text, place) {
  const parts = [];
  let at = 0;
  for (const m of text.matchAll(DAY_TOKEN_RE)) {
    if (m.index > at) parts.push(text.slice(at, m.index));
    parts.push(<NoWrap key={`${place}:${m.index}`}>{m[0]}</NoWrap>);
    at = m.index + m[0].length;
  }
  if (at < text.length) parts.push(text.slice(at));
  return parts;
}

const isFragmentPart = (part) => part !== null && typeof part === 'object' && part.type === React.Fragment;

// children → their parts: a string splits around its day tokens, a Fragment is stepped into (a caller-composed title
// such as `<>{title} <Badge/></>` keeps its literal's tokens whole), any other part is left to its own author
function getDayTokenNodes(children, place) {
  return [children].flat(Infinity).flatMap((part, at) => {
    const key = `${place}${at}`;
    if (typeof part === 'string') return getDayTokenParts(part, key);
    if (!isFragmentPart(part)) return [part];
    return [React.createElement(React.Fragment, { key }, ...getDayTokenNodes(part.props.children, `${key}.`))];
  });
}

/**
 * A plain sentence with every day-count token kept whole in its own NoWrap, all in one inline span; text content stays the sentence.
 * @param children - the sentence; a list of children (nested lists too) and a Fragment (nested too) are read part by part,
 *   and any other non-string part (an element, null) renders as is
 */
function DayTokens({ children }) {
  const parts = getDayTokenNodes(children, '');
  if (parts.length <= 1) return parts[0] ?? null;
  // one inline span, not a Fragment → in a flex parent with a gap the sentence stays one item instead of one per part;
  // spread, not a list → a caller's own unkeyed element part needs no key
  return React.createElement('span', null, ...parts);
}

/**
 * A range token kept whole, alone or inside its sentence; the sentence stays a plain string and wraps around the token.
 * Text content equals the sentence, so no invisible character ever enters the copy.
 * @param range - the unbreakable token: a formatDayRange period ("09-23 – 09-29") or a day span ("30 days")
 * @param children - the plain-string sentence carrying it (e.g. a tile trend); absent → the token alone; a sentence without the token renders as is
 */
function DateRange({ range, children = range }) {
  const text = children ?? '';
  const at = range && typeof text === 'string' ? text.lastIndexOf(range) : -1;
  if (at < 0) return text;
  return <>{text.slice(0, at)}<NoWrap>{range}</NoWrap>{text.slice(at + range.length)}</>;
}

/**
 * Per-region fetch state, stale-while-revalidate. `status` says what is showable
 * ('loading' | 'ready' | 'error'), `busy` says a request is in flight, `error` may sit beside held data.
 * `pendingRequest` is the one request whose answer may land, matched by identity — a same-key
 * re-request (Refresh, poll, StrictMode re-run) aborting its older twin must not drop the live answer.
 */
const INITIAL_REGION_STATE = Object.freeze({
  status: 'loading', data: null, error: null, busy: true, key: null, pendingKey: null, pendingRequest: null,
});

/**
 * Starts a request for `key`; held data stays on screen until the answer settles.
 * With no data held the region takes its key as the read starts → a failure stands while the same key is read again, never under another key.
 * @param key - names what is asked for (window, filter, agent), so a Retry repeats it — never a counter that moves with each read
 * @param request - fresh object per request (e.g. its AbortController), passed back to settle it
 * @throws TypeError when `request` carries no object identity — a reused key cannot tell twins apart
 */
function putRegionRequest(state, key, request) {
  const hasIdentity = request !== null && (typeof request === 'object' || typeof request === 'function');
  if (!hasIdentity) throw new TypeError('putRegionRequest: request must be a fresh object per request (e.g. an AbortController)');

  const started = { ...state, busy: true, pendingKey: key, pendingRequest: request };
  if (state.data != null) return { ...started, status: 'ready' };
  return { ...started, status: 'loading', key, error: state.key === key ? state.error : null };
}

/** putRegionRequest for a region whose data, too, never stands under another key. */
function putRegionKeyRequest(state, key, request) {
  return putRegionRequest(state.key === key ? state : INITIAL_REGION_STATE, key, request);
}

/**
 * Lands the answer for `request` unless a newer request superseded it.
 * @param merge - optional (prevData, nextData) → data, e.g. load-more append or keeping a dirty edit buffer
 */
function putRegionData(state, request, data, merge) {
  if (!Object.is(request, state.pendingRequest)) return state;
  const nextData = merge ? merge(state.data, data) : data;
  return { status: 'ready', data: nextData, error: null, busy: false, key: state.pendingKey, pendingKey: null, pendingRequest: null };
}

/** Records a failure for `request` without discarding held data; an abort only ends the busy state. */
function putRegionFailure(state, request, err) {
  if (!Object.is(request, state.pendingRequest)) return state;
  const settled = { ...state, busy: false, pendingKey: null, pendingRequest: null };
  if (err && err.name === 'AbortError') return settled;

  const error = err && err.message ? err.message : String(err);
  return { ...settled, status: state.data != null ? 'ready' : 'error', error };
}

const FRESHNESS_STALE_MS = 5 * 60_000;
const FRESHNESS_TICK_MS = 30_000;

// glyph carries the tone, text stays neutral → state survives without colour
// a refresh borrows the tone of the state it settles to → its entry carries the word only
const FRESHNESS_META = {
  refreshing: { word: 'Refreshing' },
  'not-read': { tone: 'crit', word: 'Not read' },
  partial:    { tone: 'warn', word: 'Partial' },
  stale:      { tone: 'warn', word: 'Stale' },
  fresh:      { tone: 'ok', word: 'Fresh' },
};

/**
 * Busy, failed and data-holding tallies over region states (INITIAL_REGION_STATE shape) — one input for the stamp, the verdict and the Refresh atom.
 * A region holds data while its status is 'ready', a failed refresh over held data included.
 */
function getRegionSummary(regions) {
  const list = Array.isArray(regions) ? regions.filter(Boolean) : [];
  const held = list.filter((region) => region.status === 'ready');
  return {
    isBusy: list.some((region) => region.busy === true),
    failedCount: list.filter((region) => region.error != null).length,
    regionCount: list.length,
    heldCount: held.length,
    heldFailedCount: held.filter((region) => region.error != null).length,
  };
}

/** Region states with every in-flight bit cleared → the state the page settles to once its reads land. */
function getSettledRegions(regions) {
  return Array.isArray(regions) ? regions.filter(Boolean).map((region) => ({ ...region, busy: false })) : regions;
}

/**
 * Freshness of the last successful read — Fresh only when nothing is in flight or failed.
 * Callers pass only successful-read times as `at`, so a failed read never advances the stamp.
 * @param regions - optional region states; any busy region → refreshing, some failed → partial, all failed → stale
 */
function getFreshnessState({ at, loading = false, failed = false, regions, staleAfterMs = FRESHNESS_STALE_MS, now = Date.now() }) {
  const { isBusy, failedCount, regionCount } = getRegionSummary(regions);
  const readMs = at ? new Date(at).getTime() : NaN;
  const isInFlight = loading || isBusy;

  if (!Number.isFinite(readMs)) return isInFlight ? 'loading' : 'not-read';
  if (isInFlight) return 'refreshing';
  if (failedCount > 0 && failedCount < regionCount) return 'partial';
  if (failed || failedCount > 0 || now - readMs > staleAfterMs) return 'stale';
  return 'fresh';
}

/**
 * Page verdict over the getFreshnessState inputs → { state, tone, label, note, isBusy } for a screen's status word and all-clear lines.
 * Unread → neutral "No signal" · stale/partial → "Last known", ok drops to neutral, warn/crit kept · refreshing → the settled verdict, busy.
 * @param tone - tone the page derives from its data
 * @param label - page word for that tone; defaults to the tone's canonical word
 */
function getFreshnessVerdict({ tone = 'neutral', label, at, loading = false, failed = false, regions, staleAfterMs = FRESHNESS_STALE_MS, now = Date.now() }) {
  const state = getFreshnessState({ at, loading, failed, regions, staleAfterMs, now });
  const settledRegions = getSettledRegions(regions);
  const settled = getFreshnessState({ at, failed, regions: settledRegions, staleAfterMs, now });
  const isBusy = state === 'loading' || state === 'refreshing';
  const pageLabel = label || VERDICT_TONE_LABEL[tone] || VERDICT_TONE_LABEL.neutral;

  const { failedCount, regionCount, heldCount } = getRegionSummary(settledRegions);

  if (settled === 'not-read') {
    // a region already on screen makes a page-wide unread note false
    const note = heldCount > 0 ? null : getUnreadNote({ isBusy, failed, failedCount, regionCount });
    return { state, tone: 'neutral', label: VERDICT_TONE_LABEL.neutral, note, isBusy };
  }
  if (settled === 'fresh') return { state, tone, label: pageLabel, note: null, isBusy };

  const isAlarm = tone === 'warn' || tone === 'crit';
  const ageNote = `Read ${getReadAge(at, now)}`;
  const note = settled === 'partial' ? `${ageNote} · ${failedCount} of ${regionCount} sources failed` : ageNote;
  return { state, tone: isAlarm ? tone : 'neutral', label: isAlarm ? `${LAST_KNOWN_TEXT}: ${pageLabel}` : LAST_KNOWN_TEXT, note, isBusy };
}

// a tried-and-failed first read must never read as one that was never tried; some sources failed → the failed share, no age
function getUnreadNote({ isBusy, failed, failedCount, regionCount }) {
  if (isBusy) return 'Checking the first read…';
  if (!failed && failedCount > 0 && failedCount < regionCount) return `${failedCount} of ${regionCount} failed`;
  return failed || failedCount > 0 ? 'First read failed' : 'Nothing has been read yet.';
}

// a read's age in a stamp or note — under a minute reads "just now", never "0s ago"
function getReadAge(at, now = Date.now()) {
  const ageSec = Math.round((now - new Date(at).getTime()) / 1000);
  return ageSec >= 0 && ageSec < 60 ? 'just now' : formatRelativeTime(at, now);
}

/** Re-renders the caller every FRESHNESS_TICK_MS while enabled → age-based staleness holds on screens that never poll. */
function useFreshnessTick(isEnabled) {
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!isEnabled) return undefined;
    const intervalId = setInterval(() => setTick((t) => t + 1), FRESHNESS_TICK_MS);
    return () => clearInterval(intervalId);
  }, [isEnabled]);
}

// shell ↔ page bridge — app.jsx registers its harness reader
const shellBridge = { readHarness: null };

/** Shell side: registers its coalesced harness read; call with no argument to detach. */
function setShellBridge({ readHarness = null } = {}) {
  shellBridge.readHarness = readHarness;
}

/** One shell harness re-read, joined to any read already in flight; never rejects (every source settles). */
function getHarnessRead() {
  return Promise.resolve(shellBridge.readHarness?.());
}

// A screen narrower than BELOW_PX (a phone in portrait) lays every route out at the device width; pinch zoom stays
// (WCAG 1.4.4) and the keyboard shrinks the page. The shell writes the declaration (app.jsx → setViewport), and a
// screen that draws differently on a phone reads the same width.
const PHONE_LAYOUT = {
  BELOW_PX: 640,
  VIEWPORT: "width=device-width, initial-scale=1, interactive-widget=resizes-content",
};

/**
 * The phone viewport declaration on this screen, for every route; null keeps the shell's own (index.html).
 * @param screen - `window.screen`: the device width in the current orientation, never the layout width (always 1280 under the shell's tag)
 */
function getPhoneViewport(screen) {
  return screen?.width < PHONE_LAYOUT.BELOW_PX ? PHONE_LAYOUT.VIEWPORT : null;
}

// remote device page (remote listener only) — the device routes and the header its gate checks on every mutation
const REMOTE_PAGE = {
  SESSION_URL: "/api/remote/session",
  LOGOUT_URL: "/api/remote/logout",
  OFF_URL: "/api/remote/off",
  SIGN_IN_URL: "/sign-in.html",
  CSRF_HEADER: "x-csrf-token",
};
const MUTATION_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
// the remote page's session read, joined by every mutation and the shell banner; null on the loopback page
let remoteSession = null;

/** TLS is remote-only → an https page is the remote listener; the Mac's loopback page is plain http. */
function isRemotePage(location = window.location) {
  return location.protocol === "https:";
}

/**
 * Remote page only: wraps the window's fetch so every same-origin mutation carries the device's CSRF value → no screen sends it itself.
 * The value is read once from the session route; a failed read sends no mutation and is retried by the next one.
 * Every same-origin request also goes through the device sender, which opens the sign-in page once the device is no longer registered.
 */
function installRemoteFetch(win = window) {
  if (!isRemotePage(win.location)) return;
  const browserFetch = win.fetch.bind(win);
  const device = createDeviceSender(win.location, browserFetch);
  remoteSession = createRemoteSession(device.send);
  win.fetch = async (input, init = {}) => {
    const method = String(init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const url = new URL(input instanceof Request ? input.url : String(input), win.location.origin);
    if (url.origin !== win.location.origin) return browserFetch(input, init);
    if (!MUTATION_METHODS.has(method)) return device.send(input, init);
    device.leaveIfRefused();
    const { csrf } = await remoteSession.read();
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set(REMOTE_PAGE.CSRF_HEADER, csrf);
    return device.send(input, { ...init, headers });
  };
}

/**
 * Sends the page's requests until the gate answers one with 401 (device removed on the Mac), which opens the sign-in page.
 * Every later request gets that answer unsent: a page the owner keeps open over unsaved input goes on polling, and the gate
 * blocks an address after enough refusals, its sign-in page included (remote/limits.ts → FAILED_SESSION).
 */
function createDeviceSender(location, browserFetch) {
  let refusal = null;
  const openSignIn = () => location.replace(REMOTE_PAGE.SIGN_IN_URL);
  return {
    async send(input, init) {
      if (refusal !== null) return refusal.clone();
      const response = await browserFetch(input, init);
      if (response.status !== 401) return response;
      // reads sent together are refused together → the first one leaves
      if (refusal === null) openSignIn();
      refusal ??= response;
      return refusal.clone();
    },
    /** For an act on a page kept open after the refusal: it asks to leave again, which a background read never does. */
    leaveIfRefused() {
      if (refusal !== null) openSignIn();
    },
  };
}

function createRemoteSession(send) {
  let sessionRead = null;
  return {
    read() {
      sessionRead ??= send(REMOTE_PAGE.SESSION_URL, { headers: { Accept: "application/json" } })
        .then((res) => (res.ok ? res.json() : Promise.reject(Object.assign(new Error(`remote session read failed: HTTP ${res.status}`), { status: res.status }))))
        .catch((error) => {
          sessionRead = null;
          throw error;
        });
      return sessionRead;
    },
  };
}

/**
 * The remote device's own session `{ csrf, device: { id, label } }`, joined to the read the fetch wrapper shares.
 * @returns null on the loopback page; rejects with `status` on a failed read (401 → the device is no longer registered)
 */
function readRemoteSession() {
  return remoteSession === null ? Promise.resolve(null) : remoteSession.read();
}

// a read with no whole answer by then has failed
const READ_LIMIT_MS = 20_000;

/**
 * A read's answer, its body included, within the one read limit (READ_LIMIT_MS); past it the request is ended.
 * Never for a send: one cut off may have arrived and would be sent twice.
 * The limit holds beside the signal: what the window's fetch does around a request (installOwnerFetch) hears no signal.
 * @param ask - makes the request with the signal it gets, and reads the answer
 * @returns what `ask` resolves with; rejects as it does, and at the limit as a request that no server answered
 */
async function getLimitedAnswer(ask) {
  const request = new AbortController();
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => {
      // a browser's own words for no answer → the shared failure copy words it as one (getErrorCopy)
      reject(new TypeError("Failed to fetch"));
      request.abort();
    }, READ_LIMIT_MS);
  });
  try {
    return await Promise.race([ask(request.signal), limit]);
  } finally {
    clearTimeout(timer);
  }
}

// loopback page (the Mac's own) — an owner route answers this when the page's session is absent or from an earlier monitor start
const OWNER_PAGE = {
  SHELL_URL: "/",
  SESSION_ERROR: "owner_session",
};

/**
 * Loopback page only: wraps the window's fetch so a same-origin request refused for its page session is sent once more
 * after one shell re-read, which sets the session again → a tab left open across a monitor restart keeps working, no screen handles it.
 * Re-reads in flight are joined; a failed re-read, one unanswered at the read limit too, hands the first answer back → the next refused request starts another.
 */
function installOwnerFetch(win = window) {
  if (isRemotePage(win.location)) return;
  const browserFetch = win.fetch.bind(win);
  let renewal = null;
  const renewSession = () => {
    renewal ??= getLimitedAnswer((signal) => browserFetch(OWNER_PAGE.SHELL_URL, { cache: "no-store", signal }))
      .then((res) => res.ok)
      .catch(() => false)
      .finally(() => {
        renewal = null;
      });
    return renewal;
  };
  win.fetch = (input, init) =>
    browserFetch(input, init).then((response) => {
      // every screen sends a URL and reusable init; a Request's body is spent by its first send, so one is never sent again
      if (response.status !== 403 || typeof input !== "string" || !isOwnPath(input, win.location)) return response;
      return isSessionRefusal(response)
        .then((refused) => refused && renewSession())
        .then((renewed) => (renewed ? browserFetch(input, init) : response));
    });
}

function isOwnPath(input, location) {
  return new URL(input, location.origin).origin === location.origin;
}

/** An owner route refused the request for its page session; the body stays readable for the caller. */
async function isSessionRefusal(response) {
  try {
    return (await response.clone().json())?.error === OWNER_PAGE.SESSION_ERROR;
  } catch {
    return false;
  }
}

/**
 * Shared freshness stamp — hidden while the settled read is fresh or a first read is in flight (the page's own regions show a first read);
 * otherwise the unread note or the read's age, "Last known" only over data still held.
 * A refresh in flight keeps the settled glyph and text and sets aria-busy; a read stamp re-renders on its own tick, so age-based staleness holds on screens that never poll.
 */
function FreshnessStamp({ at, loading = false, failed = false, regions, staleAfterMs, now }) {
  const state = getFreshnessState({ at, loading, failed, regions, staleAfterMs, now });
  const settled = getFreshnessState({ at, failed, regions: getSettledRegions(regions), staleAfterMs, now });
  useFreshnessTick(settled !== 'not-read' && now === undefined);
  if (state === 'loading' || settled === 'fresh') return null;

  const { failedCount, regionCount, heldFailedCount } = getRegionSummary(regions);
  const failedNote = settled === 'partial' ? `${failedCount} of ${regionCount} failed` : '';
  const word = state === 'partial' ? `${FRESHNESS_META.partial.word}, ${failedNote}` : FRESHNESS_META[state].word;
  // no failed region → the read is held by definition (age-stale, or a failed flag over a read)
  const isHeld = failedCount === 0 || heldFailedCount > 0;
  const text = getStampText({ settled, at, now, failedNote, failed, failedCount, regionCount, isHeld });
  // a first read that failed, whole or in part, warns like a held read gone stale; a never-tried one keeps its own mark
  const tone = settled === 'not-read' && (failed || failedCount > 0) ? 'warn' : FRESHNESS_META[settled].tone;
  const title = settled === 'not-read' ? word : `${word} — read ${formatKstFull(at)} (${formatRelativeTime(at, now)})`;

  return (
    <span className="fs-meta text-faint tabular-nums whitespace-nowrap" title={title} aria-busy={state === 'refreshing' ? 'true' : undefined}>
      <span aria-hidden="true" className={`mr-1 text-${tone}`}>{TONE_GLYPH[tone]}</span>
      <span className="sr-only">{word}</span>
      <span data-stamp-text="true" className="whitespace-nowrap">{text}</span>
    </span>
  );
}

// visible stamp line for a settled state that is not fresh — the unread note, or the read's age led by "Last known" only over held data
function getStampText({ settled, at, now, failedNote, failed, failedCount, regionCount, isHeld }) {
  if (settled === 'not-read') return getUnreadNote({ isBusy: false, failed, failedCount, regionCount });
  const readText = `read ${getReadAge(at, now)}`;
  const heldText = isHeld ? `${LAST_KNOWN_TEXT} · ${readText}` : readText;
  return failedNote ? `${heldText} · ${failedNote}` : heldText;
}

/**
 * Shared PageHeader Refresh control — a glyph button (design §7.4): the glyph alone in one 32 square in every state,
 * aria-disabled + aria-busy while a request is in flight.
 * Never natively disabled → a busy control keeps keyboard focus; the click guard makes it inert instead.
 * @param hasRead - a prior read exists; the in-flight word (drawn under the square and in the tooltip) reads "Refreshing…" over held data, "Loading…" on the first wave
 * @param label - accessible name, stable across states (e.g. "Refresh cost data"), and the tooltip at rest
 */
function RefreshButton({ isBusy = false, hasRead = false, onRefresh, label = 'Refresh' }) {
  const busyText = hasRead ? 'Refreshing…' : 'Loading…';
  // motion-safe → the glyph stays static under prefers-reduced-motion; the half-strength busy look still carries the cue
  const iconClass = isBusy ? 'motion-safe:animate-spin' : '';
  const handleClick = (event) => {
    if (isBusy) return;
    onRefresh?.(event);
    getHarnessRead();
  };

  // no word in the box → no state changes its width; the name stays on aria-label, the wave on the tooltip.
  // The wave is drawn too, since a phone shows no tooltip: it hangs under the square, out of flow (.refresh-busy), so the header's line and
  // every sibling stay where they are (design §7.16). aria-hidden → the button's own aria-busy already says it, never twice.
  return (
    <span className="refresh-ctl">
      <button type="button" className="btn ghost icon" onClick={handleClick}
        aria-disabled={isBusy ? 'true' : undefined} aria-busy={isBusy ? 'true' : undefined} aria-label={label} title={isBusy ? busyText : label}>
        <Icon name="refresh" size={16} className={iconClass}/>
      </button>
      {isBusy && <span className="refresh-busy" aria-hidden="true">{busyText}</span>}
    </span>
  );
}

const FETCH_ERROR_BODY_MAX = 120;

/**
 * Error for a non-OK response; the message keeps the status plus a tag-free body slice for the Details toggle.
 * Region state stores this message, and getErrorCopy turns it into operator copy.
 * @param bodyMax - body characters kept in the message
 */
async function getFetchError(res, bodyMax = FETCH_ERROR_BODY_MAX) {
  const statusLine = `HTTP ${res.status} ${res.statusText || ''}`.trim();
  const body = await getErrorBody(res);
  return new Error(body ? `${statusLine} — ${body.slice(0, bodyMax)}` : statusLine);
}

async function getErrorBody(res) {
  try {
    return stripHtmlTags(await res.text());
  } catch (_err) {
    return ''; // unreadable body → status line alone
  }
}

/**
 * The saved-file name a download's Content-Disposition names: RFC 5987 `filename*` first, the plain `filename` as fallback.
 * @returns null when the header names no file
 */
function getAttachmentName(headerValue) {
  if (!headerValue) return null;
  const star = headerValue.match(/filename\*=(?:UTF-8'')?([^;]+)/i);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
    } catch (_err) {
      // malformed percent-encoding → the plain filename below
    }
  }
  const plain = headerValue.match(/filename="?([^";]+)"?/i);
  return plain ? plain[1].trim() : null;
}

/**
 * Saves a file the page holds through the browser's download.
 * The browser starts reading the address after the script that pressed the link has ended → released one task later.
 * @param file - the Blob or File to save
 * @param name - the name it is saved under
 */
function saveFile(file, name) {
  const url = URL.createObjectURL(file);
  Object.assign(document.createElement('a'), { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/**
 * DOMPurify config for agent- or session-written markup a viewer renders as HTML; anything outside it is dropped.
 * Form controls + formaction/ping → no same-origin request from one click (markdown bodies reach the client unsanitized).
 * ALLOW_UNKNOWN_PROTOCOLS false → no javascript:/data: URLs · KEEP_CONTENT → a dropped tag's text stays.
 * WHOLE_DOCUMENT → <html>/<body> kept, so the document viewer can lift the body's class.
 */
const SANITIZE_CONFIG = {
  FORBID_TAGS: [
    'script',
    'iframe',
    'object',
    'embed',
    'base',
    'meta',
    'link',
    'form',
    'input',
    'button',
    'select',
    'textarea',
  ],
  FORBID_ATTR: [
    'onerror',
    'onload',
    'onclick',
    'onmouseover',
    'onfocus',
    'onblur',
    'onchange',
    'oninput',
    'onsubmit',
    'onreset',
    'onselect',
    'onkeydown',
    'onkeyup',
    'onkeypress',
    'onabort',
    'oncanplay',
    'oncanplaythrough',
    'ondurationchange',
    'onemptied',
    'onended',
    'onloadeddata',
    'onloadedmetadata',
    'onloadstart',
    'onpause',
    'onplay',
    'onplaying',
    'onprogress',
    'onratechange',
    'onseeked',
    'onseeking',
    'onstalled',
    'onsuspend',
    'ontimeupdate',
    'onvolumechange',
    'onwaiting',
    'onanimationstart',
    'onanimationend',
    'onanimationiteration',
    'ontransitionend',
    'formaction',
    'ping',
  ],
  ALLOW_UNKNOWN_PROTOCOLS: false,
  KEEP_CONTENT: true,
  WHOLE_DOCUMENT: true,
};

const FETCH_ERROR_NEXT_STEP = {
  network: 'The monitor server did not answer. Check that it is running, then retry.',
  database: "The monitor's database is unavailable. Retry in a moment.",
  server: 'The server hit an error. Retry in a moment.',
  client: 'The server refused this request. Open Details for its answer.',
  unknown: 'Retry in a moment, or open Details for more.',
};

// a failed stat's context line → its own cause, never a pointer; the next step stays with the notice
const READ_FAILURE_CAUSE = {
  server: 'Server error, not read.',
  network: 'No answer, not read.',
  database: 'Database down, not read.',
  client: 'Request refused, not read.',
  unknown: 'Unknown error, not read.',
};

const FAILURE_PATTERN = {
  // browser fetch rejections: Chromium "Failed to fetch" · Firefox "NetworkError…" · WebKit "Load failed"
  NETWORK: /failed to fetch|networkerror|load failed/i,
  // a route's database outage body (`db-failure.ts` → DbFailureBody) in the 503 message
  DATABASE: /\bdatabase_unavailable\b/,
};

function getErrorCause(error) {
  const detail = typeof error?.message === 'string' ? error.message : String(error ?? '');
  const status = Number(/^HTTP (\d{3})\b/.exec(detail)?.[1]) || null;

  if (status === 503 && FAILURE_PATTERN.DATABASE.test(detail)) return { kind: 'database', status, detail };
  if (status >= 500) return { kind: 'server', status, detail };
  if (status >= 400) return { kind: 'client', status, detail };
  if (FAILURE_PATTERN.NETWORK.test(detail)) return { kind: 'network', status, detail };
  return { kind: 'unknown', status, detail };
}

/** Operator copy for a failed read: one plain sentence naming the source, a next step, and the raw answer for Details only. */
function getErrorCopy(error, source) {
  const { kind, detail } = getErrorCause(error);
  return { sentence: `Couldn't load ${source}.`, next: FETCH_ERROR_NEXT_STEP[kind], detail, kind };
}

function getReadFailureCause(error) {
  return READ_FAILURE_CAUSE[getErrorCause(error).kind];
}

/**
 * The outage ≥2 failed sources share, or null — non-null → one PageErrorBanner + a RegionFailure per region.
 * @param entries - `{ source, error }` per region; a null error is a healthy region, and regions of one source count once
 */
function getSharedFailure(entries) {
  const failed = getFirstPerSource(entries);
  if (failed.length < 2) return null;

  const causeKeys = new Set(failed.map((entry) => {
    const { kind, status } = getErrorCause(entry.error);
    return `${kind}:${status}`;
  }));
  if (causeKeys.size !== 1) return null;
  return { sources: failed.map((entry) => entry.source), error: failed[0].error };
}

// failed entries, first region per source in render order
function getFirstPerSource(entries) {
  const seen = new Set();
  return (entries || []).filter((entry) => {
    if (!entry || entry.error == null || seen.has(entry.source)) return false;
    seen.add(entry.source);
    return true;
  });
}

/**
 * Who speaks for each failed source — pass the result to every RegionFailure as `failures`, render PageErrorBanner from `banner`.
 * ≥2 same-cause sources → `banner` speaks for all; otherwise the first region a source feeds carries its card + Retry, the rest stay covered.
 * @param entries - `{ source, region, error }` per region in render order; `source` names the failed read, `region` the slot (defaults to source)
 */
function getSourceFailures(entries) {
  const speaking = getFirstPerSource(entries);
  const speakers = new Map(speaking.map((entry) => [entry.source, entry.region ?? entry.source]));
  return { banner: getSharedFailure(speaking), speakers };
}

function ErrorDetails({ detail }) {
  if (!detail) return null;
  return (
    <details className="fs-meta text-faint">
      <summary className="group disclosure"><DisclosureChevron /><span>Details</span></summary>
      <code className="block mt-1 font-mono break-all">{detail}</code>
    </details>
  );
}

/** Region branch for render: 'ready' | 'error' | 'loading' — a cold error stays 'error' while its Retry is in flight, so focus never drops to a loader. */
function getRegionView(region) {
  if (region?.data != null) return 'ready';
  if (region?.error != null) return 'error';
  return 'loading';
}

// a card whose table renders sits flush (its edge cells carry the card padding); loading, failure and empty keep the padded body
function hasRegionRows(region, rows) {
  return getRegionView(region) === 'ready' && rows.length > 0;
}

/**
 * Ref for a control that hands focus to a card when it unmounts while focused (Retry leaving on recovery).
 * Layout cleanup → runs before the node leaves the DOM, while it can still be the active element.
 * @param targetId - card id for putCardFocus, or a resolver read at handoff time; omit to skip the handoff
 */
function useFocusHandoff(targetId) {
  const controlRef = useRef(null);
  const targetIdRef = useRef(targetId);
  targetIdRef.current = targetId;

  useLayoutEffect(() => {
    const control = controlRef.current;
    return () => {
      if (!control || document.activeElement !== control) return;
      const target = targetIdRef.current;
      putCardFocus(typeof target === 'function' ? target() : target);
    };
  }, []);
  return controlRef;
}

/**
 * Retry for a failed read — focusable while busy (aria-disabled + click guard) → keyboard focus survives the request.
 * @param isInline - a quiet text action on a context line (no border or box, 24 hit area) instead of the boxed `.btn.sm`
 */
function RetryButton({ onRetry, isBusy = false, isInline = false, focusTargetId }) {
  const controlRef = useFocusHandoff(focusTargetId);
  const handleClick = (event) => {
    if (isBusy) return;
    onRetry?.(event);
    getHarnessRead();
  };

  return (
    <button ref={controlRef} type="button" className={isInline ? 'retry-inline inline-target' : 'btn sm self-start'} onClick={handleClick}
      aria-disabled={isBusy ? 'true' : undefined} aria-busy={isBusy ? 'true' : undefined}>
      {isBusy ? 'Retrying…' : 'Retry'}
    </button>
  );
}

/**
 * Quiet per-region failure inline in its card on the alarm-row geometry, no surface of its own: glyph on the card column, sentence and
 * next step after it, the raw answer behind Details, Retry at the row end; keeps the grid slot.
 * @param onRetry - omit when a PageErrorBanner already carries the one Retry for this outage
 * @param isBusy - a Retry is in flight; keep rendering this card (see getRegionView) so its Retry keeps focus
 * @param focusTargetId - region card id that takes focus if this card unmounts while its Retry is focused
 * @param minHeight - reserved slot height so the grid keeps its shape
 */
function RegionUnavailable({ source, error, onRetry, isBusy = false, focusTargetId, minHeight, role, className = '' }) {
  const copy = getErrorCopy(error, source);
  const retry = onRetry && <RetryButton onRetry={onRetry} isBusy={isBusy} focusTargetId={focusTargetId}/>;
  return (
    <AlarmRow tone="crit" title={copy.sentence} detail={copy.next} actions={retry} role={role} minHeight={minHeight} className={`region-unavailable ${className}`.trim()}>
      <ErrorDetails detail={copy.detail}/>
    </AlarmRow>
  );
}

const NOTICE_POINTER = 'the notice above';

// the word for loaded data standing beside a failed refresh — stamp, alarm row and stat alike
const LAST_KNOWN_TEXT = 'Last known';

// a held reading's cause, on hover and in ⓘ — the stat label already names the source, the word stays alone on the line
function getHeldCause(source) {
  return `${LAST_KNOWN_TEXT} — couldn't refresh ${source}`;
}

/**
 * The one pointer sentence to the surface that states a cause — alone when the value already reads Not loaded, else after its lead.
 * @param target - that surface, read after "see"; the page notice by default
 */
function getNoticePointer(lead, target = NOTICE_POINTER) {
  return lead ? `${lead} — see ${target}.` : `See ${target}.`;
}

/**
 * Quiet slot for a region another surface speaks for: one pointer line to that surface, no name (its card already titles it), no sentence, no Retry.
 * @param speaker - failed source whose card (not the page banner) speaks for this slot
 * @param focusTargetId - the region's card id; the banner's Retry hands focus to the first banner-covered card on recovery
 * @param minHeight - reserved slot height so the grid keeps its shape
 */
function RegionCovered({ speaker, focusTargetId, minHeight, className = '' }) {
  return (
    <p className={`fs-meta text-dim ${className}`.trim()} style={minHeight ? { minHeight } : undefined}
      data-covered-card-id={speaker ? undefined : focusTargetId}>
      {getNoticePointer(NOT_LOADED_TEXT, speaker ? `the ${speaker} notice` : undefined)}
    </p>
  );
}

/**
 * The one failed-region atom every page renders: covered when the banner or a sibling region speaks for its source, else RegionUnavailable with its own Retry.
 * @param failures - the page's getSourceFailures result; pass it with `region` so one source speaks once
 * @param shared - legacy per-region getSharedFailure result, read only when `failures` is absent
 */
function RegionFailure({ source, region, error, failures, shared, onRetry, isBusy = false, focusTargetId, minHeight, className = '' }) {
  const banner = failures ? failures.banner : shared;
  const speaker = failures?.speakers.get(source);
  const slot = { source, region, focusTargetId, minHeight, className };

  if (banner?.sources?.includes(source)) return <RegionCovered {...slot}/>;
  if (speaker != null && speaker !== (region ?? source)) return <RegionCovered {...slot} speaker={source}/>;
  return <RegionUnavailable {...slot} error={error} onRetry={onRetry} isBusy={isBusy}/>;
}

// first covered slot in document order → the first region the shared Retry brings back
function getFirstCoveredCardId() {
  return document.querySelector('[data-covered-card-id]')?.getAttribute('data-covered-card-id') || null;
}

/**
 * One announced banner with one Retry for an outage shared by ≥2 regions (see getSharedFailure).
 * Leaving on recovery with its Retry focused → focus lands on the first covered region's card.
 * @param isBusy - a Retry is in flight
 * @param focusTargetId - fallback card id when no covered region declared one
 */
function PageErrorBanner({ sources, error, onRetry, isBusy = false, focusTargetId }) {
  const coveredCardIdRef = useRef(null);
  const sourceList = new Intl.ListFormat('en', { type: 'conjunction' }).format(sources || []);
  const copy = getErrorCopy(error, sourceList);
  // resolved on focus-in: recovery removes the covered slots in the same commit that removes this banner
  const handleFocus = () => { coveredCardIdRef.current = getFirstCoveredCardId(); };
  const getRecoveryTargetId = () => coveredCardIdRef.current || focusTargetId;

  return (
    <AlertCard tone="crit" title={copy.sentence} body={copy.next} details={copy.detail} onFocus={handleFocus}
      actions={<RetryButton onRetry={onRetry} isBusy={isBusy} focusTargetId={getRecoveryTargetId}/>}/>
  );
}

const ALERT_SEVERITY_WORD = { crit: 'Critical', warn: 'Warning', info: 'Notice', ok: 'Resolved', neutral: 'Notice', unknown: 'Unknown' };

// at 13 the 1.6 stroke paints under a pixel and the worst state reads faintest → every alarm mark, a firing stat's included
const ALARM_GLYPH_SIZE = 16;
// a ToneGlyph slot with no tone keeps the glyph's width → a lead column of glyphs holds its names on one x
const EMPTY_GLYPH_SLOT_STYLE = Object.freeze({ width: ALARM_GLYPH_SIZE });

const ALERT_CARD_SHELLS = Object.freeze({ raised: 'card alert-card', inset: 'sub-card bg-sunken alert-card', bare: 'alert-card alert-card--bare' });

/**
 * The one conditional-alert card, drawn as the alarm row: tone rides only on the bare glyph, the shell stays neutral.
 * @param surface - 'raised' page-level card · 'inset' inside an existing card or panel · 'bare' no shell, fill or radius: one line, actions at the row end
 * @param subjects - names of affected parts, shown as neutral chips
 * @param details - raw error kept behind a collapsed Details
 * @param actions - up to two secondary `.btn.sm` controls
 * @param hasLiveHost - a mounted live container announces it → no role here; else alert for crit, status otherwise
 */
function AlertCard({ tone = 'crit', surface = 'raised', title, body, subjects, details, actions, hasLiveHost = false, onFocus, className = '' }) {
  const role = hasLiveHost ? undefined : tone === 'crit' ? 'alert' : 'status';
  const shell = ALERT_CARD_SHELLS[surface] ?? ALERT_CARD_SHELLS.raised;
  const isRaised = shell === ALERT_CARD_SHELLS.raised;

  return (
    <div role={role} className={`${shell} ${className}`.trim()} data-tone={tone} onFocus={onFocus}>
      <div className="alert-card-grid">
        <span className="alert-card-glyph" aria-hidden="true">
          <Icon name={TONE_ICON[tone]} size={isRaised ? ALARM_GLYPH_SIZE : 14}/>
        </span>
        <div className="alert-card-content">
          {/* title and body ride DayTokens → a "7-day" / "30 days" token in any alert stays on one line */}
          <span className="alert-card-title fs-body font-medium">
            <span className="sr-only">{`${ALERT_SEVERITY_WORD[tone]}: `}</span><DayTokens>{title}</DayTokens>
          </span>
          {body && <span className="alert-card-body fs-meta text-dim"><DayTokens>{body}</DayTokens></span>}
          {subjects?.length > 0 && (
            <div className="alert-card-subjects">{subjects.map((subject) => <Badge key={subject}>{subject}</Badge>)}</div>
          )}
          <ErrorDetails detail={details}/>
        </div>
        {actions && <div className="alert-card-actions">{actions}</div>}
      </div>
    </div>
  );
}

/**
 * The hairline alarm row — AlertCard's anatomy without a card shell, for a list of alarms inside one card.
 * @param isHeld - the row's source failed its latest read → plain "Last known" after the title, never a badge
 * @param actions - a Link to the owning page or the row's own control
 * @param role - 'alert' when no live container announces the row
 * @param minHeight - reserved slot height so a grid keeps its shape
 * @param children - more on the content column under the detail line (a failed read's raw answer behind Details)
 */
function AlarmRow({ tone, title, detail, isHeld = false, actions, role, minHeight, className = '', children }) {
  return (
    <div role={role} className={`alarm-row ${className}`.trim()} data-tone={tone} style={minHeight ? { minHeight } : undefined}>
      <span className="alarm-row-glyph" aria-hidden="true"><Icon name={TONE_ICON[tone]} size={ALARM_GLYPH_SIZE}/></span>
      {/* fs-body on the content cell itself → base.css holds its line at the 20 row line; a child .fs-body would set 21.75 */}
      <div className="min-w-0 fs-body text-ink">
        <span className="font-medium">
          <span className="sr-only">{`${ALERT_SEVERITY_WORD[tone]}: `}</span><DayTokens>{title}</DayTokens>
        </span>
        {isHeld && <> <span className="fs-meta text-dim">{LAST_KNOWN_TEXT}</span></>}
        {detail && <span className="alarm-row-detail fs-meta text-dim"><DayTokens>{detail}</DayTokens></span>}
        {children}
      </div>
      {actions && <div className="alarm-row-actions">{actions}</div>}
    </div>
  );
}

/** Visible loading slot under a status role; minHeight reserves the settled height so nothing shifts on arrival. */
function LoadingPlaceholder({ label, minHeight, className = '' }) {
  return (
    <div role="status" className={`fs-meta text-dim flex items-center justify-center gap-1.5 ${className}`.trim()}
      style={minHeight ? { minHeight } : undefined}>
      <Icon name="refresh" size={14} className="motion-safe:animate-spin"/>
      <span>{label ? `Loading ${label}…` : 'Loading…'}</span>
    </div>
  );
}

const SKELETON_BAR_STYLE = {
  display: 'block', height: 10, width: '70%', borderRadius: 'var(--radius-inline)', background: 'rgb(var(--faint) / 0.3)',
};

/** Placeholder rows at the real row height — render inside the real tbody, under the real header. */
function SkeletonRows({ rows = 5, columns, rowHeight }) {
  const cellIndexes = Array.from({ length: columns }, (_, index) => index);
  return (
    <>
      {Array.from({ length: rows }, (_, rowIndex) => (
        <tr key={rowIndex} aria-hidden="true" style={{ height: rowHeight }}>
          {cellIndexes.map((cellIndex) => <td key={cellIndex}><span style={SKELETON_BAR_STYLE}/></td>)}
        </tr>
      ))}
    </>
  );
}

// Badge 5-tier canonical taxonomy SoT — the single source of per-tone pill tokens + default labels.
//   Only status tones (ok/warn/crit/info) have pill tokens · neutral = non-status descriptor → no pill token (glyphless neutral shell).
//   Status labels are full-word title case ("Warning", never "WARN").
const BADGE_TONE_META = {
  ok:      { pill: 'OK',      label: 'Healthy'    },
  warn:    { pill: 'Warning', label: 'Warning'    },
  crit:    { pill: 'FAIL',    label: 'Down'       },
  info:    { pill: 'INFO',    label: 'No data'    },
  neutral: { pill: null,      label: 'Needs info' },
};

// Per-card pill token/label override list (Rule 1 — no inline literals in health cards; defined only here).
//   Each entry's tone is one of the 5 tones above → inherits the neutral-shell/glyph/severity contract.
const BADGE_OVERRIDES = {
  pg_open:        { tone: 'ok',   pill: 'OPEN',       label: 'Connected'    },
  pg_closed:      { tone: 'crit', pill: 'CLOSED',     label: 'Disconnected' },
  hook_active:    { tone: 'ok',   pill: 'ACTIVE',     label: 'Active'       },
  hook_warn:      { tone: 'warn', pill: 'Warning',    label: 'Failed in 24 h (retried)'     },
  hook_failed:    { tone: 'crit', pill: 'FAILED',     label: 'Failed in 24 h (not retried)' },
  hook_unset:     { tone: 'info', pill: 'NOT SET UP', label: 'Not set up'   },
  daemon_no_data: { tone: 'info', pill: 'NO DATA',    label: 'No data'      },
  // The 2 non-ok values of the browser (Chromium export) launch enum (ok/failed/unprobed). ok reuses the tone default
  // resolveBadge('ok') (single 'Healthy' definition) → not listed here. tone matches facts.tone.
  browser_failed:   { tone: 'crit', pill: 'FAILED',   label: 'Failed to start' },
  browser_unprobed: { tone: 'info', pill: 'UNPROBED', label: 'Unverified'      },
  // budget_overages (core.budget_overages) — recent tool_use budget-limit events exist.
  // A row existing is itself a real crossing (100%+) → warn (near-cap signal next to P95 latency).
  budget_near_cap:  { tone: 'warn', pill: 'NEAR CAP', label: 'Hit tool-use budget' },
};

// tone KEY or override KEY → resolves to { tone, pill, label }. Undefined → info fallback (no fake ok).
function resolveBadge(key) {
  const override = BADGE_OVERRIDES[key];
  if (override) return override;

  const meta = BADGE_TONE_META[key];
  if (meta) return { tone: key, pill: meta.pill, label: meta.label };
  return { tone: 'info', pill: BADGE_TONE_META.info.pill, label: String(key) };
}

// Daemon status enum → tone/label SoT — the single table shared by dashboard · health · architecture.
// Holds only enums the server can emit (ok/partial/error/quota_exceeded/apply_failed/apply_unavailable + synthetic missing/stale) — no unemitted keys.
// apply_failed = the patch was generated but the apply stage aborted → crit 'Apply failed'. Unregistered, it would fall to the info fallback
// and expose the raw enum token, so adding the enum and this entry always go in the same change.
// apply_unavailable = the apply script is missing / lost its execute permission, so the stage cannot run at all → warn 'Apply unavailable'
// (unavailable, not a failure · warn rather than crit so an install that runs fine without the script does not stay crit forever).
// quota_exceeded = external limit reached → warn 'Usage limit' (consistent attention tone across health/map/sidebar).
// missing = 0 run rows → info (safe default for a new install). 'Installed but never ran' is
// promoted to stale (crit) by the server (resolveDaemonStatuses) once the system has been up longer than 1 cadence
// since the install anchor (min(started_at)) — only a genuinely new install (under one cadence) stays info.
// disabled = the user switched the daemon off (`glass-atrium daemons off`); the server emits it ahead of
// every clock rule, so a switched-off daemon reads neutral 'Off', never crit 'Overdue'.
const DAEMON_STATUS_TONE = {
  ok:                { tone: 'ok',      label: BADGE_TONE_META.ok.label },
  partial:           { tone: 'warn',    label: 'Warning' },
  error:             { tone: 'crit',    label: 'Down' },
  missing:           { tone: 'info',    label: 'No data' },
  stale:             { tone: 'crit',    label: 'Overdue' },
  quota_exceeded:    { tone: 'warn',    label: 'Usage limit' },
  apply_failed:      { tone: 'crit',    label: 'Apply failed' },
  apply_unavailable: { tone: 'warn',    label: 'Apply unavailable' },
  disabled:          { tone: 'neutral', label: 'Off' },
};

function daemonStatusTone(status) {
  return (DAEMON_STATUS_TONE[status] || { tone: 'info', label: status || '—' }).tone;
}

function daemonStatusLabel(status) {
  return (DAEMON_STATUS_TONE[status] || { tone: 'info', label: status || '—' }).label;
}

// Number format SoT (shared by cost/dashboard) — non-numeric/NaN input is guarded to 0 via Number(v)||0

// Fixed 2 decimals · thousands commas ($35,064.00)
function formatUsd(value) {
  const v = Number(value) || 0;
  return '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// ≥$100 → integer digits · <$100 → 2 decimals · thousands commas · sign-independent threshold via Math.abs
// Shared by chart YAxis ticks · mini-bar hover captions
function formatUsdCompact(value) {
  const v = Number(value) || 0;
  const decimals = Math.abs(v) >= 100 ? 0 : 2;
  return '$' + v.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

/**
 * The one formatter for a set of amounts (a column, a range's bounds, a strip's labels).
 * Any amount under $100 → cents on every amount, so the set reads in one precision and a total checks against its rows.
 */
function getMoneyColumnFormat(values) {
  return values.some((v) => Math.abs(v) < 100) ? formatUsd : formatUsdCompact;
}

// the spend alarm's two shared clauses — the pace clause that may follow the amount stays per screen
function formatSpendSoFar(amount) {
  return `${formatUsdCompact(amount)} so far today`;
}

function formatSpendMultiple(ratio, basis) {
  return `${ratio.toFixed(1)}\u00d7 the 7-day average (${formatUsdCompact(basis)}/day)`;
}

/**
 * A percentage (value already in percent) — at most one decimal, `.0` dropped; never rounds a non-zero to 0% or a part to 100%.
 * @param fixedDigits - a table column's fixed decimals, so every cell of the column has one precision
 */
function formatPct(value, fixedDigits) {
  const n = Number(value);
  if (value == null || !Number.isFinite(n)) return '—';
  const unit = 10 ** -(fixedDigits ?? 1);
  if (n !== 0 && Math.abs(n) < unit / 2) return `<${formatDecimal(unit, fixedDigits)}%`;
  if (n < 100 && n >= 100 - unit / 2) return `>${formatDecimal(100 - unit, fixedDigits)}%`;
  return `${formatDecimal(n, fixedDigits)}%`;
}

/** An average or ratio — at most one decimal, `.0` dropped, thousands separators; fixedDigits as formatPct. */
function formatDecimal(value, fixedDigits) {
  const n = Number(value);
  if (value == null || !Number.isFinite(n)) return '—';
  return n.toLocaleString('en-US', { minimumFractionDigits: fixedDigits ?? 0, maximumFractionDigits: fixedDigits ?? 1 });
}

// Comma integer (1,234,567) — non-numeric/NaN/negative → '—' (no fake 0)
function formatInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return '—';
  return n.toLocaleString('en-US');
}

// duration → human-readable single-bucket SoT (shared by agents p95 · wiki duration). unit: 'sec' (default) | 'ms'.
// non-numeric/NaN/negative → '—' · ms<1s = "NNNms" · <60s = "NNs" · ≥60s = "Mm Ss" humanised · ≥1h = "Hh Mm".
function formatDuration(value, unit = 'sec') {
  const raw = Number(value);
  if (!Number.isFinite(raw) || raw < 0) return '—';
  let sec;
  if (unit === 'ms') {
    if (raw < 1000) return `${Math.round(raw)}ms`;
    sec = Math.round(raw / 1000);
  } else {
    sec = Math.round(raw);
  }
  if (sec < 60)   return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${sec % 60}s`;
  return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
}

// K = 1 decimal · M/B/T = 2-decimal compaction · under 1e3 = raw value string · sign-independent threshold via Math.abs
function formatTokenCompact(value) {
  const n = Number(value) || 0;
  const abs = Math.abs(n);
  if (abs >= 1e12) return (n / 1e12).toFixed(2) + 'T';
  if (abs >= 1e9)  return (n / 1e9).toFixed(2) + 'B';
  if (abs >= 1e6)  return (n / 1e6).toFixed(2) + 'M';
  if (abs >= 1e3)  return (n / 1e3).toFixed(1) + 'K';
  return String(n);
}

// outcome result enum → tone/glyph SoT — forces the same mapping on every screen (blocked is not a failure · info).
// needs_context is excluded from the success-rate denominator + shown as a separate count (neutral).
// glyph = string SoT (deferred consumers kept) · icon = Icon name (centralised here, so no site spells its own).
// icon matches the per-tone severity standard: done→check · caveats→warn · fail→x (DESIGN.md §4.2 crit=✕) · blocked/needs_context→info.
const RESULT_META = {
  done:               { tone: 'ok',      glyph: '✓', icon: 'check', label: 'Done'              },
  done_with_concerns: { tone: 'warn',    glyph: '⚠', icon: 'warn',  label: 'Done with caveats' },
  fail:               { tone: 'crit',    glyph: '✕', icon: 'x',     label: 'Failed'            },
  blocked:            { tone: 'info',    glyph: 'ℹ', icon: 'info',  label: 'Blocked'           },
  needs_context:      { tone: 'neutral', glyph: 'ℹ', icon: 'info',  label: 'Needs info'        },
};

// Closed display meta — RESULT_META keys are the 5-value result enum SoT, so no 6th key is added.
// closed is a separate dimension orthogonal to result (closed_at present or not), so it is a sibling constant.
// tone=neutral (de-emphasised) + canonical set glyph ✓ + text label → avoids colour-only encoding.
const CLOSED_META = { tone: 'neutral', glyph: '✓', icon: 'check', label: 'Closed' };

// result + closed_at → display meta (single entry point for RESULT_META consumers).
// amber = 'open right now', so only done_with_concerns + closed_at folds into the closed display —
// other results stay as RESULT_META regardless of closed_at (taxonomy unchanged).
function resolveResultMeta(result, closedAt) {
  const base = RESULT_META[result] || { tone: 'neutral', glyph: 'ℹ', icon: 'info', label: result };
  if (result === 'done_with_concerns' && closedAt) return { ...CLOSED_META, closed: true };
  return { ...base, closed: false };
}

// Ratio sample threshold — n < 30 gets muted/italic + an '(n=N)' note.
const LOW_N_MIN = 30;

// Outcome quality thresholds — the share a fact must reach before it carries a tone.
const OUTCOME_BREAKAGE_CRIT_SHARE = 0.05;
const OUTCOME_OPEN_CAVEAT_WARN_SHARE = 0.1;
// Recorder-reconstructed share — a reporting-pipeline fact, tuned independently of the caveat rule.
const OUTCOME_MISSING_REPORT_WARN_SHARE = 0.1;

// Per-fact tone SoT — every screen reads one fact's share against one population here,
// so a bare "greater than zero" never becomes a second rule. Population <= 0 → null
// (an absent denominator is not a risk); below the share → null; at or above it → tone.
// The low-N guard stays at the call site: the rollup applies it and the card hint does
// not, and that split is a contract, not an accident.
function outcomeShareTone(count, population, minShare, tone) {
  const den = Number(population);
  if (!Number.isFinite(den) || den <= 0) return null;
  return (Number(count) || 0) / den >= minShare ? tone : null;
}

// by_result / by_agent row → total count. A missing row (key absent from the response) or a non-numeric value is 0.
function getOutcomeCount(row) {
  return Number(row?.count) || 0;
}

// by_result row → open count. Missing closed_count (old response) is 0 closed · a contract-breaking excess of closed is never negative.
function getOutcomeOpenCount(row) {
  const closed = Number(row?.closed_count) || 0;
  return Math.max(0, getOutcomeCount(row) - closed);
}

// Quality-signal population — synthetic rows excluded. A synthetic row's result is a value the recorder picked, so it carries no quality information.
// Missing reconstructed_total (old response) → the plain total.
//
// Dual-population contract (this is the seam) — this value is only for the threshold hint · severity rollup, while the distribution
// bars/legend use total (all rows). The mismatch is a contract, not a bug, so do not unify on either side:
// switching the bars to the writer basis would make synthetic records vanish from the screen, and reverting the hint to all rows
// would make missing records read as a quality drop.
function getWriterTotal(data) {
  const total = Number(data?.total) || 0;
  const reconstructed = Number(data?.reconstructed_total) || 0;
  return Math.max(0, total - reconstructed);
}

// row → writer-sent open count (quality numerator). Missing writer_open_count (old response) → the plain open count.
function getWriterOpenCount(row) {
  const writerOpen = Number(row?.writer_open_count);
  return Number.isFinite(writerOpen) ? Math.max(0, writerOpen) : getOutcomeOpenCount(row);
}

// row → writer-sent count (regardless of closure — keeps the contract that fail/blocked thresholds do not react to closure).
function getWriterCount(row) {
  const reconstructed = Number(row?.reconstructed_count) || 0;
  return Math.max(0, getOutcomeCount(row) - reconstructed);
}

// Ratio headline SoT — 'N.N% (x/y)'. Denominator 0/negative → '—' (blocks a fabricated 0%).
function formatPctWithDenominator(numerator, denominator) {
  const den = Number(denominator);
  if (!Number.isFinite(den) || den <= 0) return '—';
  const num = Number(numerator) || 0;
  return `${((num / den) * 100).toFixed(1)}% (${formatInt(num)}/${formatInt(den)})`;
}

// tone → standard glyph (dual encoding — no colour-only encoding) · limited to the canonical set ✓/⚠/✕/ℹ.
// ⚠ Immutable SoT: the Badge default (icon=false) path consumes this string as-is,
// so never change it to an icon/object — that would render "[object Object]" at runtime (not caught by the transpile-only build:jsx).
const TONE_GLYPH = { ok: '✓', warn: '⚠', crit: '✕', info: 'ℹ', neutral: 'ℹ' };

/**
 * Attention tone for a value against stated thresholds — no threshold, no tone; a count warns via `{ warnAbove: 0 }`.
 * @returns 'crit' past critAbove, 'warn' past warnAbove, otherwise null (missing or non-numeric values included).
 */
function getSeverityTone(value, { warnAbove, critAbove } = {}) {
  const n = typeof value === 'number' ? value : Number.NaN;

  if (!Number.isFinite(n)) return null;
  if (critAbove != null && n > critAbove) return 'crit';
  if (warnAbove != null && n > warnAbove) return 'warn';
  return null;
}

const SEVERITY_RANK = { ok: 1, info: 2, warn: 3, crit: 4 };

// Worst tone of a rollup (a badge follows the worst on its screen); neutral/unknown tones carry none → null.
function getWorstTone(tones) {
  let worst = null;

  for (const tone of tones) {
    if (SEVERITY_RANK[tone] > (SEVERITY_RANK[worst] || 0)) worst = tone;
  }
  return worst;
}

// tone → Icon name lookup — only for the Badge/board Icon render path. Coexists with TONE_GLYPH (string SoT):
// direct string consumers keep using TONE_GLYPH; only the Icon render path gets icon names here.
// crit is 'x' per the DESIGN.md §4.2 severity standard (✕) — not ⛔ (ban), which is a separate semantic.
const TONE_ICON = { ok: 'check', warn: 'warn', crit: 'x', info: 'info', neutral: 'info', unknown: 'minus' };
// a tone with no colour of its own → its ink class
const TONE_TEXT = { unknown: 'dim' };

// default verdict word per tone — the glyph never stands alone.
const VERDICT_TONE_LABEL = { ok: 'Healthy', warn: 'Needs attention', crit: 'Action needed', info: 'Info', neutral: 'No signal' };

// instant nearest scroll → no jump when the card is already in view, nothing to reduce under prefers-reduced-motion; tabindex -1 lets a plain card take focus.
function putCardFocus(id) {
  const card = id ? document.getElementById(id) : null;
  if (!card) return;

  if (!card.hasAttribute('tabindex')) card.setAttribute('tabindex', '-1');
  card.scrollIntoView({ block: 'nearest' });
  card.focus({ preventScroll: true });
}

function isLowSample(n) {
  return Number.isFinite(n) && n >= 0 && n < LOW_N_MIN;
}

// Small-n rate marker — the caller mutes the rate itself, this names the sample size.
function LowSampleMark({ n }) {
  if (!isLowSample(n)) return null;
  return <span className="low-sample" title={`Low sample: fewer than ${LOW_N_MIN}, read as a hint`}>(n={formatInt(n)})</span>;
}

// Opaque sticky thead style SoT — many screens (.tbl) mirror it, so it has a single source.
// Keeps the opaque --elev fill (§7.5 no row blur) — while scrolling, the header floats above the body without being obscured.
const STICKY_TH_STYLE = { position: 'sticky', top: 0, background: 'rgb(var(--elev))', zIndex: 1 };

// review_flag reason label SoT — a superset of the vocabulary the recorder writes on rows (hooks/lib/review-flag-reasons.sh
// REVIEW_FLAG_REASON_TOKENS). No re-derivation at read time — signals outside the row, such as registry absence or attribution channel,
// cannot be judged by the browser and would collapse into the catch-all without exception.
const REVIEW_FLAG_REASON_META = {
  'overconfidence': { label: 'Overconfident', title: 'Said sure, but the check failed' },
  'underconfidence': { label: 'Underconfident', title: 'Doubted itself, but the check passed' },
  'empty-metric': { label: 'No self-check', title: 'No self-check reported' },
  'degraded-attribution-derived': { label: 'Derived record', title: 'Record derived from a structured output — the writer emitted no completion block' },
  'degraded-attribution-synthesized': { label: 'Synthesized record', title: 'Record synthesized from the transcript — the writer emitted no completion block' },
  'grader-contradiction': { label: 'Check mismatch', title: 'Claimed success, but the automatic check disagreed' },
  'correction-gap': { label: 'Correction gap', title: 'A user correction was signalled without the distilled directive' },
  'correction-disagreement': { label: 'Correction mismatch', title: 'The agent reported a user correction the transcript detector did not corroborate' },
  'non-registry-agent-at-write': { label: 'Unknown agent', title: 'The recorded agent name was absent from the registry when the row was written' },
  'probe-omission': { label: 'No convention probe', title: 'Code change recorded with no convention reference' },
  'unregistered-agent-probe-exempt': { label: 'Probe-exempt agent', title: 'The recorded agent never received the convention-probe instruction' },
  'scope-excess': { label: 'Outside declared scope', title: 'An edited path fell outside the file list the delegation declared' },
  'scope-decl-unread': { label: 'Scope unread', title: 'The delegation carried a [SCOPE] line the recorder could not read, so the declared-scope check did not run' },
  'qa-score-malformed': { label: 'Malformed QA score', title: 'The reported qa_score does not match cov=N,ins=N,instr=N,clar=N, optionally followed by ,d8=N, with each N from 1 to 5' },
};

// An old row with an empty carrier (from before reasons were recorded) — rendered as an explicit unclassified state instead of inventing a reason.
const REVIEW_FLAG_REASON_UNCLASSIFIED = { key: 'unclassified', label: 'Unclassified', title: 'Flagged before reasons were recorded — open the row' };

// Segment/badge display order = recorded vocabulary order. Unclassified and unknown buckets always last.
const REVIEW_FLAG_REASON_ORDER = [...Object.keys(REVIEW_FLAG_REASON_META), 'unclassified', 'unknown'];

// Return order = fixed ORDER — [0] is the segment partition key, so it must not wobble with the recorder's append order.
function reviewFlagReasons(row) {
  if (!row || row.review_flag !== true) return [];

  const carrier = Array.isArray(row.review_flag_reasons) ? row.review_flag_reasons : [];
  const codes = carrier.filter((code) => typeof code === 'string' && code !== '');
  if (codes.length === 0) return [{ ...REVIEW_FLAG_REASON_UNCLASSIFIED }];

  const seen = new Set();
  const reasons = [];
  for (const code of codes) {
    const meta = REVIEW_FLAG_REASON_META[code];
    const dedupKey = meta ? code : `unknown/${code}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    reasons.push(meta
      ? { key: code, label: meta.label, title: meta.title }
      : { key: 'unknown', label: 'Unknown reason', title: `Reason not recognized by this build: ${code}` });
  }
  reasons.sort((a, b) => REVIEW_FLAG_REASON_ORDER.indexOf(a.key) - REVIEW_FLAG_REASON_ORDER.indexOf(b.key));
  return reasons;
}

// Outcome quality verdict — the single rule shared by Dashboard and Task results.
// The threshold literals and denominator helpers have their SoT in the outcomeShareTone block above — only composition here.
// cross-analysis response → single verdict. status is a state, not a tone —
//   'unavailable' not received / all synthetic · 'empty' 0 in the period · 'low-n' too few samples (blocks false alarms) ·
//   'ok' | 'warn' | 'crit'. Colour goes out only via tone and is never carried in the wording.
function resolveOutcomeRate(data) {
  const total = Number(data?.total) || 0;
  const rows = new Map((data?.by_result || []).map((r) => [r.result, r]));
  const writerTotal = getWriterTotal(data);
  const breakage = getWriterCount(rows.get('fail')) + getWriterCount(rows.get('blocked'));
  const openCaveats = getWriterOpenCount(rows.get('done_with_concerns'));
  const base = { total, writerTotal, breakage, openCaveats, tone: 'neutral' };

  if (!data) return { ...base, status: 'unavailable' };
  if (total <= 0) return { ...base, status: 'empty' };
  if (writerTotal <= 0) return { ...base, status: 'unavailable' };
  if (writerTotal < LOW_N_MIN) return { ...base, status: 'low-n' };
  const tone = outcomeShareTone(breakage, writerTotal, OUTCOME_BREAKAGE_CRIT_SHARE, 'crit')
    || outcomeShareTone(openCaveats, writerTotal, OUTCOME_OPEN_CAVEAT_WARN_SHARE, 'warn')
    || 'ok';
  return { ...base, status: tone, tone };
}

window.UI = {
  Icon, Badge, getBadgeCount, EmptyState, Sparkline, MiniBars, Bar, BulletBar, StatusDot, AgentName, getAgentDisplayName, StatRow, StatNotes, DetailSurface, useDismissFocus, Popover, PopoverPanel, getTrapFocusTarget, getInertTargets, setSurfaceOpen, getTopSurface, ConfirmDialog, DESTRUCTIVE_OUTLINE_STYLE, CardHead, CardInfo, Card, CARD_SLOTS, getSlotRows, PageHeader,
  SectionLabel, Table, TableHead, TableRow, TableCell, RowActions, getTableMode, DisclosureChevron, DisclosureButton, getSeverityTone, getWorstTone, SEVERITY_RANK,
  Disclosure, getDisclosureOpen, SplitRow, SPLIT_ROW_RATIOS, SPLIT_ROW_LAYOUTS, SplitColumn,
  getRovingIndex, getRovingTabIndex, ROW_CONTROL_PROPS, getRowKeyAction, getRowFocusProps,
  Segmented, Tabs, getTabPanelProps, useMenuButton, MenuPanel, FilterTrigger, FilterBar, QuietButton, Link, BarSearch, Checkbox, Select, Stack, Cluster, MachineString, ProseText, getProseBlocks, Pagination,
  getDisplayName, hasFieldValue, DetailField, ToneGlyph, HeadStatus, AbsentValue, EMPTY_VALUE_TEXT, NOT_LOADED_TEXT,
  TrendChart, getChartTicks, getChartIndexAtRatio, getChartReadout, getChartSummary,
  getChartTickAnchor, getChartTickLayout, getChartYScale, getChartImageProps, getChartXAxisProps, ChartAxisTick, CHART_TICK_MIN_GAP_PX, CHART_TICK_CHAR_PX,
  TypeScaleStyle, toneVarColor,
  titleOf, stripHtmlTags, formatRelativeTime,
  FreshnessStamp, getFreshnessState, getFreshnessVerdict, getRegionSummary, getRegionView, hasRegionRows, RefreshButton,
  setShellBridge, getHarnessRead, PHONE_LAYOUT, getPhoneViewport,
  REMOTE_PAGE, isRemotePage, installRemoteFetch, readRemoteSession, installOwnerFetch, isSessionRefusal, getLimitedAnswer,
  getFetchError, getAttachmentName, saveFile, SANITIZE_CONFIG, ErrorDetails, getErrorCopy, FETCH_ERROR_NEXT_STEP, getReadFailureCause, getSharedFailure, getSourceFailures, RegionUnavailable, RegionCovered, getNoticePointer, LAST_KNOWN_TEXT, getHeldCause, RegionFailure, PageErrorBanner, AlertCard, AlarmRow, RetryButton, LoadingPlaceholder, SkeletonRows,
  INITIAL_REGION_STATE, putRegionRequest, putRegionKeyRequest, putRegionData, putRegionFailure,
  setDisplayTimezone, getDisplayTimezone, tzShortLabel,
  formatKstDateTime, formatKstDay, formatKstTime, formatKstDate, formatKstTimeOnDay, formatKstFull, DAY_MS, formatDayRange, getDayBefore, NoWrap, DayTokens, DateRange,
  formatUsd, formatUsdCompact, getMoneyColumnFormat, formatSpendSoFar, formatSpendMultiple, formatInt, formatTokenCompact, formatDuration, formatPct, formatDecimal,
  BADGE_TONE_META, BADGE_OVERRIDES, resolveBadge,
  DAEMON_STATUS_TONE, daemonStatusTone, daemonStatusLabel,
  RESULT_META, CLOSED_META, resolveResultMeta, LOW_N_MIN, formatPctWithDenominator,
  TONE_GLYPH, TONE_ICON, ALERT_SEVERITY_WORD, putCardFocus, isLowSample, LowSampleMark, STICKY_TH_STYLE, reviewFlagReasons, REVIEW_FLAG_REASON_ORDER, REVIEW_FLAG_REASON_META,
  outcomeShareTone, resolveOutcomeRate, OUTCOME_BREAKAGE_CRIT_SHARE, OUTCOME_OPEN_CAVEAT_WARN_SHARE,
  OUTCOME_MISSING_REPORT_WARN_SHARE,
  getOutcomeCount, getOutcomeOpenCount, getWriterTotal, getWriterOpenCount, getWriterCount,
  getViewState, getViewHash, setViewState, watchViewState,
};

// The same names as imports — every screen reads them here. window.UI above stays for the readers that are not handed an import: data/health-model.js, CardHead in this file, and the tests that stub it.
export {
  Icon, Badge, getBadgeCount, EmptyState, Sparkline, MiniBars, Bar, BulletBar, StatusDot, AgentName, getAgentDisplayName, StatRow, StatNotes, DetailSurface, useDismissFocus, Popover, PopoverPanel, getTrapFocusTarget, getInertTargets, setSurfaceOpen, getTopSurface, ConfirmDialog, DESTRUCTIVE_OUTLINE_STYLE, CardHead, CardInfo, Card, CARD_SLOTS, getSlotRows, PageHeader,
  SectionLabel, Table, TableHead, TableRow, TableCell, RowActions, getTableMode, DisclosureChevron, DisclosureButton, getSeverityTone, getWorstTone, SEVERITY_RANK,
  Disclosure, getDisclosureOpen, SplitRow, SPLIT_ROW_RATIOS, SPLIT_ROW_LAYOUTS, SplitColumn,
  getRovingIndex, getRovingTabIndex, ROW_CONTROL_PROPS, getRowKeyAction, getRowFocusProps,
  Segmented, Tabs, getTabPanelProps, useMenuButton, MenuPanel, FilterTrigger, FilterBar, QuietButton, Link, BarSearch, Checkbox, Select, Stack, Cluster, MachineString, ProseText, getProseBlocks, Pagination,
  getDisplayName, hasFieldValue, DetailField, ToneGlyph, HeadStatus, AbsentValue, EMPTY_VALUE_TEXT, NOT_LOADED_TEXT,
  TrendChart, getChartTicks, getChartIndexAtRatio, getChartReadout, getChartSummary,
  getChartTickAnchor, getChartTickLayout, getChartYScale, getChartImageProps, getChartXAxisProps, ChartAxisTick, CHART_TICK_MIN_GAP_PX, CHART_TICK_CHAR_PX,
  TypeScaleStyle, toneVarColor,
  titleOf, stripHtmlTags, formatRelativeTime,
  FreshnessStamp, getFreshnessState, getFreshnessVerdict, getRegionSummary, getRegionView, hasRegionRows, RefreshButton,
  setShellBridge, getHarnessRead, PHONE_LAYOUT, getPhoneViewport,
  REMOTE_PAGE, isRemotePage, installRemoteFetch, readRemoteSession, installOwnerFetch, isSessionRefusal, getLimitedAnswer,
  getFetchError, getAttachmentName, saveFile, SANITIZE_CONFIG, ErrorDetails, getErrorCopy, FETCH_ERROR_NEXT_STEP, getReadFailureCause, getSharedFailure, getSourceFailures, RegionUnavailable, RegionCovered, getNoticePointer, LAST_KNOWN_TEXT, getHeldCause, RegionFailure, PageErrorBanner, AlertCard, AlarmRow, RetryButton, LoadingPlaceholder, SkeletonRows,
  INITIAL_REGION_STATE, putRegionRequest, putRegionKeyRequest, putRegionData, putRegionFailure,
  setDisplayTimezone, getDisplayTimezone, tzShortLabel,
  formatKstDateTime, formatKstDay, formatKstTime, formatKstDate, formatKstTimeOnDay, formatKstFull, DAY_MS, formatDayRange, getDayBefore, NoWrap, DayTokens, DateRange,
  formatUsd, formatUsdCompact, getMoneyColumnFormat, formatSpendSoFar, formatSpendMultiple, formatInt, formatTokenCompact, formatDuration, formatPct, formatDecimal,
  BADGE_TONE_META, BADGE_OVERRIDES, resolveBadge,
  DAEMON_STATUS_TONE, daemonStatusTone, daemonStatusLabel,
  RESULT_META, CLOSED_META, resolveResultMeta, LOW_N_MIN, formatPctWithDenominator,
  TONE_GLYPH, TONE_ICON, ALERT_SEVERITY_WORD, putCardFocus, isLowSample, LowSampleMark, STICKY_TH_STYLE, reviewFlagReasons, REVIEW_FLAG_REASON_ORDER, REVIEW_FLAG_REASON_META,
  outcomeShareTone, resolveOutcomeRate, OUTCOME_BREAKAGE_CRIT_SHARE, OUTCOME_OPEN_CAVEAT_WARN_SHARE,
  OUTCOME_MISSING_REPORT_WARN_SHARE,
  getOutcomeCount, getOutcomeOpenCount, getWriterTotal, getWriterOpenCount, getWriterCount,
  getViewState, getViewHash, setViewState, watchViewState,
};
