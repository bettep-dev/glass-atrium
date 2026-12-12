// Static build of the shell's Tailwind CSS: `npm run build:css` → public/styles/tailwind.css (committed).
// The theme is public/tailwind-config.js, evaluated here as the browser would run it, so the static file and
// the document viewer's runtime read one theme. test/tailwind.static-css.unit.test.ts rebuilds and compares.
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const vm = require("node:vm");

const window = {};
vm.runInNewContext(readFileSync(resolve(__dirname, "public", "tailwind-config.js"), "utf8"), { window });

// theme colours a tone variable picks at run time (`text-${tone}` in ui.jsx and the screens) → no literal for the scan to find
const TONE_COLORS = Object.keys(window.TAILWIND_CONFIG.theme.extend.colors);

module.exports = {
  ...window.TAILWIND_CONFIG,
  content: [resolve(__dirname, "public", "index.html"), resolve(__dirname, "public", "src", "**", "*.{js,jsx}")],
  safelist: TONE_COLORS.map((color) => `text-${color}`),
};
