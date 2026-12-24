// Screen 12 — Models & budgets (/api/model-config single GET fetch + explicit Save PUT).
// Layout: header sync token → model ledger | per-call budget cap ledger (side by side at xl).
// DB (saved target) = UI SoT · actual = measured at the consumption point — a gap shows as a drift warning glyph + word.
// Budget = per-call HARD CAP (claude -p --max-budget-usd), not a monthly billing cap under the OAuth subscription → stops a single runaway call.
// Hooks MC-suffix aliased → no window-scope collision.
import {
  AgentName, AlarmRow, AlertCard, Badge, Card, Checkbox, DetailSurface, EMPTY_VALUE_TEXT, EmptyState, FreshnessStamp,
  INITIAL_REGION_STATE, Icon, Link, MachineString, NOT_LOADED_TEXT, PageHeader, RefreshButton, RegionUnavailable,
  SectionLabel, Select, SkeletonRows, SplitColumn, SplitRow, Stack, TONE_GLYPH, Table, TableCell, TableRow,
  TypeScaleStyle, formatKstTime, getAgentDisplayName, getDisplayName, getErrorCopy, getFetchError, getFreshnessVerdict,
  getRowFocusProps, putRegionData, putRegionFailure, putRegionRequest,
} from "../ui.js";

const {
	useState: useStateMC,
	useEffect: useEffectMC,
	useRef: useRefMC,
	useMemo: useMemoMC,
	useCallback: useCallbackMC,
} = React;

// Success toast duration — 2s, top-right. Same intent as clauded-docs TOAST_DURATION.
const TOAST_DURATION_MS_MC = 2000;

// Validation constants — client mirror of the server SoT (routes/model-config.ts consts module). Must be kept in sync on change.
// The known-model list is not a constant mirror; it consumes GET known_models (derived by the server from the pricing.json SoT)
// as-is, and offers no bare alias (opus/sonnet/haiku).
// free-text escape hatch — lowercase alnum first + alnum/dot/hyphen/bracket ≤128 (PUT validation contract).
const FREE_TEXT_MODEL_RE_MC = /^[a-z0-9][a-z0-9.\-[\]]{0,127}$/;
// Every USD knob (per-call caps, per-cycle ceiling) = exactly a 2-decimal string (mirrors the server BUDGET_VALUE_PATTERN).
// Per-call cap passed verbatim as --max-budget-usd (daemon_config.py) → the JSON number 0.5 would lose its trailing zero and break the CLI cap.
const BUDGET_RE_MC = /^\d+\.\d{2}$/;
const BUDGET_MIN_USD_MC = 0.05;
const BUDGET_MAX_USD_MC = 50.0;
// Mirror of the shipped default per-call cap — server BUDGET_SEED_DEFAULT_USD (same value as the DB seed row + daemon_config.py
// _FALLBACK). It is the value an operator who never touched the field is actually running, so
// the placeholder of an empty input must advertise it.
const BUDGET_SEED_DEFAULT_MC = "10.00";
// Tier-knob mirrors of the server SoT (model-config-consts EFFORT_LEVELS / OUTPUT_CAP_PATTERN) — keep in sync.
const EFFORT_LEVELS_MC = ["low", "medium", "high", "xhigh", "max"];
const OUTPUT_CAP_RE_MC = /^[1-9][0-9]{0,5}$/;
const EFFORT_LEVEL_OPTIONS_MC = EFFORT_LEVELS_MC.map((level) => ({ key: level, label: level }));
// Per-cycle ceiling — the client's copy of the server rule (model-config-consts → validateCycleBudgetValue): the BUDGET_RE_MC shape,
// at most 4 integer digits once leading zeros are dropped, at least the minimum. The server is the authority;
// test/model-config.client.unit.test.ts holds the two to the same verdict.
const CYCLE_BUDGET_MAX_INTEGER_DIGITS_MC = 4;
const CYCLE_BUDGET_MIN_USD_MC = 0.05;

function isCycleBudgetValueMC(value) {
	if (!BUDGET_RE_MC.test(value)) return false;
	const integerDigits = value.split(".", 1)[0].replace(/^0+(?=\d)/, "");
	return integerDigits.length <= CYCLE_BUDGET_MAX_INTEGER_DIGITS_MC && Number.parseFloat(value) >= CYCLE_BUDGET_MIN_USD_MC;
}
const NO_CEILING_LABEL_MC = "No ceiling";
// What an unset knob ('inherit' → key removed) runs at: no --effort flag / no output-cap env.
const CLI_DEFAULT_LABEL_MC = "CLI default";
const EFFORT_FLAG_MC = "--effort";
const OUTPUT_CAP_ENV_MC = "CLAUDE_CODE_MAX_OUTPUT_TOKENS";

const CUSTOM_OPTION_MC = "__custom__";

// One-line capability description per model — secondary label of the radio-card option. A derived display value absent from the GET response, so a UI constant.
const MODEL_CAP_MC = {
	"claude-opus-5-6": "Latest Opus — agentic coding, long-horizon work",
	"claude-opus-5-5": "Prior Opus — agentic coding, superseded by 5.6",
	"claude-opus-5": "Prior Opus — agentic coding, superseded by 5.5",
	"claude-fable-5-2": "Latest Fable — highest capability, deep reasoning, long-horizon agents",
	"claude-fable-5-1": "Prior Fable — deep reasoning, superseded by 5.2",
	"claude-fable-5": "Prior Fable — deep reasoning, superseded by 5.1",
	"claude-opus-4-8": "Strong default — implementation, review, design",
	"claude-sonnet-5-6": "Latest Sonnet — balanced speed/cost",
	"claude-sonnet-5-5": "Prior Sonnet — balanced speed/cost, superseded by 5.6",
	"claude-sonnet-5": "Prior Sonnet — balanced speed/cost, superseded by 5.5",
	"claude-sonnet-4-6": "Balanced — fast turnaround on mid-complexity work",
	"claude-haiku-4-5": "Fastest / cheapest — simple, repetitive file ops",
};
// Domain display meta — label/full description
// (a derived display value absent from the GET response, so kept as a UI constant).
const DOMAIN_META_MC = {
	"model.daemon_cycle_worker": {
		label: "Self-improve and wiki compile",
		desc: "Drafts self-improve proposals, runs pre-verify and summarizes wiki notes",
		source: "daemon-config.json",
		editable: true,
	},
};

// Table row order — unknown domains (when the server was extended first) are appended as-is (no silent drop).
const DOMAIN_ORDER_MC = ["model.daemon_cycle_worker"];

// Take-effect timing — GET apply_mode → "Applies <when>" header meta; desc = the caveat the drawer carries.
const APPLY_MODE_META_MC = {
	"next-spawn": {
		when: "at next spawn",
		desc: "Saved now — a running agent keeps its current model until it next spawns",
	},
	"next-cycle": {
		when: "at next cycle",
		desc: "Saved now — the daemon picks it up on its next cycle",
	},
	"tmux-restart": {
		when: "after tmux restart",
		desc: "Saved now — the tmux session must restart before it is used",
	},
	immediate: {
		when: "immediately",
		desc: "In force as soon as the save lands",
	},
};
// The daemon reads daemon-config.json once per cycle → every daemon card's head timing, read or not
const DAEMON_APPLY_MODE_MC = "next-cycle";

const SYNC_META_MC = {
	drift: {
		label: "Drift",
		tone: "warn",
		desc: "daemon-config.json differs from the saved settings — press Save again to retry the write",
	},
	"file-missing": {
		label: "File missing",
		tone: "warn",
		desc: "daemon-config.json was not found — press Save to recreate it",
	},
	// DB without the migration applied — the renamed domain's value was read from the old-key row.
	// Even if the file and the value happen to match, do not show in sync (no hollow green over a missing row).
	"pending-migration": {
		label: "Pending migration",
		tone: "warn",
		desc: "these values are being read from the pre-rename config rows — run `glass-atrium db-setup` to complete the rename",
	},
	"file-invalid": {
		label: "Rejected value",
		tone: "warn",
		desc: "daemon-config.json holds a call-tier value the daemon rejects — every daemon cycle stops until Save rewrites it",
	},
};

// Budget domain display meta — label/full description. key = GET budgets[].domain (BudgetDomainKey).
// Unknown keys (server extended first) render as-is with fallback meta (no silent drop).
const BUDGET_META_MC = {
	"budget.worker_max_usd": {
		label: "Generation and wiki compile",
		desc: "One cap for both calls",
		source: "daemon-config.json",
	},
	"budget.pre_verify_max_usd": {
		label: "Pre-verify",
		desc: "Read by the pre-verify step only",
		source: "daemon-config.json",
	},
};

// Tier-knob display meta — key = GET tiers[].domain; kind picks the control and the client check.
// Labels name the self-improve calls only: wiki compile reads neither knob.
const TIER_META_MC = {
	"tier.worker_effort": {
		label: "Generation effort",
		desc: `Default: no ${EFFORT_FLAG_MC} flag`,
		machine: EFFORT_FLAG_MC,
		note: "With no flag, the settings or model default governs the call",
		kind: "effort",
		source: "daemon-config.json",
	},
	"tier.pre_verify_effort": {
		label: "Pre-verify effort",
		desc: `Default: no ${EFFORT_FLAG_MC} flag`,
		machine: EFFORT_FLAG_MC,
		note: "Keep pre-verify at or above the generation level",
		kind: "effort",
		source: "daemon-config.json",
	},
	"tier.worker_max_output_tokens": {
		label: "Generation output tokens",
		desc: `Sets ${OUTPUT_CAP_ENV_MC}`,
		machine: OUTPUT_CAP_ENV_MC,
		note: "The CLI silently lowers a value above the model's own limit",
		kind: "output-cap",
		source: "daemon-config.json",
	},
	"tier.pre_verify_max_output_tokens": {
		label: "Pre-verify output tokens",
		desc: `Sets ${OUTPUT_CAP_ENV_MC} for pre-verify`,
		machine: OUTPUT_CAP_ENV_MC,
		note: `Blank = ${CLI_DEFAULT_LABEL_MC}`,
		kind: "output-cap",
		source: "daemon-config.json",
	},
	"tier.cycle_max_budget_usd": {
		label: "Self-improve budget per cycle",
		desc: "Counts each call at its per-call cap; agents past the ceiling wait for the next cycle",
		machine: "cycle_max_budget_usd",
		note: `Blank = ${NO_CEILING_LABEL_MC}`,
		kind: "cycle-budget",
		unsetLabel: NO_CEILING_LABEL_MC,
		source: "daemon-config.json",
	},
};

// One daemon row: control cell 3.5 + 32 control + 4 + the 24 line slot + 3.5, plus the 1 rule → skeleton rows hold it until the read lands.
const LEDGER_ROW_HEIGHT_MC = 68;
// PUT validation answers name the rejected field — kept longer than a GET error body for Details.
const SAVE_ERROR_BODY_MAX_MC = 300;

// Table row order — unknown domains are appended as-is.
const BUDGET_ORDER_MC = ["budget.worker_max_usd", "budget.pre_verify_max_usd"];

// Ledger anchors — a failed read's Retry hands focus to the model ledger.
const MODELS_SECTION_ID_MC = "mc-models";

// PUT group → the GET rows carrying its saved targets; one list drives every form helper.
const FORM_GROUP_ROWS_MC = { models: "domains", budgets: "budgets", tiers: "tiers" };
const FORM_GROUPS_MC = Object.keys(FORM_GROUP_ROWS_MC);

