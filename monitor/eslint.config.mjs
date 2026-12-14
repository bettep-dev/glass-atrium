// Static check for the client scripts (public/src/**/*.jsx and the plain scripts in public/src/data) — `npm run lint`.
// Each .jsx file is built as its own module (package.json → build:jsx) and loaded by public/index.html with
// type="module", so a name one file declares never reaches another: what they share goes through `window.<Name>`.
//   · bare names a file may read = the browser's own + React/ReactDOM (no-undef)
//   · `window.<Name>` = the browser's own + WINDOW_GLOBALS below, assigned only by the file listed there (monitor/window-globals)
import path from "node:path";
import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";

const SRC_DIR = path.join(import.meta.dirname, "public/src");

// Assigned by a script outside public/src (a vendored library or a loader beside index.html) → no linted file assigns it.
const OUTSIDE = [];
const TWEAKS = ["tweaks-panel.jsx"];
const PRICING = ["data/pricing.js"];

// Cross-file contract: name → the linted files that assign it. A name absent here is not shared.
const WINDOW_GLOBALS = {
	// vendored libraries (public/assets/vendor)
	Recharts: OUTSIDE,
	mermaid: OUTSIDE,
	svgPanZoom: OUTSIDE,
	hljs: OUTSIDE,
	marked: OUTSIDE,
	lucide: OUTSIDE,
	qrcode: OUTSIDE,
	// the viewer's console self-test unsets the sanitizer for one case and puts it back
	DOMPurify: ["screens/clauded-docs.jsx"],
	// loaders beside index.html: tailwind-runtime-loader.js, mermaid-elk-loader.js
	ensureDocTailwind: OUTSIDE,
	ensureElkLayout: OUTSIDE,
	// plain scripts in public/src/data
	HealthModel: ["data/health-model.js"],
	TOKEN_RATES: PRICING,
	TOKEN_RATES_DEFAULT_MODEL: PRICING,
	TOKEN_CATEGORY_RATES: PRICING,
	getTokenRate: PRICING,
	// tweaks-panel.jsx — Object.assign(window, { … })
	useTweaks: TWEAKS,
	TweaksPanel: TWEAKS,
	TweakSection: TWEAKS,
	TweakRow: TWEAKS,
	TweakSlider: TWEAKS,
	TweakToggle: TWEAKS,
	TweakRadio: TWEAKS,
	TweakSelect: TWEAKS,
	TweakText: TWEAKS,
	TweakNumber: TWEAKS,
	TweakColor: TWEAKS,
	TweakButton: TWEAKS,
	UI: ["ui.jsx"],
	// one screen component per file, read by app.jsx
	ScreenDashboard: ["screens/dashboard.jsx"],
	ScreenCost: ["screens/cost.jsx"],
	ScreenAgents: ["screens/agents.jsx"],
	ScreenOutcomes: ["screens/outcomes.jsx"],
	ScreenImprovement: ["screens/improvement.jsx"],
	ScreenWiki: ["screens/wiki.jsx"],
	ScreenArchitecture: ["screens/architecture.jsx"],
	ScreenClaudedDocs: ["screens/clauded-docs.jsx"],
	ScreenModelConfig: ["screens/model-config.jsx"],
	ScreenQueue: ["screens/queue.jsx"],
	ScreenRemoteAccess: ["screens/remote-access.jsx"],
	// improvement.jsx ⇄ improvement-instrumentation.jsx read each other at render time
	ImprovementShared: ["screens/improvement.jsx"],
	ImprovementInstrumentationView: ["screens/improvement-instrumentation.jsx"],
	ImprovementInstrumentationVerdicts: ["screens/improvement-instrumentation.jsx"],
	QueueNav: ["screens/queue.jsx"],
	// read by the node tests of the map (test/architecture.*.test.ts)
	ARCH_SELECTORS: ["screens/architecture.jsx"],
	ARCH_MAP_LABEL_DIRECTIVE: ["screens/architecture.jsx"],
	// the viewer's console self-test: its switch (set by hand in the console), its run-once mark, its results and the
	// probe its payloads set
	__claudedDocsTest: OUTSIDE,
	__claudedDocsTestRan: ["screens/clauded-docs.jsx"],
	__claudedDocsTestResults: ["screens/clauded-docs.jsx"],
	XSS_FIRED: ["screens/clauded-docs.jsx"],
};

const isWrite = (node) => {
	const parent = node.parent;
	if (parent.type === "AssignmentExpression") return parent.left === node;
	if (parent.type === "UpdateExpression") return true;
	return parent.type === "UnaryExpression" && parent.operator === "delete";
};

