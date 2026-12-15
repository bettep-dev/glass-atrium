// Display-only mirror of token prices ($ / 1M tokens) — the price SoT is hooks/pricing.json; this table is a copy.
// Consumed by cost.jsx · no magic-number copies in JSX · when a SoT row changes this table must change too, or it drifts.
// cost.jsx imports the names below; the same four also sit on window, where test/client.df24-df25-df29.unit.test.ts reads them.
// Sources https://www.anthropic.com/pricing · https://docs.anthropic.com/en/docs/about-claude/models/all-models

const TOKEN_RATES = {
  // claude-fable-5 family — matches the verified DB cost vector (F28)
  // 5-2: vendor-quoted on all four fields
  // 5-1 is the value the litellm overlay brought in · not a vendor quote — cache_read is the only field that differs from the fable-5 family price (1.00)
  'claude-fable-5-2':   { input:  8.00, output: 40.00, cache_read: 0.20,  cache_creation: 10.00 },
  'claude-fable-5-1':   { input: 10.00, output: 50.00, cache_read: 0.25,  cache_creation: 12.50 },
  'claude-fable-5':     { input: 10.00, output: 50.00, cache_read: 1.00,  cache_creation: 12.50 },

  // claude-opus-5 — priced separately from the opus-4-x generation, so it keeps its own row rather than relying on family-prefix matching
  // 5-5 is cheaper than opus-5 on every field — without its own row it would resolve to the opus-5 prefix and be billed on every field (cache_read 2.5x)
  'claude-opus-5-5':    { input:  4.00, output: 20.00, cache_read: 0.20,  cache_creation:  5.00 },
  'claude-opus-5':      { input:  5.00, output: 25.00, cache_read: 0.50,  cache_creation:  6.25 },

  // claude-opus-4-x family — 1:1 with the SoT rows (except claude-opus-4, see below)
  'claude-opus-4-8':    { input:  5.00, output: 25.00, cache_read: 0.50,  cache_creation:  6.25 },
  'claude-opus-4-7':    { input:  5.00, output: 25.00, cache_read: 0.50,  cache_creation:  6.25 },
  // without its own key it would longest-prefix match the claude-opus-4 stem and return opus-4.0 generation prices
  'claude-opus-4-6':    { input:  5.00, output: 25.00, cache_read: 0.50,  cache_creation:  6.25 },
  'claude-opus-4-5':    { input:  5.00, output: 25.00, cache_read: 0.50,  cache_creation:  6.25 },
  // the SoT has no claude-opus-4 row, so it cannot be verified from in-repo evidence → a conservative hold value, not a factual claim
  // the server's pricing_loader._find_family_latest resolves this key to the latest opus family ($5/$25), so the values diverge
  // harmless for now since core.cost_events has 0 claude-opus-4* rows
  'claude-opus-4':      { input: 15.00, output: 75.00, cache_read: 1.50,  cache_creation: 18.75 },

  // claude-sonnet-5 — 1:1 with the SoT row (a single row with no tier → same price for every date) · the monitor/test/model-config.route.test.ts fixture uses the same notation
  // 5-5 matches sonnet-5 on every field — its own row exists to keep SoT 1:1 parity (pinned by the OWN_ROW_IDS test)
  'claude-sonnet-5-5':  { input:  2.00, output: 10.00, cache_read: 0.20,  cache_creation:  2.50 },
  'claude-sonnet-5':    { input:  2.00, output: 10.00, cache_read: 0.20,  cache_creation:  2.50 },

  // claude-sonnet-4-x family
  'claude-sonnet-4-7':  { input:  3.00, output: 15.00, cache_read: 0.30,  cache_creation:  3.75 },
  'claude-sonnet-4-6':  { input:  3.00, output: 15.00, cache_read: 0.30,  cache_creation:  3.75 },
  'claude-sonnet-4-5':  { input:  3.00, output: 15.00, cache_read: 0.30,  cache_creation:  3.75 },
  'claude-sonnet-4':    { input:  3.00, output: 15.00, cache_read: 0.30,  cache_creation:  3.75 },

  // claude-haiku-5 — prompt-length limit of this rate: hooks/pricing.json _comment
  'claude-haiku-5-5':   { input:  0.10, output:  0.50, cache_read: 0.01,  cache_creation:  0.125 },

  // claude-haiku-4-x family — date-suffixed key aligns to the haiku family rate
  'claude-haiku-4-5-20251001': { input: 1.00, output: 5.00, cache_read: 0.10, cache_creation: 1.25 },
  'claude-haiku-4-7':   { input:  1.00, output:  5.00, cache_read: 0.10,  cache_creation:  1.25 },
  'claude-haiku-4-5':   { input:  1.00, output:  5.00, cache_read: 0.10,  cache_creation:  1.25 },
  'claude-haiku-4':     { input:  1.00, output:  5.00, cache_read: 0.10,  cache_creation:  1.25 },
};

// Model id → price lookup (may miss → null · get contract: does not throw).
// Exact key first, otherwise family-prefix matching — resolves a date-suffixed id (e.g. claude-opus-4-8-20260101)
// to the family stem (claude-opus-4-8) to prevent a silent rate-miss (rate=1 COUNT fallback).
// Boundary matching ('-' separator) picks the longest prefix so claude-opus-4 does not wrongly capture claude-opus-4-8.
function getTokenRate(model) {
  if (!model) return null;
  const rates = TOKEN_RATES;
  if (rates[model]) return rates[model];

  // context-variant suffixes such as '[1m]' are routing markers · price unchanged — prefix-scanning with them attached
  // skips the own row and matches the parent family row (same rule as normalize_model_key in hooks/lib/pricing_loader.py)
  const base = model.split('[')[0];

  let best = null;
  for (const key of Object.keys(rates)) {
    if (base === key || base.startsWith(key + '-')) {
      if (best === null || key.length > best.length) best = key;
    }
  }
  return best === null ? null : rates[best];
}

// Reference mid-tier model — kept for future per-model rate consumers (cost calculation uses the API cost_usd)
const TOKEN_RATES_DEFAULT_MODEL = 'claude-sonnet-4-5';

// Token category meta — 1:1 with cost.jsx TOKEN_CATEGORIES + the ModelCostChart mapping · rendered in row order
// a single --cat-1~4 set so the TokenCategory / TokenStacked / ModelCost cards use the same colour for the same category
const TOKEN_CATEGORY_RATES = [
  { key: 'input_tokens',          rateKey: 'input',          label: 'Input',       colorVar: '--cat-3' },
  { key: 'output_tokens',         rateKey: 'output',         label: 'Output',      colorVar: '--cat-4' },
  { key: 'cache_read_tokens',     rateKey: 'cache_read',     label: 'Cache read',  colorVar: '--cat-2' },
  { key: 'cache_creation_tokens', rateKey: 'cache_creation', label: 'Cache write', colorVar: '--cat-1' },
];

window.TOKEN_RATES = TOKEN_RATES;
window.getTokenRate = getTokenRate;
window.TOKEN_RATES_DEFAULT_MODEL = TOKEN_RATES_DEFAULT_MODEL;
window.TOKEN_CATEGORY_RATES = TOKEN_CATEGORY_RATES;

export {
  TOKEN_RATES,
  getTokenRate,
  TOKEN_RATES_DEFAULT_MODEL,
  TOKEN_CATEGORY_RATES,
};
