// Tailwind theme of the monitor shell — one source for the two readers:
//   · tailwind.config.cjs (npm run build:css) evaluates this file and compiles public/styles/tailwind.css from it
//   · tailwind-runtime-loader.js hands it to the vendored Tailwind runtime, which the document viewer starts
//     only for a stored body whose markup carries its own utility classes
// A classic script assigning one global, so both read it without a module loader. Editing it means
// running `npm run build:css` — test/tailwind.static-css.unit.test.ts fails while the CSS is stale.
(function () {
  "use strict";

  // one role-gap map for gap, margin and space → the --gap-* family of tokens.css, page excluded (padding only)
  const roleGaps = {
    "header":        "var(--gap-header)",
    "section":       "var(--gap-section)",
    "block":         "var(--gap-block)",
    "group-above":   "var(--gap-group-above)",
    "group-below":   "var(--gap-group-below)",
    "label":         "var(--gap-label)",
    "label-inline":  "var(--gap-label-inline)",
    "stack":         "var(--gap-stack)",
    "list":          "var(--gap-list)",
    "control":       "var(--gap-control)",
    "control-group": "var(--gap-control-group)",
    "chart-cell":    "var(--gap-chart-cell)",
  };

  window.TAILWIND_CONFIG = {
    theme: {
      extend: {
        fontFamily: {
          sans: ["Pretendard Variable", "Pretendard", "ui-sans-serif", "system-ui"],
          mono: ["JetBrains Mono", "ui-monospace", "SFMono-Regular", "monospace"],
        },
        colors: {
          surface: { DEFAULT: "rgb(var(--surface) / <alpha-value>)" },
          elev:    { DEFAULT: "rgb(var(--elev) / <alpha-value>)" },
          sunken:  { DEFAULT: "rgb(var(--sunken) / <alpha-value>)" },
          line:    { DEFAULT: "rgb(var(--line) / <alpha-value>)" },
          ink:     { DEFAULT: "rgb(var(--ink) / <alpha-value>)" },
          dim:     { DEFAULT: "rgb(var(--dim) / <alpha-value>)" },
          faint:   { DEFAULT: "rgb(var(--faint) / <alpha-value>)" },
          accent:  { DEFAULT: "rgb(var(--accent) / <alpha-value>)" },
          crit:    { DEFAULT: "rgb(var(--crit) / <alpha-value>)" },
          warn:    { DEFAULT: "rgb(var(--warn) / <alpha-value>)" },
          ok:      { DEFAULT: "rgb(var(--ok) / <alpha-value>)" },
          info:    { DEFAULT: "rgb(var(--info) / <alpha-value>)" },
          data:    { DEFAULT: "rgb(var(--data) / <alpha-value>)" },
        },
        // role keys → tokens.css role tokens; padding holds the two insets, every other kind is atom-owned
        // no key named "card" → it would collide with base.css .gap-card
        padding: {
          "page":     "var(--gap-page)",
          "card-pad": "var(--card-pad)",
        },
        gap:    roleGaps,
        margin: roleGaps,
        space:  roleGaps,
      },
    },
  };
})();