function ScreenModelConfig({ onUnsavedInput, onSaveProblem }) {

	const [configState, setConfigState] = useStateMC(INITIAL_REGION_STATE);
	// form = edit buffer { models, budgets, tiers }, each keyed by GET domain → mirrors GET desired.
	const [form, setForm] = useStateMC(null);
	const [saving, setSaving] = useStateMC(false);
	const [saveError, setSaveError] = useStateMC(null);
	const [surfaceProblem, setSurfaceProblem] = useStateMC(null);
	const [refreshTick, setRefreshTick] = useStateMC(0);
	const [asOfAt, setAsOfAt] = useStateMC(null);
	const [toast, setToast] = useStateMC(null); // { tone, message }
	// discardConfirm = Discard confirmation dialog gate (destructive = edits lost).
	const [discardConfirm, setDiscardConfirm] = useStateMC(false);

	const abortRef = useRefMC(null);
	// committed read the form buffer was edited against → a landing refresh can tell edits from stale values
	const configDataRef = useRefMC(null);
	const toastTimerRef = useRefMC(null);

	const showToast = useCallbackMC((tone, message) => {
		setToast({ tone, message });
		if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
		toastTimerRef.current = setTimeout(
			() => setToast(null),
			TOAST_DURATION_MS_MC,
		);
	}, []);

	useEffectMC(() => {
		const ctrl = new AbortController();
		abortRef.current?.abort();
		abortRef.current = ctrl;

		setConfigState((s) => putRegionRequest(s, "config", ctrl));
		setSaveError(null);
		fetchJsonMC("/api/model-config", ctrl.signal)
			.then((data) => {
				if (ctrl.signal.aborted) return;
				const prevData = configDataRef.current;
				setConfigState((s) => putRegionData(s, ctrl, data));
				setForm((f) => getRefreshedFormMC(f, prevData, data));
				setAsOfAt(Date.now());
			})
			.catch((err) => setConfigState((s) => putRegionFailure(s, ctrl, err)));

		return () => ctrl.abort();
	}, [refreshTick]);

	useEffectMC(() => {
		configDataRef.current = configState.data;
	}, [configState.data]);

	const baseline = useMemoMC(
		() =>
			configState.status === "ready" && configState.data
				? buildFormMC(configState.data)
				: null,
		[configState],
	);

	// GET known_models = dropdown/validation option SoT — derived by the server from pricing.json.
	// [] when the SoT is unreadable and fails open — only custom remains and free-text input is possible.
	const knownModels = useMemoMC(
		() => configState.data?.known_models ?? [],
		[configState],
	);

	const errors = useMemoMC(
		() => (form ? validateFormMC(form, knownModels) : {}),
		[form, knownModels],
	);
	const payload = baseline && form ? diffFormMC(baseline, form) : null;
	const hasErrors = Object.keys(errors).length > 0;
	const changeCount = countChangesMC(payload);
	// dirty = there are changes to save — gates the save-banner and the shell's question before a leave.
	const isDirty = payload !== null;

	// the shell asks before a leave (app.jsx → useLeaveGuard); a screen taken down holds nothing
	useEffectMC(() => {
		onUnsavedInput?.(isDirty);
		return () => onUnsavedInput?.(false);
	}, [isDirty, onUnsavedInput]);

	// a pending leave would hide the result card → called off once per problem: a card already on view holds no later leave
	useEffectMC(() => {
		if (surfaceProblem) onSaveProblem?.();
	}, [surfaceProblem]);

	// Clear the toast timer on unmount — prevents a leaked timer.
	useEffectMC(
		() => () => {
			if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
		},
		[],
	);

	const setModel = (domain, value) => {
		setForm((f) =>
			f ? { ...f, models: { ...f.models, [domain]: value } } : f,
		);
	};
	const setBudget = (key, value) => {
		setForm((f) => (f ? { ...f, budgets: { ...f.budgets, [key]: value } } : f));
	};
	const setTier = (key, value) => {
		setForm((f) => (f ? { ...f, tiers: { ...f.tiers, [key]: value } } : f));
	};
	// One transport for both Save controls — the sticky bar sends the edit diff, the drift banner
	// sends the saved targets of the rows that drifted.
	const submit = async (body) => {
		if (!body || hasErrors || saving) return;
		setSaving(true);
		setSaveError(null);
		setSurfaceProblem(null);
		// the PUT answer supersedes an in-flight read → that read must not land over it
		abortRef.current?.abort();
		try {
			// PUT response = GET shape + per-surface results → screen and buffer take the response (no refetch needed).
			const data = await putJsonMC("/api/model-config", body);
			setConfigState((s) => putRegionData(putRegionRequest(s, "save", body), body, data));
			// `form` = the buffer as it was sent → a field edited while the save ran stays an edit
			setForm((f) => getMergedFormMC(f, form, data));
			setAsOfAt(Date.now());
			const problem = getSurfaceProblemMC(data);
			setSurfaceProblem(problem);
			// Only a clean save ends in a toast — a failed or skipped write gets the card instead.
			if (!problem) showToast("ok", "Changes saved");
		} catch (err) {
			setSaveError(err && err.message ? err.message : String(err));
		} finally {
			setSaving(false);
		}
	};
	const save = () => submit(payload);

	// Discard — reverts the edit buffer to the saved baseline (no network call). Runs after passing the confirm gate.
	const discard = () => {
		if (!isDirty || saving) return;
		setForm(
			baseline
				? Object.fromEntries(FORM_GROUPS_MC.map((group) => [group, { ...baseline[group] }]))
				: form,
		);
		setSaveError(null);
		setDiscardConfirm(false);
	};

	const triggerRefresh = () => setRefreshTick((t) => t + 1);
	// an agent apply answers with the fresh agent list only → the daemon form buffer is never rebuilt by it
	const putAgentsRead = useCallbackMC(
		(read) => setConfigState((s) => (s.data ? { ...s, data: { ...s.data, agents: read.agents, unreadable: read.unreadable } } : s)),
		[],
	);

	const ready = configState.status === "ready" && form !== null;
	const data = configState.data;
	// Banner trigger = any row drift, not the file-sync state alone — the banner carries the remedy the rows no longer do.
	const showDrift =
		ready && (data.daemon_config_sync !== "ok" || hasRowDriftMC(data));
	// The banner's remedy must be pressable at the moment it fires: a drifted row is clean against
	// the form buffer, so the sticky Save bar is absent exactly then.
	const resyncPayload = ready ? resyncPayloadMC(data, payload) : null;
	const hasAlarm = Boolean(
		configState.error || saveError || showDrift || surfaceProblem,
	);
	// state prop per section → each section keeps its header in every state
	const sectionState = ready
		? "ready"
		: configState.status === "loading"
			? "loading"
			: "unavailable";
	const freshness = getFreshnessInputMC(asOfAt, configState);

	return (
		<div className="flex flex-col min-w-0">
			<TypeScaleStyle />
			<div className="flex-shrink-0">
				<PageHeader
					title="Models & budgets"
					freshness={
						<>
							<SyncTokenMC
								state={configState.status}
								sync={headerSyncMC(data)}
								freshness={freshness}
							/>
							<FreshnessStamp {...freshness} />
						</>
					}
					refresh={
						<RefreshButton
							isBusy={configState.busy}
							hasRead={asOfAt !== null}
							onRefresh={triggerRefresh}
							label="Reload model config"
						/>
					}
				/>
			</div>

			{/* mounted in every state → a screen reader hears the Refresh/Retry outcome when the text lands */}
			<div className="sr-only" role="status" aria-live="polite">
				{getReadAnnouncementMC(configState, asOfAt, refreshTick)}
			</div>

			{hasAlarm && (
				<div
					className="mb-section flex flex-col gap-section"
					role="region"
					aria-label="Alerts">
					{configState.error && (
						<div role="alert">
							<RegionUnavailable
								source="model config"
								error={configState.error}
								onRetry={triggerRefresh}
								isBusy={configState.busy}
								focusTargetId={MODELS_SECTION_ID_MC}
							/>
							{data != null && asOfAt !== null && (
								<p className="fs-meta text-dim mt-stack">
									The figures below are the last good read, from{" "}
									{formatKstTime(asOfAt)}.
								</p>
							)}
						</div>
					)}
					{saveError && (
						<ErrorBannerMC
							title="Couldn't save changes"
							detail={saveError}
							onRetry={save}
						/>
					)}
					{showDrift && (
						<DriftBannerMC
							sync={data.daemon_config_sync}
							onResync={
								resyncPayload && !hasErrors
									? () => submit(resyncPayload)
									: null
							}
							saving={saving}
						/>
					)}
					{surfaceProblem && (
						<SurfaceResultCardMC
							result={surfaceProblem}
							onDismiss={() => setSurfaceProblem(null)}
						/>
					)}
				</div>
			)}

			{/* full width → the role column keeps the rest beside a one-line name and model and an effort of two lines at most, from 1280 up */}
			<div className="mb-section">
				<AgentModelsSectionMC
					state={sectionState}
					agents={data?.agents}
					unreadable={data?.unreadable}
					knownModels={knownModels}
					onAgentsRead={putAgentsRead}
					showToast={showToast}
				/>
			</div>

			{/* 1:1 over 2:1 — a third-width column overflows the cap and tier fields at 1280; three rows left vs four right */}
			<SplitRow ratio="1:1" layout="content">
				<SplitColumn>
					<DomainsSectionMC
						state={sectionState}
						domains={data?.domains}
						knownModels={knownModels}
						form={form}
						baseline={baseline}
						errors={errors}
						onModelChange={setModel}
					/>
					<BudgetsSectionMC
						state={sectionState}
						budgets={data?.budgets}
						form={form}
						baseline={baseline}
						errors={errors}
						onBudgetChange={setBudget}
					/>
				</SplitColumn>
				<TiersSectionMC
					state={sectionState}
					tiers={data?.tiers}
					isFileRead={data?.daemon_config_sync !== "file-missing"}
					form={form}
					baseline={baseline}
					errors={errors}
					onTierChange={setTier}
				/>
			</SplitRow>

			{ready && isDirty && (
				<div className="save-banner" role="region" aria-label="Unsaved changes">
					<div className="flex items-center gap-control min-w-0">
						<span className="fs-body font-medium text-ink">
							{changeCount} unsaved change
							{changeCount === 1 ? "" : "s"}
						</span>
						{hasErrors && (
							<span className="fs-meta text-crit">
								<span aria-hidden="true">✕ </span>
								Fix the highlighted fields before saving
							</span>
						)}
					</div>
					<div className="save-banner__actions">
						<button
							className="btn ghost sm"
							onClick={() => setDiscardConfirm(true)}
							disabled={saving}
							aria-label="Discard unsaved changes"
						>
							Discard
						</button>
						<button
							className="btn primary sm"
							onClick={save}
							disabled={!ready || hasErrors || saving}
							aria-label="Save model and budget changes"
						>
							{saving ? "Saving…" : "Save changes"}
						</button>
					</div>
				</div>
			)}

			{/* Discard confirmation dialog — destructive (edits lost), so the confirm variant +
          consequence text + red-OUTLINE confirm button (not a filled .btn.danger) + secondary cancel. */}
			{discardConfirm && (
				<DiscardConfirmMC
					onConfirm={discard}
					onCancel={() => setDiscardConfirm(false)}
				/>
			)}

			{/* Success toast — 2s, top-right. The shared .doc-toast defaults to bottom-right, so
          only the transient overlay position is overridden inline to top-right (shared CSS untouched). */}
			{toast && (
				<div
					className={`doc-toast ${toast.tone}`}
					role="status"
					aria-live="polite"
					style={{ top: 24, bottom: "auto" }}
				>
					<span className="doc-toast-glyph" aria-hidden="true">
						{TONE_GLYPH[toast.tone]}
					</span>
					{toast.message}
				</div>
			)}
		</div>
	);
}

