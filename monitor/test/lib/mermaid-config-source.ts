// The shared mermaid runtime config (public/mermaid-config.js) as the test suites see it:
// one read of the file, one evaluation of it. Five suites had each grown their own copy of
// the same three lines — a stub, a `new Function`, a truthiness assert — so a change to how
// the config is loaded had five sites to find, and a dynamic-evaluation review had five
// shapes to read instead of one.
//
// The file is a classic script assigning a single global, so evaluating it needs no browser:
// a bare `window` stub is the whole environment it asks for.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const MONITOR_ROOT = resolve(HERE, "..", "..");

/** The file viewer and export read together. Points to the same file as html-export.ts's MERMAID_CONFIG_PATH. */
const MERMAID_CONFIG_SOURCE_PATH = resolve(MONITOR_ROOT, "public/mermaid-config.js");

/** That file's raw text — read only once. Reading copies in two places creates room for the two to diverge. */
export const MERMAID_CONFIG_SOURCE = readFileSync(MERMAID_CONFIG_SOURCE_PATH, "utf8");

/** Shape of the global the config file assigns. Per-adopted-type blocks are taken via an index signature. */
export interface MermaidConfig {
	startOnLoad: boolean;
	logLevel: number;
	theme: string;
	securityLevel: string;
	layout: string;
	elk: Record<string, unknown>;
	themeVariables: Record<string, unknown>;
	[key: string]: unknown;
}

/**
 * Evaluates the config script exactly as the page does and gathers the global — writing values into the test makes that copy drift.
 * With an argument it evaluates that raw text (e.g. the text export injects); without one it evaluates the file on disk.
 */
export function evaluateMermaidConfig(source: string = MERMAID_CONFIG_SOURCE): MermaidConfig {
	// SECURITY: the single `new Function` (same-realm, unsandboxed) site under monitor/test — the
	// vm.runInContext evaluations elsewhere (test/client-sandbox.ts and the client unit suites that
	// call it) are sandboxed, a different shape, and the paragraph below is why this one is not one
	// of them. core-security bans dynamic execution of EXTERNAL input; this input is a repo-owned
	// static asset — either public/mermaid-config.js itself or the text the export injects from
	// that same file — never user-supplied and never fetched. Keep it to this one site: a second
	// copy is a second shape a reviewer has to read.
	//
	// node:vm would sandbox this further, but not for free: each context is its own realm, so
	// two configs evaluated that way carry two different Object.prototypes and the parity
	// suite's deepStrictEqual on them fails on prototype identity alone. Same-realm evaluation
	// is what that comparison is written against.
	const windowStub: Record<string, unknown> = {};
	new Function("window", source)(windowStub);

	const config = windowStub.MERMAID_CONFIG;
	assert.ok(
		config !== null && typeof config === "object",
		"public/mermaid-config.js must assign window.MERMAID_CONFIG",
	);
	return config as MermaidConfig;
}

/**
 * One string value of themeVariables. Writing colors into the test makes that copy drift, so it is read directly from the SoT.
 */
export function getMermaidThemeValue(key: string): string {
	const value = evaluateMermaidConfig().themeVariables[key];
	assert.ok(
		typeof value === "string" && value !== "",
		`the shared config must define themeVariables.${key}`,
	);
	return value;
}
