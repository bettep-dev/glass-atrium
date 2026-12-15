// Pieces both Learning views draw with: the status glyph (SymI) and the confidence verdict (confidenceBadgeMetaI).
// improvement.jsx and improvement-instrumentation.jsx both import them from here, so neither screen file
// reads the other through window and the two do not import each other.
import { Icon, TONE_GLYPH, TONE_ICON, formatPct } from "../ui.js";

// Render-context symbol character → Icon name (FIX-D/E centralisation) — status glyph SoT.
// Not covered (deliberately excluded): comment arrows (→) · outcomes pagination dash · diff-line (+/−) vocabulary
//   · drawer text fields that DetailBodyI forces through String() (inserting an Icon regresses to "[object Object]", FIX-A).
const SYMBOL_ICON_I = {
	"✓": "check",
	"⚠": "warn",
	"✕": "x",
	"×": "x",
	ℹ: "info",
	"⏸": "pause",
	"↻": "refresh",
	"○": "circle",
	"＋": "plus",
	"−": "minus",
};

// Symbol → Icon render (keeps the colour+symbol+text triple encoding · aria-hidden decoration is the Icon default).
// The tone colour is inherited via className (currentColor) · align-middle aligns vertically in both text flow and flex.
// Map miss → falls back to a span with the original glyph (regression-safe — unregistered symbols do not break either).
function SymI({ s, size = 13, className = "" }) {
	const name = SYMBOL_ICON_I[s];
	if (!name)
		return (
			<span aria-hidden="true" className={className}>
				{s}
			</span>
		);
	return (
		<Icon
			name={name}
			size={size}
			className={`align-middle ${className}`.trim()}
		/>
	);
}

// confidence_observed → canonical 4-badge dual-encoded mapping.
// NULL/undefined → ℹ "n/a" — the instrumentation view's uncomputed average (the proposal card omits the chip entirely). `tone` = text class.
function confidenceBadgeMetaI(value) {
	// tone → symbol/icon has a single source in the registry (TONE_GLYPH/TONE_ICON) — local tone/symbol map removed.
	const build = (tone, label, titleHint) => ({
		tone: `text-${tone}`,
		symbol: TONE_GLYPH[tone],
		icon: TONE_ICON[tone],
		label,
		titleHint,
	});
	if (!isConfidenceMeasuredI(value)) return build("info", "n/a", "Not measured for this suggestion");
	const v = Number(value);
	const pct = formatPct(v * 100);
	if (v >= 0.7) return build("ok", `Confidence ${pct}`, `${v.toFixed(4)} (high)`);
	if (v >= 0.4) return build("warn", `Confidence ${pct}`, `${v.toFixed(4)} (medium)`);
	return build("crit", `Confidence ${pct}`, `${v.toFixed(4)} (low)`);
}

function isConfidenceMeasuredI(value) {
	return value !== null && value !== undefined && !Number.isNaN(Number(value));
}

export { SymI, confidenceBadgeMetaI, isConfidenceMeasuredI };