// Header sync token — answers "is what I saved what runs?" once per screen, never per row.
// Tone rides the glyph, text stays plain.
function SyncTokenMC({ state, sync, freshness }) {

	// the Refresh glyph already turns (its tooltip reads Loading…) · agreement is silence · an empty roster → its cards say so
	if (state === "loading" || sync === "ok" || sync === "empty") return null;
	if (state !== "ready" || !sync) {
		return <span className="fs-meta text-faint">Sync state unavailable</span>;
	}

	const meta = SYNC_META_MC[sync] || {
		label: sync,
		desc: "",
		tone: "neutral",
	};

	// a read the stamp calls stale takes the shared 'Last known' prefix
	const label = freshness
		? getFreshnessVerdict({ ...freshness, tone: meta.tone, label: meta.label }).label
		: meta.label;

	return (
		<span
			className="fs-meta text-dim flex items-center gap-label-inline"
			title={meta.desc}>
			<Icon name="warn" size={12} className="text-warn" />
			<span>{label}</span>
		</span>
	);
}

function getFreshnessInputMC(asOfAt, state) {
	return { at: asOfAt, regions: [state] };
}

/**
 * What the live region says once a Refresh or Retry settles — silent on the first load, while busy,
 * and after a save (its toast speaks).
 * A warm failure mounts the role=alert card, which owns that announcement; a cold Retry failure lands
 * in an alert already mounted by the first failure, so only this region can say it.
 */
function getReadAnnouncementMC(state, asOfAt, refreshTick) {
	if (refreshTick === 0 || state.busy) return "";

	if (state.error != null) return state.data != null ? "" : "Couldn't read model config.";

	const time = asOfAt !== null ? formatKstTime(asOfAt) : null;
	return state.key === "config" && time ? `Model config reloaded — as of ${time}.` : "";
}

const SETTINGS_INFO_LABEL_MC = "About settings";

// About settings drawer — the card's timing caveat, an optional lead line, then its glossary.
function SettingsInfoMC({ caveat, lead, title, rows }) {
	return (
		<Stack gap="block" className="fs-body">
			{caveat && <p>{caveat}</p>}
			{lead && <p>{lead}</p>}
			<TierNotesMC title={title} rows={rows} />
		</Stack>
	);
}

const AGENT_PIN_URL_MC = "/api/model-config/agents";
// the PUT's no-pin value (server INHERIT_VALUE) → the model line is removed
const AGENT_NO_PIN_VALUE_MC = "inherit";
const AGENT_NO_PIN_LABEL_MC = "No pin — session model";
const AGENT_SELECT_ID_MC = { model: "mc-agent-model", effort: "mc-agent-effort" };
const AGENT_CHOICE_MC = {
	// "" = leave as is → the apply neither names nor writes that field
	none: { model: "", effort: "" },
	missing: "Choose a model or an effort",
	// key = the PUT's way back to the release's own effort line (server RELEASE_EFFORT_VALUE), never the no-pin word
	release: { key: "release", label: "Release level" },
};
const AGENT_BAR_IDLE_MC = "Select agents to set their model or effort";
const AGENT_FOOT_MC = "Fable and Opus: deepest, costliest. Haiku: fastest, cheapest.";
const NOT_REGISTERED_TITLE_MC = "No entry in agent-registry.json — the lifecycle CLI does not track this file";
// unverified whether the agent-file watcher sees a write through the agents-folder link → the restart wording, never "next spawn"
const AGENT_TIMING_MC = {
	sub: "Applies after a session restart",
	caveat: "Saved to the agent file at once — a session already running is sure to use it only after a restart",
};
const AGENT_SPAWN_ORDER_MC = [
	{ label: "1 · The spawn's own model", desc: "A model the spawn names for itself comes first" },
	{ label: "2 · The agent's pin", desc: "The model line of the agent's file" },
	{ label: "3 · No pin", desc: "The model of the conversation that starts it, unless CLAUDE_CODE_SUBAGENT_MODEL is set" },
];
// the Model column's own definition opens from the card's ⓘ, never a hover-only title on its head (design.md §5.3 · §12.8)
const AGENT_MODEL_COLUMN_MC = { label: "Model", desc: "Read from each agent file's model line" };
const AGENT_PIN_HOME_MC = [
	AGENT_MODEL_COLUMN_MC,
	{ label: "Model line", desc: "The model line of each file in ~/.glass-atrium/agents. Updates keep it." },
	{ label: "Not registered", desc: NOT_REGISTERED_TITLE_MC },
];
const AGENT_EFFORT_MC = {
	// what decides a spawn's effort, the first that is set
	order: [
		{
			label: "1 · The environment",
			desc: "CLAUDE_CODE_EFFORT_LEVEL, where it is set, comes before the rest, as Claude Code documents it",
			machine: "CLAUDE_CODE_EFFORT_LEVEL",
		},
		{ label: "2 · The spawn's own effort", desc: "An effort a workflow script or an agent call names for the spawn wins over the agent's level" },
		{ label: "3 · The agent's level", desc: "The effort line of the agent's file" },
		{ label: "4 · What starts the spawn", desc: "The effort of the subagent or skill that starts it" },
		{
			label: "5 · The subagents' environment",
			desc: "CLAUDE_CODE_SUBAGENT_EFFORT, where it is set, counts for subagents alone",
			machine: "CLAUDE_CODE_SUBAGENT_EFFORT",
		},
		{ label: "6 · No setting", desc: "The session's level on the session's own model; on another model, that model's saved level or its default" },
	],
	// the column and each word it or its choice uses, defined behind the card's ⓘ in this order
	// own, release, unverified = the server's source values → a row says whose level it is in the label defined here
	terms: {
		column: { label: "Effort", desc: "Read from each agent file's effort line" },
		own: { label: "Own", desc: "A level set here or by hand. Updates keep it." },
		release: { label: "From the release", desc: "The level the agent ships with. It follows later releases, and so does choosing that same level here." },
		restore: { label: AGENT_CHOICE_MC.release.label, desc: "The choice that puts back the line the agent ships with, or removes the line when it ships with none" },
		unverified: {
			label: "Release not verified",
			desc: "No stored copy of the agent file matches the installed release, so the level it ships with cannot be told. Run glass-atrium update.",
			machine: "glass-atrium update",
		},
		unknown: { label: "Unknown level", desc: "The file holds a value outside the five levels. Choosing a level replaces it." },
	},
	options: [{ key: "", label: "Effort as is" }, ...EFFORT_LEVEL_OPTIONS_MC, AGENT_CHOICE_MC.release],
};
// tick 52 (16 edge + 24 target + 12) · agent · role takes the rest · model · effort
const AGENT_COL_WIDTHS_MC = ["52px", "18%", "auto", "18.5%", "20.8%"];
// narrowest wrapper whose model column still holds `No pin — session model` on one line
const AGENT_STACK_BELOW_PX_MC = 1000;
const AGENT_ROW_HEIGHT_MC = 40;
const AGENT_SKELETON_ROWS_MC = 12;
// one selection state (design.md §12.4) → the sunken fill, held under hover by the inline style
const TICKED_ROW_STYLE_MC = { background: "rgb(var(--sunken))" };
const TWIN_CELL_STYLE_MC = { gridArea: "1 / 1" };
const TWIN_HIDDEN_STYLE_MC = { ...TWIN_CELL_STYLE_MC, visibility: "hidden" };
const AGENT_DONE_STATUSES_MC = ["applied", "unchanged"];
const AGENT_WORDS_MC = {
	// keyed on the refusal code the server sends beside its reason; read_back = the write would change more than the lines it names, or would not read back as written
	reason: {
		outside_folder: "the file is outside the agents folder",
		write_failed: "the file could not be written",
		read_back: "only the lines you chose may change, and more would have",
		release_unverified: "the level it ships with could not be verified. Run glass-atrium update, then apply again",
	},
	// an apply refused whole, keyed on the answer's error code
	refusal: {
		...Object.fromEntries(
			["apply_in_progress", "daemon_apply_in_progress"].map((code) => [code, "Another process is writing agent files. Apply again when it finishes."]),
		),
		model_roster_unavailable: "The model list could not be read, so no model can be set. An effort can still be applied on its own.",
		agent_list_unavailable: "The agents folder could not be read. Refresh, then apply again.",
		too_many_requests: "Too many applies in a short time. Wait a minute, then apply again.",
		not_page_origin: "The monitor takes this change only from its own page. Reload the page, then apply again.",
		owner_session: "This page's session with the monitor has ended. Reload the page, then apply again.",
		not_registered: "This device is no longer registered. Register it again from Remote access on the Mac.",
	},
};

/**
 * Agent models card — each agent file's model and effort line, either or both set for every ticked agent at once.
 * Apply is its own immediate PUT, apart from the buffered daemon Save; nothing on it is optimistic.
 */
function AgentModelsSectionMC({ state, agents, unreadable, knownModels, onAgentsRead, showToast }) {
	const cardRef = useRefMC(null);
	const apply = useAgentApplyMC({ agents, onAgentsRead, showToast, cardRef });
	const items = getAgentListMC(agents || [], unreadable || []);
	const isEmpty = state === "ready" && items.length === 0;
	const isListed = state !== "unavailable" && !isEmpty;

	return (
		<div id={MODELS_SECTION_ID_MC} ref={cardRef}>
			<Card
				size="L"
				className="agent-card"
				title="Agent models"
				sub={AGENT_TIMING_MC.sub}
				info={<AgentInfoMC />}
				infoLabel={SETTINGS_INFO_LABEL_MC}
				mark={state === "ready" && unreadable?.length > 0 && <HeadMarkMC text={`${unreadable.length} ${unreadable.length === 1 ? "file" : "files"} not readable`} />}
				right={
					<Link href="#cost" className="fs-meta inline-target">
						Cost & usage
					</Link>
				}
				bar={isListed ? <AgentBarMC {...apply.bar} knownModels={knownModels} /> : null}
				isFlush={isListed}>
				<AgentBodyMC state={state} items={items} isEmpty={isEmpty} knownModels={knownModels} apply={apply} />
			</Card>
		</div>
	);
}

