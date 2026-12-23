// P1-1 — the shared mermaid runtime config (public/mermaid-config.js), read as the
// one source both viewer surfaces initialize from.
// Runner: npx tsx --test test/mermaid-config.contract.test.ts
//
// Three claims, none of which the others cover: the two keys the ELK proof and the
// fallback-warning watch stand on carry the values those harnesses assume, authored
// diagram text is rendered at a security level that strips script, and the per-type
// width contract covers every adopted diagram type.
//
// Browserless: the config is a classic script assigning one global, so a bare
// `window` stub evaluates it — no chromium, no network, runs on every leg.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import { evaluateMermaidConfig } from "./lib/mermaid-config-source.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const MONITOR_ROOT = resolve(HERE, "..");
const DECLARATION_PATH = resolve(MONITOR_ROOT, "src/server/clauded-docs/diagram-types.json");

// mermaid's fallback warning never appears at logLevel 4 or above, since log.warn is a no-op there.
const WARN_LOG_LEVEL = 3;

// Adopted type declaration (diagram-types.json) → config key. mermaid reads useMaxWidth separately per type.
const TYPE_CONFIG_KEY = new Map<string, string>([
	["flowchart", "flowchart"],
	["sequenceDiagram", "sequence"],
	["stateDiagram-v2", "state"],
	["erDiagram", "er"],
	["classDiagram", "class"],
	["gitGraph", "gitGraph"],
	["C4", "c4"],
]);

const config = evaluateMermaidConfig();

test("P1-1 the config carries the ELK default and the log level the warning watch needs", () => {
	assert.equal(config.layout, "elk", "the shared config is what promotes ELK to every diagram (ADR-5)");
	assert.equal(config.logLevel, WARN_LOG_LEVEL, "logLevel above warn makes every 'zero fallback warnings' claim vacuous");
	assert.equal(config.theme, "dark");
	assert.equal(config.startOnLoad, false, "both surfaces render explicitly");
});

test("P1-1 authored diagram text is rendered at a level that strips script", () => {
	// Diagram source comes from a document body an LLM uploaded through the POST API. The text inside
	// <pre class="mermaid"> reaches the renderer without passing through sanitize.ts — the export reads
	// it straight from the stored body and only decodes entities (html-export.ts extractMermaidSources).
	// So this value is the setting that governs that text. Only 'loose' skips mermaid's script-stripping
	// pre-pass entirely and turns click callbacks on (mermaid 11 sanitizeMore / setClickFun). 'antiscript'
	// runs DOMPurify yet keeps htmlLabels, so a <br/> in a label survives — that is decided by
	// getEffectiveHtmlLabels, independently of securityLevel.
	assert.notEqual(
		config.securityLevel,
		"loose",
		"'loose' hands LLM-authored diagram text to the renderer with mermaid's script-stripping pre-pass skipped",
	);
	assert.equal(
		config.securityLevel,
		"antiscript",
		"antiscript is the level that strips script and disables click callbacks while keeping HTML labels",
	);
});

test("P1-1 every adopted diagram type carries the useMaxWidth:false width contract", () => {
	const declaration = JSON.parse(readFileSync(DECLARATION_PATH, "utf8")) as { adopted: { type: string }[] };
	const missing = declaration.adopted
		.map((entry) => entry.type)
		.map((type) => {
			const key = TYPE_CONFIG_KEY.get(type);
			assert.ok(key, `adopted type ${type} has no config key in this test's map`);
			return [type, config[key] as Record<string, unknown> | undefined] as const;
		})
		.filter(([, block]) => block?.useMaxWidth !== false);
	assert.deepStrictEqual(
		missing.map(([type]) => type),
		[],
		"useMaxWidth true makes mermaid stamp an inline max-width that beats the container rule",
	);
});