// `window.<Name>` (and `const { Name } = window`, `Object.assign(window, { Name })`) against WINDOW_GLOBALS.
const windowGlobalsRule = {
	meta: {
		type: "problem",
		schema: [],
		messages: {
			undeclared: "window.{{name}} is neither a browser global nor a cross-file global declared in eslint.config.mjs (WINDOW_GLOBALS).",
			foreignWrite: "window.{{name}} is assigned here, but eslint.config.mjs (WINDOW_GLOBALS) lists other files as its source: {{owners}}.",
			neverAssigned: "eslint.config.mjs (WINDOW_GLOBALS) lists this file as the source of window.{{name}}, but the file never assigns it.",
		},
	},
	create(context) {
		const file = path.relative(SRC_DIR, context.filename).split(path.sep).join("/");
		const written = new Set();

		// a parameter or local named `window` is not the page's
		const isPageWindow = (node) => {
			if (node.type !== "Identifier" || node.name !== "window") return false;
			for (let scope = context.sourceCode.getScope(node); scope; scope = scope.upper) {
				const variable = scope.set.get("window");
				if (variable) return variable.defs.length === 0;
			}
			return true;
		};

		const check = (node, name, isAssigned) => {
			if (isAssigned) written.add(name);
			if (!Object.hasOwn(WINDOW_GLOBALS, name)) {
				if (!Object.hasOwn(globals.browser, name)) context.report({ node, messageId: "undeclared", data: { name } });
				return;
			}
			const owners = WINDOW_GLOBALS[name];
			if (isAssigned && !owners.includes(file)) {
				context.report({ node, messageId: "foreignWrite", data: { name, owners: owners.join(", ") || "a script outside public/src" } });
			}
		};

		const getKeyName = (property) => {
			if (property.type !== "Property") return null;
			if (!property.computed && property.key.type === "Identifier") return property.key.name;
			return property.key.type === "Literal" && typeof property.key.value === "string" ? property.key.value : null;
		};

		const checkKeys = (properties, isAssigned) => {
			for (const property of properties) {
				const name = getKeyName(property);
				if (name !== null) check(property, name, isAssigned);
			}
		};

		return {
			MemberExpression(node) {
				if (!isPageWindow(node.object)) return;
				// a name only known at run time (window[name]) is outside a static check
				if (node.computed && !(node.property.type === "Literal" && typeof node.property.value === "string")) return;
				check(node, node.computed ? node.property.value : node.property.name, isWrite(node));
			},
			VariableDeclarator(node) {
				if (node.id.type === "ObjectPattern" && node.init && isPageWindow(node.init)) checkKeys(node.id.properties, false);
			},
			CallExpression(node) {
				const { callee, arguments: args } = node;
				const isObjectAssign = callee.type === "MemberExpression" && !callee.computed && callee.object.name === "Object" && callee.property.name === "assign";
				if (!isObjectAssign || args.length === 0 || !isPageWindow(args[0])) return;
				for (const source of args.slice(1)) {
					if (source.type === "ObjectExpression") checkKeys(source.properties, true);
				}
			},
			"Program:exit"(node) {
				for (const [name, owners] of Object.entries(WINDOW_GLOBALS)) {
					if (owners.includes(file) && !written.has(name)) context.report({ node, messageId: "neverAssigned", data: { name } });
				}
			},
		};
	},
};

export default [
	{
		files: ["public/src/**/*.jsx", "public/src/data/*.js"],
		linterOptions: { reportUnusedDisableDirectives: "error" },
		languageOptions: {
			ecmaVersion: 2022,
			sourceType: "script",
			parserOptions: { ecmaFeatures: { jsx: true } },
			// React and ReactDOM are the UMD builds index.html loads before every dist script; nothing else is read bare
			globals: { ...globals.browser, React: "readonly", ReactDOM: "readonly" },
		},
		plugins: {
			"react-hooks": reactHooks,
			monitor: { rules: { "window-globals": windowGlobalsRule } },
		},
		rules: {
			...js.configs.recommended.rules,
			"no-undef": "error",
			// `_name` = kept on purpose (a caught error nobody reads, a positional argument); `{ dropped, ...rest }` = the
			// usual way to leave a key out of `rest`
			"no-unused-vars": [
				"error",
				{
					vars: "all",
					args: "after-used",
					caughtErrors: "all",
					ignoreRestSiblings: true,
					varsIgnorePattern: "^_",
					argsIgnorePattern: "^_",
					caughtErrorsIgnorePattern: "^_",
					destructuredArrayIgnorePattern: "^_",
				},
			],
			// hooks are aliased per file (useStateQ, useEffectAR, useS …) — the rule keys on the `use` + capital prefix, so it sees them
			"react-hooks/rules-of-hooks": "error",
			// exhaustive-deps stays off: it reads none of the aliased hooks by default (2 findings), and told about them it
			// reports 159, 121 of them only state setters and refs it cannot tell are stable through an alias; the rest would
			// change when an effect re-runs. The plugin's compiler rules are not enabled either.
			"monitor/window-globals": "error",
		},
	},
	{
		// the document list marks search hits with \u0001 / \u0002 sentinels and matches them on purpose
		files: ["public/src/screens/clauded-docs.jsx"],
		rules: { "no-control-regex": "off" },
	},
];