/** Selection, model and effort choice and the apply round trip of the agent card; `bar` = AgentBarMC props. */
function useAgentApplyMC({ agents, onAgentsRead, showToast, cardRef }) {
	const [ticked, setTicked] = useStateMC(() => new Set());
	const [choice, setChoice] = useStateMC(AGENT_CHOICE_MC.none);
	const [isChoiceMissing, setIsChoiceMissing] = useStateMC(false);
	const [isApplying, setIsApplying] = useStateMC(false);
	const [outcome, setOutcome] = useStateMC(null);

	useEffectMC(() => {
		if (agents) setTicked((t) => getTicksAfterReadMC(t, agents));
	}, [agents]);

	const setTicks = (next) => {
		setTicked(next);
		setOutcome((o) => (o && o.alarm.tone === "warn" && !o.retry.some((name) => next.has(name)) ? null : o));
	};
	const toggle = (name) => {
		const next = new Set(ticked);
		if (!next.delete(name)) next.add(name);
		setTicks(next);
	};
	const clear = () => {
		setTicks(new Set());
		setChoice(AGENT_CHOICE_MC.none);
		setIsChoiceMissing(false);
		setOutcome(null);
		focusRovingRowMC(cardRef.current);
	};
	const send = () => putAgentApplyMC({ choice, agents, ticked, setIsApplying, setOutcome, setTicked, onAgentsRead, showToast, clear });
	const submit = () => {
		if (isApplying || ticked.size === 0) return;
		if (choice.model !== "" || choice.effort !== "") return send();
		setIsChoiceMissing(true);
		document.getElementById(AGENT_SELECT_ID_MC.model)?.focus();
	};
	const choose = (field, value) => {
		setChoice((c) => ({ ...c, [field]: value }));
		setIsChoiceMissing(false);
	};

	return {
		ticked,
		isApplying,
		outcome,
		toggle,
		setTicks,
		bar: { count: ticked.size, choice, isChoiceMissing, isApplying, onChoose: choose, onApply: submit, onClear: clear },
	};
}

// One PUT for every ticked agent; a clean answer ends in the toast, a failure keeps what can be retried ticked.
async function putAgentApplyMC({ choice, agents, ticked, setIsApplying, setOutcome, setTicked, onAgentsRead, showToast, clear }) {
	setIsApplying(true);
	const answer = await putAgentPinsMC(getAgentApplyBodyMC(choice, agents, ticked));
	setIsApplying(false);
	if (answer.status !== 200) {
		setOutcome({ alarm: getAgentApplyFailureMC(answer), retry: [], reasons: {} });
		return;
	}
	onAgentsRead(answer.data);
	const result = getAgentApplyOutcomeMC(answer.data.results, choice);
	if (result.toast) {
		showToast("ok", result.toast);
		clear();
		return;
	}
	setOutcome(result);
	setTicked(new Set(result.retry));
}

function AgentBodyMC({ state, items, isEmpty, knownModels, apply }) {
	if (state === "unavailable") return <SectionUnavailableMC message="Not available — the agent list could not be read." />;
	if (isEmpty) {
		return (
			<EmptyState
				kind="first-use"
				message={<>No agent files in <MachineString>~/.glass-atrium/agents</MachineString></>}
				hint="An agent appears here once its file is in that folder — then press Refresh."
			/>
		);
	}
	const alarm = apply.outcome?.alarm;
	return (
		<>
			{alarm && <AlarmRow tone={alarm.tone} role={alarm.tone === "crit" ? "alert" : "status"} title={alarm.title} detail={alarm.detail} />}
			<AgentTableMC state={state} items={items} knownModels={knownModels} apply={apply} />
		</>
	);
}

function AgentTableMC({ state, items, knownModels, apply }) {
	const [activeIndex, setActiveIndex] = useStateMC(0);
	const names = items.filter((item) => item.agent).map((item) => item.agent.name);
	const tickedCount = names.filter((name) => apply.ticked.has(name)).length;
	const isAllTicked = names.length > 0 && tickedCount === names.length;
	const master = (
		<Checkbox
			isChecked={isAllTicked}
			isMixed={tickedCount > 0 && !isAllTicked}
			isDisabled={state !== "ready" || apply.isApplying || names.length === 0}
			onChange={() => apply.setTicks(new Set(isAllTicked ? [] : names))}
			ariaLabel="Select all agents"
		/>
	);
	const getFocusProps = (index) =>
		getRowFocusProps({ index, activeIndex, count: items.length, onActiveChange: setActiveIndex, onActivate: (i) => items[i].agent && !apply.isApplying && apply.toggle(items[i].agent.name) });

	return (
		<Table
			caption="Agent models and effort levels. Up and Down move between rows, Right reaches a row's checkbox, Enter ticks the focused row."
			isHeadSticky
			columns={getAgentColumnsMC(master)}
			widths={AGENT_COL_WIDTHS_MC}
			stackBelowPx={AGENT_STACK_BELOW_PX_MC}
			className={`${LEDGER_TABLE_CLASS_MC} agent-table`}
			bodies={[{ key: "agents", isBusy: state === "loading" || apply.isApplying, rows: state === "loading"
				? <SkeletonRows rows={items.length || AGENT_SKELETON_ROWS_MC} columns={AGENT_COL_WIDTHS_MC.length} rowHeight={AGENT_ROW_HEIGHT_MC} />
				: (view) => items.map((item, index) => (
					<AgentRowMC
						key={item.file}
						view={view}
						item={item}
						isTicked={Boolean(item.agent) && apply.ticked.has(item.agent.name)}
						isApplying={apply.isApplying}
						reason={item.agent && apply.outcome?.reasons[item.agent.name]}
						knownModels={knownModels}
						focusProps={getFocusProps(index)}
						onToggle={apply.toggle}
					/>
				)) }]}
		/>
	);
}

function getAgentColumnsMC(master) {
	return [
		{ key: "tick", label: master },
		{ key: "agent", label: "Agent" },
		{ key: "role", label: <span className="agent-head-wide">Role</span> },
		// the span stays → the stacked head ends on its text, over the model cell
		{ key: "model", label: <span>{AGENT_MODEL_COLUMN_MC.label}</span> },
		{ key: "effort", label: <span className="agent-head-wide">{AGENT_EFFORT_MC.terms.column.label}</span> },
	];
}

/**
 * One agent file: a pointer press anywhere in the row toggles its box; the name is the box's label.
 * A failure reason rides a detail row under it, after the tick and agent columns, on the row's own fill.
 */
function AgentRowMC({ view, item, isTicked = false, isApplying = false, reason, knownModels, focusProps, onToggle }) {
	const isPressable = Boolean(item.agent) && !isApplying;

	return (
		<>
			<TableRow
				view={view}
				{...focusProps}
				className={reason ? "agent-row is-grouped is-top-aligned" : "agent-row is-top-aligned"}
				style={isTicked ? TICKED_ROW_STYLE_MC : undefined}
				onClick={isPressable ? () => onToggle(item.agent.name) : undefined}>
				{item.agent ? (
					<AgentCellsMC view={view} agent={item.agent} isTicked={isTicked} isApplying={isApplying} knownModels={knownModels} onToggle={onToggle} />
				) : (
					<UnreadableCellsMC view={view} file={item.unreadable} />
				)}
			</TableRow>
			{reason && (
				<TableRow view={view} className="agent-row agent-row-detail" style={isTicked ? TICKED_ROW_STYLE_MC : undefined}>
					<TableCell view={view} textRole="label" />
					{!view?.isStacked && <TableCell view={view} textRole="label" />}
					<TableCell view={view} kind="span" start={2} className={view?.isStacked ? "agent-row-sub" : undefined}>
						<div className="fs-meta text-dim">
							<span className="text-crit" aria-hidden="true">✕ </span>
							{reason}
						</div>
					</TableCell>
				</TableRow>
			)}
		</>
	);
}

// the box and the name label own their press → the row's own toggle never runs twice
function stopRowPressMC(event) {
	event.stopPropagation();
}

function AgentCellsMC({ view, agent, isTicked, isApplying, knownModels, onToggle }) {
	const id = `mc-agent-${agent.name}`;
	const role = <AgentRoleCellMC view={view} role={agent.role} />;

	return (
		<>
			<TableCell view={view} textRole="label" onClick={stopRowPressMC}>
				<Checkbox id={id} isRowControl isChecked={isTicked} isDisabled={isApplying} onChange={() => onToggle(agent.name)} />
			</TableCell>
			<TableCell view={view} textRole="label" className={view?.isStacked ? "min-w-0" : undefined}>
				<label htmlFor={id} className="block truncate fs-body font-medium text-ink tbl-first-line" onClick={stopRowPressMC}>
					<AgentName name={agent.name} />
				</label>
				{!agent.registered && (
					<div className="fs-meta text-dim" title={NOT_REGISTERED_TITLE_MC}>
						Not registered
					</div>
				)}
			</TableCell>
			{!view?.isStacked && role}
			<TableCell view={view} textRole="label">
				<AgentModelCellMC pin={agent.pin} knownModels={knownModels} />
			</TableCell>
			{view?.isStacked && role}
			<TableCell view={view} textRole="meta" label={AGENT_EFFORT_MC.terms.column.label} className={view?.isStacked ? "agent-row-sub" : undefined}>
				{/* stacked: no Effort head and the drawn label is aria-hidden → a screen reader gets the word here */}
				{view?.isStacked && <span className="sr-only">{`${AGENT_EFFORT_MC.terms.column.label}: `}</span>}
				<AgentEffortCellMC view={view} effort={agent.effort} />
			</TableCell>
		</>
	);
}

// stacked → the role is the row's second line, from the name's x to the row end
function AgentRoleCellMC({ view, role }) {
	const size = view?.isStacked ? "fs-meta" : "fs-body tbl-first-line";
	return (
		<TableCell view={view} textRole="label" className={view?.isStacked ? "agent-row-sub min-w-0" : "min-w-0"}>
			{role ? (
				<span className={`block truncate text-dim ${size}`} title={role}>
					{role}
				</span>
			) : (
				<span className={`text-faint ${size}`}>{EMPTY_VALUE_TEXT}</span>
			)}
		</TableCell>
	);
}

// pinned vs default is told by words: a model name, or "No pin"; a pin outside the roster shows its id and the fallback-rate note
function AgentModelCellMC({ pin, knownModels }) {
	if (pin === null) return <span className="fs-body text-dim tbl-first-line">{AGENT_NO_PIN_LABEL_MC}</span>;
	if (knownModels.includes(pin)) {
		return (
			<span className="fs-body text-ink tbl-first-line" title={pin}>
				{getModelOptionLabelMC(pin)}
			</span>
		);
	}
	return (
		<>
			<span className="block truncate tbl-first-line" title={pin}>
				<MachineString>{pin}</MachineString>
			</span>
			<PricingNoteMC pricingKnown={false} />
		</>
	);
}

// whose level it is is told by words; a value outside the five levels is marked, its text never sent by the server
function AgentEffortCellMC({ view, effort }) {
	const { level } = effort;
	const isUnknown = level !== null && !EFFORT_LEVELS_MC.includes(level);
	return (
		<>
			<span className={`${view?.isStacked ? "fs-meta" : "fs-body"} tbl-first-line ${level === null ? "text-dim" : "text-ink"}`}>
				{level === null ? "No setting" : isUnknown ? AGENT_EFFORT_MC.terms.unknown.label : level}
				{/* a narrow column breaks before a part, the dash going with it, never inside one */}
				{getAgentEffortBasisMC(effort).map((part, index) => (
					<span key={part} className="text-dim">
						{index === 0 ? " " : ", "}
						<span className="whitespace-nowrap">{index === 0 ? `— ${part}` : part}</span>
					</span>
				))}
			</span>
			{isUnknown && <WarnNoteMC>Not one of the five levels — choose a level to replace it</WarnNoteMC>}
		</>
	);
}

// whose level it is, then the release's level beside any that is not the release's own
function getAgentEffortBasisMC({ level, release_level: releaseLevel, source }) {
	return [
		// the session's model is unknown here → true of a pinned and an unpinned agent alike
		level === null && "by model",
		AGENT_EFFORT_MC.terms[source]?.label.toLowerCase(),
		source !== "release" && releaseLevel !== null && `release: ${releaseLevel}`,
	].filter(Boolean);
}

// a .md the list could not read: shown, never hidden — no box, the reason in the role column
function UnreadableCellsMC({ view, file }) {
	const reason = (
		<TableCell view={view} textRole="label" className={view?.isStacked ? "agent-row-sub" : undefined}>
			<span className={`text-dim ${view?.isStacked ? "fs-meta" : "fs-body tbl-first-line"}`}>{file.reason}</span>
		</TableCell>
	);
	const notLoaded = (
		<TableCell view={view} textRole="label">
			<span className="fs-body text-faint tbl-first-line">{NOT_LOADED_TEXT}</span>
		</TableCell>
	);
	return (
		<>
			<TableCell view={view} textRole="label" />
			<TableCell view={view} textRole="label" className="min-w-0">
				<span className="block truncate tbl-first-line" title={file.file}>
					<MachineString>{file.file}</MachineString>
				</span>
			</TableCell>
			{!view?.isStacked && reason}
			{notLoaded}
			{view?.isStacked ? reason : notLoaded}
		</>
	);
}

/** The card's selection bar: always laid out; its controls appear only while a row is ticked. */
function AgentBarMC({ count, choice, knownModels, isChoiceMissing, isApplying, onChoose, onApply, onClear }) {
	if (count === 0) {
		return (
			<div className="agent-bar">
				<div className="agent-bar-line">
					<span className="fs-meta text-dim">{AGENT_BAR_IDLE_MC}</span>
				</div>
			</div>
		);
	}

	return (
		<div className="agent-bar">
			<div className="agent-bar-line">
				<AgentCountCellMC count={count} isChoiceMissing={isChoiceMissing} />
				<div className="grid items-center gap-control">
					<Select
						id={AGENT_SELECT_ID_MC.model}
						label="Model for the selected agents"
						isLabelHidden
						isError={isChoiceMissing}
						value={choice.model}
						options={getAgentModelOptionsMC(knownModels)}
						onChange={(value) => onChoose("model", value)}
						disabled={isApplying}
						title={knownModels.includes(choice.model) ? choice.model : undefined}
					/>
					<Select
						id={AGENT_SELECT_ID_MC.effort}
						label="Effort for the selected agents"
						isLabelHidden
						isError={isChoiceMissing}
						value={choice.effort}
						options={AGENT_EFFORT_MC.options}
						onChange={(value) => onChoose("effort", value)}
						disabled={isApplying}
					/>
					<button type="button" className="btn primary sm" onClick={onApply} disabled={isApplying}>
						{isApplying ? "Applying…" : `Apply to ${getAgentCountTextMC(count)}`}
					</button>
				</div>
				{/* a glyph button (design §7.4), the Documents bulk bar's own: an x named and titled with its words */}
				<button type="button" className="btn ghost icon" aria-label="Clear selection" title="Clear selection" onClick={onClear} disabled={isApplying}>
					<Icon name="x" size={16} />
				</button>
			</div>
		</div>
	);
}

// hidden twin: the count and the missing-choice alert share one cell sized to the wider → the bar never shifts
function AgentCountCellMC({ count, isChoiceMissing }) {
	return (
		<span className="grid items-center">
			<span className="fs-body font-medium text-ink tabular-nums" style={isChoiceMissing ? TWIN_HIDDEN_STYLE_MC : TWIN_CELL_STYLE_MC} aria-hidden={isChoiceMissing ? "true" : undefined}>
				{`${count} selected`}
			</span>
			{/* one text split in both states → the alert sets one width shown or hidden; only the word's aria-hidden changes */}
			<span role="alert" className="fs-meta text-crit" style={isChoiceMissing ? TWIN_CELL_STYLE_MC : TWIN_HIDDEN_STYLE_MC}>
				<span aria-hidden="true">✕ </span>
				<span aria-hidden={isChoiceMissing ? undefined : "true"}>{AGENT_CHOICE_MC.missing}</span>
			</span>
		</span>
	);
}

function getAgentModelOptionsMC(knownModels) {
	return [
		{ key: "", label: "Model as is" },
		...knownModels.map((id) => ({ key: id, label: getModelOptionLabelMC(id), title: getModelOptionTitleMC(id) })),
		{ key: AGENT_NO_PIN_VALUE_MC, label: AGENT_NO_PIN_LABEL_MC },
	];
}

function AgentInfoMC() {
	return (
		<Stack gap="block" className="fs-body">
			<p>{AGENT_TIMING_MC.caveat}</p>
			{/* how the model families differ: it only explains the model choice → here, never a foot line on the card (the constant keeps its first name) */}
			<p>{AGENT_FOOT_MC}</p>
			<TierNotesMC title="How a spawn picks its model" rows={AGENT_SPAWN_ORDER_MC} />
			<TierNotesMC title="Where a pin lives" rows={AGENT_PIN_HOME_MC} />
			<TierNotesMC title="How a spawn picks its effort" rows={AGENT_EFFORT_MC.order} />
			<TierNotesMC title="Whose effort level a row shows" rows={Object.values(AGENT_EFFORT_MC.terms)} />
		</Stack>
	);
}

// focus returns to the table's one roving stop once the bar's controls leave
function focusRovingRowMC(root) {
	root?.querySelector('[data-roving-row][tabindex="0"]')?.focus();
}

// Agents and unreadable files in one list, by file name → a file added a minute ago takes its alphabetical place.
function getAgentListMC(agents, unreadable) {
	return [
		...agents.map((agent) => ({ file: agent.file, agent })),
		...unreadable.map((file) => ({ file: file.file, unreadable: file })),
	].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

// Only what was chosen, for every ticked agent, each carrying the value this page last showed for that and nothing else (the server refuses more).
function getAgentApplyBodyMC({ model, effort }, agents, ticked) {
	return {
		...(model !== "" && { model }),
		...(effort !== "" && { effort }),
		agents: agents.filter((agent) => ticked.has(agent.name)).map((agent) => ({
			name: agent.name,
			...(model !== "" && { expected_pin: agent.pin }),
			...(effort !== "" && { expected_effort: agent.effort.level }),
		})),
	};
}

// A fresh list keeps every tick whose agent is still listed.
function getTicksAfterReadMC(ticked, agents) {
	return new Set(agents.map((agent) => agent.name).filter((name) => ticked.has(name)));
}

/** A 200 answer: every file applied or unchanged → the toast; else the warn alarm, the files to retry and their row reasons. */
function getAgentApplyOutcomeMC(results, choice) {
	const failed = results.filter((result) => !AGENT_DONE_STATUSES_MC.includes(result.status));
	if (failed.length === 0) return { toast: getAgentToastMC(results, choice), alarm: null, retry: [], reasons: {} };

	const retry = failed.filter((result) => result.status !== "gone");
	const gone = failed.filter((result) => result.status === "gone");
	return {
		toast: null,
		alarm: { tone: "warn", title: getAgentFailedLineMC(failed.length, results.length, retry, gone) },
		retry: retry.map((result) => result.name),
		reasons: Object.fromEntries(retry.map((result) => [result.name, getAgentReasonMC(result)])),
	};
}

// one line: the count agrees in number; a retried file's row names its cause, a gone file has no row → named here
function getAgentFailedLineMC(failedCount, total, retry, gone) {
	const namesOf = (results) => results.map((result) => getAgentDisplayName(result.name)).join(", ");
	const causes = [
		retry.length > 0 && (retry.length === 1 ? "reason on its row" : "reasons on their rows"),
		gone.length > 0 && `${namesOf(gone)} — ${gone.length === 1 ? "its file is" : "their files are"} no longer in the folder`,
	]
		.filter(Boolean)
		.join(" · ");
	return `${failedCount} of ${total} ${total === 1 ? "agent" : "agents"} not changed — ${causes}`;
}

// the model's line leads; an effort applied with it follows as a short tail
function getAgentToastMC(results, { model, effort }) {
	const agents = getAgentCountTextMC(results.length);
	const isUnchanged = results.every((result) => result.status === "unchanged");
	const already = `${agents} ${results.length === 1 ? "was" : "were"} already`;
	if (model === "") return getAgentEffortToastMC(effort, { agents, already, isUnchanged });

	const line = getAgentModelToastMC(model, { agents, already, isUnchanged });
	if (effort === "") return line;
	return `${line} · effort ${effort === AGENT_CHOICE_MC.release.key ? "follows the release" : effort}`;
}

function getAgentModelToastMC(model, { agents, already, isUnchanged }) {
	if (model === AGENT_NO_PIN_VALUE_MC) return isUnchanged ? `${agents} had no pin already` : `Pin removed from ${agents}`;
	const label = getModelOptionLabelMC(model);
	return isUnchanged ? `${already} on ${label}` : `${label} set on ${agents}`;
}

function getAgentEffortToastMC(effort, { agents, already, isUnchanged }) {
	if (effort === AGENT_CHOICE_MC.release.key) return isUnchanged ? `${agents} already followed the release's effort` : `Effort follows the release on ${agents}`;
	return isUnchanged ? `${already} at effort ${effort}` : `Effort ${effort} set on ${agents}`;
}

function getAgentCountTextMC(count) {
	return `${count} ${count === 1 ? "agent" : "agents"}`;
}

// A failed file's row line; a refusal with no code the screen words keeps the server's reason.
function getAgentReasonMC({ status, reason, code }) {
	if (status === "changed_since_load") return "Not changed — the file changed after this page loaded";
	const text = getCodeWordsMC(AGENT_WORDS_MC.reason, code);
	if (text) return `Not changed — ${text}`;
	return reason ? `Not changed — ${reason.charAt(0).toLowerCase()}${reason.slice(1)}` : "Not changed";
}

// null when the screen has no words of its own for the code
function getCodeWordsMC(words, code) {
	return Object.hasOwn(words, code ?? "") ? words[code] : null;
}

/** An answer that wrote nothing, or no answer → one crit alarm naming the next step. */
function getAgentApplyFailureMC({ status, data }) {
	const detail =
		status === null
			? "The monitor did not answer. Apply again."
			: getCodeWordsMC(AGENT_WORDS_MC.refusal, data?.error) ?? data?.reason ?? `The monitor answered HTTP ${status}. Apply again.`;
	return { tone: "crit", title: "No agent was changed", detail };
}

// status null = no answer; any answered status comes back with its body for the alarm
async function putAgentPinsMC(body) {
	try {
		const res = await fetch(AGENT_PIN_URL_MC, {
			method: "PUT",
			headers: { "content-type": "application/json", Accept: "application/json" },
			body: JSON.stringify(body),
		});
		return { status: res.status, data: await res.json().catch(() => null) };
	} catch (_err) {
		return { status: null, data: null }; // the network failure itself is the alarm the caller raises
	}
}

// One grid for the three daemon tables: the label takes the rest, the control column 12 interior + 160 control + 16 edge.
// 160 = the 32 step above the widest line the slot holds ("Saved: CLI default Reset") → every control shares both edges.
const LEDGER_COL_WIDTHS_MC = ["auto", "calc(5 * var(--space-8) + var(--space-3) + var(--card-pad))"];
// Skeleton columns for the daemon ledgers.
const LEDGER_COL_COUNT_MC = LEDGER_COL_WIDTHS_MC.length;
// fixed layout → the widths above hold whatever a cell holds
const LEDGER_TABLE_CLASS_MC = "table-fixed";
// the inline Reset's 24 target height (§7.15 C24) → the saved/reset slot holds it while empty, so a reset never moves the row
const SAVED_LINE_STYLE_MC = { minHeight: "24px" };
// The inline Reset's text-action look — navigation takes the Link atom instead.
const LINK_CLASS_MC = "text-dim underline underline-offset-2";
// a link beside a card's or a row's controls → the 24 target (§7.15)
const LINK_TARGET_CLASS_MC = `inline-target ${LINK_CLASS_MC}`;

// Model domain section — edited value (Model) vs measured (Live) + when it takes effect.
function DomainsSectionMC({
	state,
	domains,
	knownModels,
	form,
	baseline,
	errors,
	onModelChange,
}) {
	const rows = sortDomainsMC(domains || []);
	const timing = getApplyTimingMC(rows);

	return (
			<Card
				size="M"
				title="Daemon model"
				sub={timing.meta}
				info={
					<SettingsInfoMC
						caveat={timing.caveat}
						title="What the helper runs"
						rows={rows.map((d) => DOMAIN_META_MC[d.domain] && { ...DOMAIN_META_MC[d.domain], savedId: d.desired })}
					/>
				}
				infoLabel={SETTINGS_INFO_LABEL_MC}
				mark={state === "ready" ? <UnreadMarkMC rows={rows} metaOf={DOMAIN_META_MC} /> : null}
				isFlush={state !== "unavailable"}>
				{state === "unavailable" ? (
					<SectionUnavailableMC />
				) : (
					<Table
						caption="Daemon model per background call"
						widths={LEDGER_COL_WIDTHS_MC}
						className={LEDGER_TABLE_CLASS_MC}
						bodies={[{ key: "domains", isBusy: state === "loading", rows: (
							state === "loading" ? (
								<SkeletonRows
									rows={DOMAIN_ORDER_MC.length}
									columns={LEDGER_COL_COUNT_MC}
									rowHeight={LEDGER_ROW_HEIGHT_MC}
								/>
							) : rows.length === 0 ? (view) => (
								<EmptyRowMC
									view={view}
									message="No model domains reported."
								/>
							) : (view) => (
								rows.map((d) => (
									<DomainRowMC
										key={d.domain}
										view={view}
										domain={d}
										departure={timing.departures.get(d.domain)}
										knownModels={knownModels}
										value={form.models[d.domain] ?? ""}
										defaultValue={baseline?.models[d.domain] ?? ""}
										error={errors[d.domain]}
										onChange={(v) => onModelChange(d.domain, v)}
									/>
								))
							)
						) }]}
					/>
				)}
			</Card>
	);
}

// Empty roster — states zero rows explicitly, so it never reads as a failed load.
function EmptyRowMC({ view, message }) {
	return (
		<TableRow view={view}>
			<TableCell view={view} kind="span">
				<div className="fs-meta text-faint">{message}</div>
			</TableCell>
		</TableRow>
	);
}

function RowHintMC({ hint }) {
	if (!hint) return null;

	return <div className="fs-meta text-faint is-wrap">{hint}</div>;
}

// Full descriptions in one labelled list per section — a note per row repeats one affordance N times.
function TierNotesMC({ title, rows }) {
	const notes = rows.filter((meta) => meta && (meta.desc || meta.savedId));
	if (notes.length === 0) return null;

	return (
		<section className="text-dim" aria-label={title}>
			<SectionLabel level={3}>{title}</SectionLabel>
			<dl className="mt-label flex flex-col gap-list">
				{notes.map((meta) => (
					<div key={meta.label}>
						<dt className="text-ink">{meta.label}</dt>
						{meta.desc && <dd className="is-wrap">{getDescNodesMC(meta)}</dd>}
						{meta.note && <dd className="is-wrap">{meta.note}</dd>}
						{/* the select shows the friendly name → the saved id is read here, by keyboard and touch too */}
						{meta.savedId && <dd>Saved id <MachineString>{meta.savedId}</MachineString></dd>}
					</div>
				))}
			</dl>
		</section>
	);
}

// a flag or env name inside the sentence → mono through MachineString, the words around it stay sans
function getDescNodesMC({ desc, machine }) {
	const at = machine ? desc.indexOf(machine) : -1;
	if (at === -1) return desc;

	return (
		<>
			{desc.slice(0, at)}
			<MachineString>{machine}</MachineString>
			{desc.slice(at + machine.length)}
		</>
	);
}

// payload carries no resolved settings.json model → name the source an inherit value follows
const INHERIT_LIVE_LABEL_MC = {
	"inherit (settings.json)": "settings.json model (inherit)",
};

function getLiveModelLabelMC(value) {
	return INHERIT_LIVE_LABEL_MC[value] ?? getModelOptionLabelMC(value);
}

// A read-only value stands where a control would → it takes the control height, so the row keeps its rhythm.
const CONTROL_LINE_STYLE_MC = { minHeight: "var(--ctl-min-h)" };

/**
 * The line slot under a daemon control — empty at rest; its first 24 is reserved, so no state moves the row until a second line.
 * Lines in order: invalid entry · rejected file value · a differing value in effect · no value read · the saved value + Reset.
 * In effect = the value read back from the file; agreeing with the saved target is silence.
 */
function LiveValueMC({ errorId, error, fileError, value, drift, driftTitle, source, overridden, savedValue, onReset }) {
	const isRead = value != null;
	return (
		<div data-slot="line-slot" className="fs-meta mt-stack flex flex-col" style={SAVED_LINE_STYLE_MC}>
			{error && <AlertLineMC id={errorId}>{error}</AlertLineMC>}
			{fileError && <AlertLineMC detail={fileError}>File value rejected</AlertLineMC>}
			{!fileError && drift && isRead && <InEffectLineMC value={value} title={driftTitle} />}
			{/* null live value = source unreadable or key missing → never claim a read */}
			{!fileError && !isRead && source && (
				<div className="text-faint flex items-center" style={SAVED_LINE_STYLE_MC} title={`No value read from ${source}`}>
					No value read
				</div>
			)}
			<GhostResetMC overridden={overridden} defaultValue={savedValue} onReset={onReset} />
		</div>
	);
}

// ✕ + words in crit, announced at once; a detail (the server's reason) wraps under it in dim
function AlertLineMC({ id, detail, children }) {
	return (
		<div id={id} role="alert">
			<div className="text-crit">
				<span aria-hidden="true">✕ </span>
				{children}
			</div>
			{detail && <div className="text-dim is-wrap">{detail}</div>}
		</div>
	);
}

// one line: the glyph and words name the state, the value is cut with its title; the line's title says what to do
function InEffectLineMC({ value, title }) {
	return (
		<div className="flex items-center gap-label-inline min-w-0" style={SAVED_LINE_STYLE_MC} title={title}>
			<Icon name="warn" size={12} className="text-warn flex-shrink-0" />
			<span className="text-dim flex-shrink-0">In effect:</span>
			<span className="text-ink truncate" title={value}>
				{value}
			</span>
		</div>
	);
}

function getApplyModeMetaMC(mode) {
	return APPLY_MODE_META_MC[mode] || { when: mode, desc: "" };
}

/**
 * A card's take-effect timing: the daemon-config mode as header meta in every state, its caveat for the drawer,
 * and departures (domain → that row's own "Applies …" line, rendered in the row only).
 */
function getApplyTimingMC(rows) {
	const mode = DAEMON_APPLY_MODE_MC;
	const departures = new Map();
	for (const r of rows) {
		if (r.apply_mode && r.apply_mode !== mode) departures.set(r.domain, getApplyLineMC(r.apply_mode));
	}
	return { meta: getApplyLineMC(mode), caveat: getApplyModeMetaMC(mode).desc || null, departures };
}

function getApplyLineMC(mode) {
	return `Applies ${getApplyModeMetaMC(mode).when}`;
}

function DomainRowMC({
	view,
	domain: d,
	departure,
	knownModels,
	value,
	defaultValue,
	error,
	onChange,
}) {
	const meta = DOMAIN_META_MC[d.domain] || {
		label: d.domain,
		editable: d.editable !== false,
	};
	// Server editable=false wins — if it disagrees with the UI meta, conservatively read-only.
	const editable = d.editable !== false && meta.editable !== false;
	const id = `mc-model-${d.domain}`;

	return (
		<TableRow view={view} className="is-top-aligned">
			<TableCell view={view} textRole="label">
				<div className="fs-body font-medium text-ink tbl-first-line">{meta.label}</div>
				<RowHintMC hint={departure} />
			</TableCell>
			<TableCell view={view} textRole="label">
				{editable ? (
					<ModelSelectMC id={id} domain={d.domain} knownModels={knownModels} value={value} error={error} onChange={onChange} />
				) : (
					// read-only value on the control line → the column rhythm holds without a field box
					(value || d.desired) && (
						<div className="flex items-center text-ink" style={CONTROL_LINE_STYLE_MC}>
							{getModelOptionLabelMC(value || d.desired)}
						</div>
					)
				)}
				<PricingNoteMC pricingKnown={d.pricing_known} />
				<LiveValueMC
					errorId={`${id}-error`}
					error={error}
					value={getLiveModelLabelMC(d.actual)}
					drift={d.drift}
					source={meta.source}
					driftTitle="Live value differs from the saved target — press Save again"
					overridden={editable && defaultValue !== undefined && value !== defaultValue}
					savedValue={defaultValue && getModelOptionLabelMC(defaultValue)}
					onReset={() => onChange(defaultValue)}
				/>
			</TableCell>
		</TableRow>
	);
}

// Model pick = the house Select (one-row combo: the options are known_models) + a custom-id entry slot.
// A value outside the list (empty included) = custom mode, shown as CUSTOM_OPTION_MC.
// Its error, saved value and reset sit in the row's line slot under it.
function ModelSelectMC({ id, domain, knownModels, value, error, onChange }) {
	const isListed = knownModels.includes(value);
	const isCustom = !isListed;
	const meta = DOMAIN_META_MC[domain];
	const label = meta ? meta.label : domain;

	const handleSelect = (opt) => {
		// entering '__custom__' = start custom mode with an empty string.
		if (opt === CUSTOM_OPTION_MC) {
			if (!isCustom) onChange("");
			return;
		}
		onChange(opt);
	};

	const selectOptions = [
		...knownModels.map((opt) => ({ key: opt, label: getModelOptionLabelMC(opt), title: getModelOptionTitleMC(opt) })),
		{ key: CUSTOM_OPTION_MC, label: "custom…" },
	];

	// custom mode → the entry field owns the crit edge, so the select drops it (one ring; the worded message serves both)
	return (
		<Select
			id={id}
			label={`${label} model`}
			isLabelHidden
			isError={Boolean(error) && !isCustom}
			value={isCustom ? CUSTOM_OPTION_MC : value}
			options={selectOptions}
			onChange={handleSelect}
			title={isListed ? value : undefined}
			aria-describedby={error && !isCustom ? `${id}-error` : undefined}
		>
			{isCustom && (
				<input
					type="text"
					className={`field field--mono${error ? " is-error" : ""}`}
					value={value}
					placeholder="model id (lowercase)"
					autoComplete="off"
					autoCapitalize="none"
					autoCorrect="off"
					spellCheck={false}
					onChange={(e) => onChange(e.target.value)}
					aria-label={`${label} custom model id`}
					aria-invalid={error ? "true" : undefined}
					aria-describedby={error ? `${id}-error` : undefined}
				/>
			)}
		</Select>
	);
}

// The select shows the friendly name, so its column never clips an id mid-word; an id outside the naming pattern shows itself.
function getModelOptionLabelMC(model) {
	return getDisplayName("model", model) ?? model;
}

// The full id leads the option tooltip, then the capability line.
function getModelOptionTitleMC(model) {
	return [model, MODEL_CAP_MC[model]].filter(Boolean).join(" — ");
}

// Unpriced tier only — the section header carries the one Cost & usage link.
function PricingNoteMC({ pricingKnown }) {
	if (pricingKnown !== false) return null;

	return <WarnNoteMC>No price listed — billed at the conservative fallback rate</WarnNoteMC>;
}

// a value's second line: what is off about it, behind the warn glyph
function WarnNoteMC({ children }) {
	return (
		<div className="fs-meta mt-stack text-dim">
			<span className="text-warn" aria-hidden="true">
				{TONE_GLYPH.warn}
			</span>{" "}
			{children}
		</div>
	);
}

// Saved value + reset — drawn only for an edit away from the saved value, inside the line slot's reserved 24.
function GhostResetMC({ overridden, defaultValue, onReset }) {
	if (!overridden) return null;

	return (
		<div className="text-faint flex items-center gap-label-inline flex-wrap" style={SAVED_LINE_STYLE_MC}>
			{defaultValue && (
				<>
					<span>Saved:</span>
					<span className="text-dim">{defaultValue}</span>
				</>
			)}
			<button
				type="button"
				className={LINK_TARGET_CLASS_MC}
				onClick={onReset}
				aria-label="Reset this field to the saved value"
			>
				Reset
			</button>
		</div>
	);
}

// per-call budget cap section — input + measured + when it takes effect (a single-call cap, not a monthly billing cap).
function BudgetsSectionMC({
	state,
	budgets,
	form,
	baseline,
	errors,
	onBudgetChange,
}) {
	const rows = sortBudgetsMC(budgets || []);
	const timing = getApplyTimingMC(rows);

	return (
		<Card
			size="M"
			title="Per-call budget caps"
			mark={state === "ready" ? <UnreadMarkMC rows={rows} metaOf={BUDGET_META_MC} /> : null}
			right={
				// cost/outcome payload carries no per-call maximum → Cost & usage is the reference point
				<Link href="#cost" className="fs-meta inline-target">
					Recent costs
				</Link>
			}
			sub={timing.meta}
			info={
				<SettingsInfoMC
					caveat={timing.caveat}
					lead="A cap that trips aborts the runaway call."
					title="What each cap covers"
					rows={rows.map((b) => BUDGET_META_MC[b.domain])}
				/>
			}
			infoLabel={SETTINGS_INFO_LABEL_MC}
			isFlush={state !== "unavailable"}>
			{state === "unavailable" ? (
				<SectionUnavailableMC />
			) : (
				<Table
					caption="Per-call budget cap per background call"
					widths={LEDGER_COL_WIDTHS_MC}
					className={LEDGER_TABLE_CLASS_MC}
					bodies={[{ key: "budgets", isBusy: state === "loading", rows: (
						state === "loading" ? (
							<SkeletonRows
								rows={2}
								columns={LEDGER_COL_COUNT_MC}
								rowHeight={LEDGER_ROW_HEIGHT_MC}
							/>
						) : rows.length === 0 ? (view) => (
							<EmptyRowMC
								view={view}
								message="No budget caps reported."
							/>
						) : (view) => (
							rows.map((b) => (
								<BudgetRowMC
									key={b.domain}
									view={view}
									budget={b}
									departure={timing.departures.get(b.domain)}
									value={form.budgets[b.domain] ?? ""}
									defaultValue={baseline?.budgets[b.domain] ?? ""}
									error={errors[b.domain]}
									onChange={(v) => onBudgetChange(b.domain, v)}
								/>
							))
						)
					) }]}
				/>
			)}
		</Card>
	);
}

// Placeholder of the per-call cap input — advertises the shipped default actually in force when nothing is entered.
// A top-level `const` is unreachable from the vm sandbox test (module lexical scope), but a top-level
// function is reachable — the client unit test catches the mirror drifting from the server SoT.
function budgetPlaceholderMC() {
	return BUDGET_SEED_DEFAULT_MC;
}

/**
 * One budget row — $ input (2-decimal string) + immediate field-adjacent role=alert on invalid
 * + measured + ghost default/reset, all three in the line slot under the field.
 */
function BudgetRowMC({ view, budget: b, departure, value, defaultValue, error, onChange }) {
	const id = `mc-budget-${b.domain}`;
	const meta = BUDGET_META_MC[b.domain] || { label: b.domain };
	// Save banner points at "the highlighted fields" → the field is marked the moment it is invalid.
	const showError = Boolean(error);

	return (
		<TableRow view={view} className="is-top-aligned">
			<TableCell view={view} textRole="label">
				<div className="fs-body font-medium text-ink tbl-first-line">{meta.label}</div>
				<RowHintMC hint={departure} />
			</TableCell>
			<TableCell view={view} textRole="label">
				<span className={`field-affix${showError ? " is-error" : ""}`}>
					<span className="field-affix__sym">$</span>
					<input
						type="text"
						inputMode="decimal"
						className="field tabular-nums text-right"
						value={value}
						placeholder={budgetPlaceholderMC()}
						autoComplete="off"
						onChange={(e) => onChange(e.target.value)}
						aria-label={`${meta.label} per-call cap in USD`}
						aria-invalid={showError ? "true" : undefined}
						aria-describedby={showError ? `${id}-error` : undefined}
					/>
				</span>
				<LiveValueMC
					errorId={`${id}-error`}
					error={error}
					value={b.actual ? `$${b.actual}` : null}
					drift={b.drift}
					source={meta.source}
					driftTitle="daemon-config.json differs from the saved cap — press Save again"
					overridden={defaultValue !== undefined && value !== defaultValue}
					savedValue={defaultValue}
					onReset={() => onChange(defaultValue)}
				/>
			</TableCell>
		</TableRow>
	);
}

// Daemon call-tier section — the --effort level and output-token cap per self-improve call.
function TiersSectionMC({
	state,
	tiers,
	isFileRead,
	form,
	baseline,
	errors,
	onTierChange,
}) {
	// server order = TIER_DOMAINS order; an unknown knob renders with fallback meta (never dropped)
	const rows = tiers || [];
	const timing = getApplyTimingMC(rows);

	return (
		<Card
			size="M"
			title="Daemon call tiers"
			sub={timing.meta}
			info={
				<SettingsInfoMC
					caveat={timing.caveat}
					title="What each setting does"
					rows={rows.map((t) => TIER_META_MC[t.domain])}
				/>
			}
			infoLabel={SETTINGS_INFO_LABEL_MC}
			isFlush={state !== "unavailable"}>
			{state === "unavailable" ? (
				<SectionUnavailableMC />
			) : (
				<Table
					caption="Effort level and output-token cap per background call, and the self-improve budget per cycle"
					widths={LEDGER_COL_WIDTHS_MC}
					className={LEDGER_TABLE_CLASS_MC}
					bodies={[{ key: "tiers", isBusy: state === "loading", rows: (
						state === "loading" ? (
							<SkeletonRows
								rows={Object.keys(TIER_META_MC).length}
								columns={LEDGER_COL_COUNT_MC}
								rowHeight={LEDGER_ROW_HEIGHT_MC}
							/>
						) : rows.length === 0 ? (view) => (
							<EmptyRowMC
								view={view}
								message="No call tiers reported."
							/>
						) : (view) => (
							rows.map((t) => (
								<TierRowMC
									key={t.domain}
									view={view}
									tier={t}
									departure={timing.departures.get(t.domain)}
									value={form.tiers?.[t.domain] ?? "inherit"}
									defaultValue={baseline?.tiers?.[t.domain] ?? "inherit"}
									error={errors[t.domain]}
									isFileRead={isFileRead}
									onChange={(v) => onTierChange(t.domain, v)}
								/>
							))
						)
					) }]}
				/>
			)}
		</Card>
	);
}

// The unset effort level: a short option label that fits the select, the whole meaning in its title.
const EFFORT_INHERIT_TITLE_MC = `${CLI_DEFAULT_LABEL_MC} — no ${EFFORT_FLAG_MC} flag`;
const EFFORT_OPTIONS_MC = [{ key: "inherit", label: CLI_DEFAULT_LABEL_MC, title: EFFORT_INHERIT_TITLE_MC }, ...EFFORT_LEVEL_OPTIONS_MC];

/**
 * One knob row — an effort select (CLI default + the five levels) or a token-count field where
 * blank = unset ('inherit'), plus In effect and the saved-value reset.
 */
function TierRowMC({ view, tier: t, departure, value, defaultValue, error, isFileRead, onChange }) {
	const meta = TIER_META_MC[t.domain] || { label: t.domain, kind: "", source: "daemon-config.json" };
	const showError = Boolean(error);
	const unsetLabel = meta.unsetLabel ?? CLI_DEFAULT_LABEL_MC;
	// absent key = the unset state, not an unread one — unless the file itself was not read
	const live = t.actual ?? (isFileRead ? unsetLabel : null);
	const labelOf = (v) => (v === "inherit" ? unsetLabel : v);
	const id = `mc-tier-${t.domain}`;

	return (
		<TableRow view={view} className="is-top-aligned">
			<TableCell view={view} textRole="label">
				<div className="fs-body font-medium text-ink tbl-first-line">{meta.label}</div>
				<RowHintMC hint={departure} />
			</TableCell>
			<TableCell view={view} textRole="label">
				{meta.kind === "effort" ? (
					<Select
						id={id}
						label={`${meta.label} level`}
						isLabelHidden
						isError={showError}
						value={value}
						options={EFFORT_OPTIONS_MC}
						onChange={onChange}
						title={value === "inherit" ? EFFORT_INHERIT_TITLE_MC : value}
						aria-describedby={showError ? `${id}-error` : undefined}
					/>
				) : (
					<input
						type="text"
						inputMode={meta.kind === "cycle-budget" ? "decimal" : "numeric"}
						className={`field tabular-nums${showError ? " is-error" : ""}`}
						value={value === "inherit" ? "" : value}
						placeholder={unsetLabel}
						autoComplete="off"
						onChange={(e) => onChange(e.target.value === "" ? "inherit" : e.target.value)}
						aria-label={meta.label}
						aria-invalid={showError ? "true" : undefined}
						aria-describedby={showError ? `${id}-error` : undefined}
					/>
				)}
				{/* a rejected file value is in effect nowhere — the daemon refuses the whole cycle */}
				<LiveValueMC
					errorId={`${id}-error`}
					error={error}
					fileError={t.file_error}
					value={labelOf(live)}
					drift={t.drift}
					source={meta.source}
					driftTitle="daemon-config.json differs from the saved setting — press Save again"
					overridden={value !== defaultValue}
					savedValue={labelOf(defaultValue)}
					onReset={() => onChange(defaultValue)}
				/>
			</TableCell>
		</TableRow>
	);
}

// Disclosure of the daemon-config.json result on Save — only for saves that did not write cleanly (no silent skip).
function SurfaceResultCardMC({ result, onDismiss }) {

	return (
		<Card
			title="Save touched 1 surface"
			right={
				<button
					type="button"
					className="btn ghost icon"
					onClick={onDismiss}
					aria-label="Dismiss save results"
					title="Dismiss save results">
					<Icon name="x" size={16} />
				</button>
			}>
			<SurfaceResultRowMC result={result} />
		</Card>
	);
}

const SURFACE_STATUS_MC = {
	ok: { word: "Written", tone: "ok" },
	skipped: { word: "Skipped", tone: "warn" },
	failed: { word: "Failed", tone: "crit" },
};

// Words for the status, mono for the surface id alone — a missing reason is left out, never dashed.
function SurfaceResultRowMC({ result: r }) {
	const status = SURFACE_STATUS_MC[r.status];

	return (
		<div className="flex items-center gap-control fs-meta">
			<Badge role="status" tone={status.tone} icon={true}>
				{status.word}
			</Badge>
			<span className="text-dim truncate min-w-0">
				<MachineString>{r.surface}</MachineString>
			</span>
			{r.reason && <span className="text-faint truncate">{r.reason}</span>}
		</div>
	);
}

// Config drift banner — one remedy, carried here only: file mismatch or any drifted row raises it.
// warn-tone: structural consistency signal (info-tone is architecture-screen only).
function DriftBannerMC({ sync, onResync, saving }) {
	// Remedies differ — Save fixes drift/file-missing/file-invalid, db-setup fixes pending-migration.
	const pendingMigration = sync === "pending-migration";
	const { title, body } = getDriftCopyMC(sync);
	const resync =
		!pendingMigration && onResync ? (
			<button className="btn primary sm" onClick={onResync} disabled={saving}>
				Save again
			</button>
		) : null;

	return <AlertCard tone="warn" title={title} body={body} actions={resync} />;
}

function getDriftCopyMC(sync) {
	if (sync === "pending-migration") return getMigrationCopyMC();
	if (sync === "file-invalid") {
		return {
			title: "The daemon rejects a value in daemon-config.json",
			body: "Every daemon cycle stops until it is rewritten. Save again writes the saved setting over it.",
		};
	}
	return {
		title: "Saved config not yet fully live",
		body: "Save again to rewrite the surfaces that consume these values.",
	};
}

function getMigrationCopyMC() {
	return {
		title: "Config rows still carry their pre-rename names",
		body: (
			<>
				Values below are read from the old rows. Run{" "}
				<MachineString>glass-atrium db-setup</MachineString> to complete the
				rename.
			</>
		),
	};
}

// Discard confirmation dialog — DetailSurface confirm variant. Explicit consequence text +
// red-OUTLINE confirm button (not a filled .btn.danger — destructive emphasis via outline) + secondary cancel.
function DiscardConfirmMC({ onConfirm, onCancel }) {

	const footer = (
		<>
			<button
				type="button"
				className="btn ghost sm"
				onClick={onCancel}
				aria-label="Keep editing"
			>
				Keep editing
			</button>
			<button
				type="button"
				className="btn sm"
				onClick={onConfirm}
				style={{
					borderColor: "rgb(var(--crit))",
					color: "rgb(var(--crit))",
					background: "transparent",
				}}
				aria-label="Discard all unsaved changes"
			>
				Discard changes
			</button>
		</>
	);

	return (
		<DetailSurface
			open={true}
			variant="confirm"
			onClose={onCancel}
			suppressOutsideClose
			title="Discard unsaved changes?"
			footer={footer}
		>
			<p className="fs-body text-dim">
				This reverts every field back to the last saved values. Any edits you
				have not saved will be lost — this cannot be undone.
			</p>
		</DetailSurface>
	);
}

// Shared chrome
function ErrorBannerMC({ title, detail, onRetry }) {
	const copy = getErrorCopy(detail, "");
	const retry = (
		<button className="btn sm" onClick={onRetry} aria-label="Retry">
			Retry
		</button>
	);

	return (
		<AlertCard
			tone="crit"
			title={title}
			body={copy.next}
			details={copy.detail}
			actions={retry}
		/>
	);
}

// Card-head count of unread rows that name no source → such a row renders nothing; a sourced row says it itself.
function UnreadMarkMC({ rows, metaOf }) {
	const count = rows.filter((row) => !row.drift && row.actual == null && !metaOf[row.domain]?.source).length;
	return count === 0 ? null : <HeadMarkMC text={`${count} not read`} />;
}

// One warn glyph + words in a card head — said once per card, never per row.
function HeadMarkMC({ text }) {
	return (
		<span className="fs-meta text-dim flex items-center gap-label-inline">
			<Icon name="warn" size={12} className="text-warn" />
			{text}
		</span>
	);
}

// Unavailable must read as 'not read', never as zero — the cause rides the alarm lane.
function SectionUnavailableMC({ message = "Not available — the saved config could not be loaded." }) {
	return <div className="fs-meta text-faint">{message}</div>;
}

// Pure helpers
function buildFormMC(data) {
	const form = {};
	for (const [group, rowsKey] of Object.entries(FORM_GROUP_ROWS_MC)) {
		form[group] = {};
		for (const row of data[rowsKey] || []) {
			// unset knob = the CLI default · unset model or cap = an empty field
			form[group][row.domain] = row.desired ?? (group === "tiers" ? "inherit" : "");
		}
	}
	return form;
}

// PUT only the changes (partial contract) — no changes = null (basis for disabling Save).
function diffFormMC(baseline, form) {
	const payload = {};
	for (const group of FORM_GROUPS_MC) {
		const changed = {};
		for (const [key, v] of Object.entries(form[group] || {})) {
			if ((baseline[group] || {})[key] !== v) changed[key] = v;
		}
		if (Object.keys(changed).length > 0) payload[group] = changed;
	}
	return Object.keys(payload).length > 0 ? payload : null;
}

// Client-side pre-validation — only a UX mirror of the server 400; the server is authoritative (validate-all-first contract).
// No client mirror for the bare alias (opus/sonnet/haiku) reject — the server is the validation authority.
function validateFormMC(form, knownModels) {
	const errors = {};

	for (const [domain, value] of Object.entries(form.models)) {
		if (knownModels.includes(value)) continue;
		if (value === "") {
			errors[domain] = "Enter a model id";
		} else if (!FREE_TEXT_MODEL_RE_MC.test(value)) {
			errors[domain] =
				"Lowercase letters, digits, dot, hyphen, brackets only — max 128 chars";
		}
	}

	// Each per-call cap is validated independently — no cross-field invariant like daily≤monthly (single-call cap).
	for (const [key, v] of Object.entries(form.budgets)) {
		if (!BUDGET_RE_MC.test(v)) {
			errors[key] = `Two decimals, $${BUDGET_MIN_USD_MC.toFixed(2)} to $${BUDGET_MAX_USD_MC.toFixed(2)}`;
			continue;
		}
		const n = Number(v);
		if (n < BUDGET_MIN_USD_MC || n > BUDGET_MAX_USD_MC) {
			errors[key] =
				`Must be between $${BUDGET_MIN_USD_MC.toFixed(2)} and $${BUDGET_MAX_USD_MC.toFixed(2)}`;
		}
	}

	// 'inherit' = unset on every knob; a knob this screen has no meta for is left to the server.
	for (const [key, v] of Object.entries(form.tiers || {})) {
		if (v === "inherit") continue;
		const kind = TIER_META_MC[key]?.kind;
		if (kind === "effort" && !EFFORT_LEVELS_MC.includes(v)) {
			errors[key] = `Pick ${CLI_DEFAULT_LABEL_MC} or one of: ${EFFORT_LEVELS_MC.join(", ")}`;
		} else if (kind === "output-cap" && !OUTPUT_CAP_RE_MC.test(v)) {
			errors[key] = "Whole number, 1 to 999999, or blank";
		} else if (kind === "cycle-budget" && !isCycleBudgetValueMC(v)) {
			errors[key] = `Two decimals, at least $${CYCLE_BUDGET_MIN_USD_MC.toFixed(2)}, or blank for ${NO_CEILING_LABEL_MC.toLowerCase()}`;
		}
	}

	return errors;
}

function sortDomainsMC(domains) {
	const orderOf = (d) => {
		const i = DOMAIN_ORDER_MC.indexOf(d.domain);
		return i === -1 ? DOMAIN_ORDER_MC.length : i;
	};
	return domains.slice().sort((a, b) => orderOf(a) - orderOf(b));
}

function sortBudgetsMC(budgets) {
	const orderOf = (b) => {
		const i = BUDGET_ORDER_MC.indexOf(b.domain);
		return i === -1 ? BUDGET_ORDER_MC.length : i;
	};
	return budgets.slice().sort((a, b) => orderOf(a) - orderOf(b));
}

// Refresh landing — unsaved edits survive; every untouched field takes the new read.
function getRefreshedFormMC(form, prevData, data) {
	return form && prevData ? getMergedFormMC(form, buildFormMC(prevData), data) : buildFormMC(data);
}

// A field that differs from `base` is an edit and stays; every other field takes the server's value.
function getMergedFormMC(form, base, data) {
	const next = buildFormMC(data);
	for (const group of FORM_GROUPS_MC) {
		for (const key of Object.keys(next[group])) {
			const edit = form[group][key];
			if (edit !== undefined && edit !== base[group][key]) next[group][key] = edit;
		}
	}
	return next;
}

// Banner remedy payload — re-sends the saved target of every drifted row, so the PUT reaches the
// render side effects with nothing edited. Unsaved edits win: the response overwrites every
// field as it was sent, so an edit left out here would be discarded.
function resyncPayloadMC(data, edits) {
	const fileDrift = (data.daemon_config_sync ?? "ok") !== "ok";
	const payload = {};
	for (const [group, rowsKey] of Object.entries(FORM_GROUP_ROWS_MC)) {
		const targets = {};
		for (const row of data[rowsKey] || []) {
			// a rejected knob with no saved row is rewritten to the CLI default its row shows
			const target = row.desired ?? (row.file_error ? "inherit" : null);
			if ((row.drift || fileDrift) && target) targets[row.domain] = target;
		}
		Object.assign(targets, edits?.[group] || {});
		if (Object.keys(targets).length > 0) payload[group] = targets;
	}
	return Object.keys(payload).length > 0 ? payload : null;
}

// Header token = file sync ∪ any row drift — the same trigger as the banner, so the two never disagree.
function headerSyncMC(data) {
	const rows = [...(data?.domains || []), ...(data?.budgets || [])];
	if (rows.length === 0) return "empty";

	const sync = data?.daemon_config_sync;
	return sync === "ok" && hasRowDriftMC(data) ? "drift" : sync;
}

// Row drift present — banner trigger, true on one drifted row of any form group.
function hasRowDriftMC(data) {
	return Object.values(FORM_GROUP_ROWS_MC).some((rowsKey) => (data?.[rowsKey] || []).some((r) => r.drift));
}

// A clean write → null: a clean save is announced by the toast alone.
function getSurfaceProblemMC(data) {
	return data.surfaces.find((r) => r.status !== "ok") ?? null;
}

// Unsaved count = fields in the partial PUT payload, so the wording matches what is sent.
function countChangesMC(payload) {
	if (!payload) return 0;
	return FORM_GROUPS_MC.reduce((n, group) => n + Object.keys(payload[group] || {}).length, 0);
}

async function fetchJsonMC(url, signal) {
	const res = await fetch(url, {
		signal,
		headers: { Accept: "application/json" },
	});
	if (!res.ok) throw await getFetchError(res);
	return res.json();
}

async function putJsonMC(url, payload) {
	const res = await fetch(url, {
		method: "PUT",
		headers: { "content-type": "application/json", Accept: "application/json" },
		body: JSON.stringify(payload),
	});
	if (!res.ok) throw await getFetchError(res, SAVE_ERROR_BODY_MAX_MC);
	return res.json();
}

export { ScreenModelConfig };
