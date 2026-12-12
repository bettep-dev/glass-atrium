// Claude docs management screen — registered in the app.jsx Screens lookup as window.ScreenClaudedDocs.
//
// Viewer body safety — 2-layer sanitize (server DOMPurify→SHA256, client re-sanitize→DOMParser→React tree).
//   · Why no iframe sandbox — the body depends on the Tailwind CDN JIT → when the sandbox blocks scripts, utility classes become no-ops.
//   · Global <style> selectors are prefix-scoped to the .doc-body-isolation container.
//
// Data model:
//   - audience (exposed/hidden) — legacy rows may arrive with ops/public/agent-only values, so normalize on read.
//   - html_path  — monitor-internal FS path (no direct user access — goes through the viewer).
const {
	useState: useStateCD,
	useEffect: useEffectCD,
	useRef: useRefCD,
	useCallback: useCallbackCD,
} = React;

// Work stages in screen order — stored token + its label. The meter fills to
// the stage's 1-based rank, so the labels and the steps stay one vocabulary.
const DOC_STAGES_CD = [
	{ value: "doc_review", label: "Doc review" },
	{ value: "implementing", label: "Implementing" },
	{ value: "impl_review", label: "Impl review" },
	{ value: "impl_done", label: "Impl done" },
	{ value: "done", label: "Done" },
];

const TERMINAL_STAGE_CD = "done";

// Retired in-flight token — read as the first stage (server parity), never written back.
const RETIRED_STAGE_ALIAS_CD = "progress";

// Reserved last-status-model literal for the operator's own action — a literal rather than an
// absent value, so the screen renders it distinctly from a model id.
const OPERATOR_ACTOR_CD = "operator";

// Title-cell lead slot width (a size, not spacing) — the snippet and the Title header indent by it plus the row gap.
const DOC_LEAD_SLOT_PX_CD = 20;

const LEDGER_CD = {
	// .tbl th/td inline padding per column class (base.css): an edge cell is 16 + 12, an interior cell 12 + 12
	PADDING: { edge: 28, interior: 24 },
	/**
	 * px floor each ledger column holds before the table scrolls sideways → th widths + every ledger/rail container threshold derive from here.
	 * Each floor = measured content + its column's padding class (select and created are the edge columns).
	 * Container queries cannot read var() → the <style> block interpolates these.
	 */
	FLOOR: {
		select: 44, // 16px checkbox + edge 28 — .doc-checkbox-cell takes this width
		status: 168, // widest face, "Implementing" + its row menu, 136.9px natural in Pretendard + 7.1 slack + interior 24 — the ledger caps the status at this floor minus interior and ellipsizes a wider face's label
		id: 86, // "#" + 6 digits in 13px mono, 54.6 (7 × 0.6em) + 7.4 slack = 62 + interior 24
		title: 434, // a title beside its trailing "rev of #N" link · the Documents title floor stays
		tags: 148, // 124 content allowance + interior 24
		author: 134, // 110 content allowance: "qa-code-reviewer", the longest shown agent name, 105.4 in Pretendard + 4.6 slack · + interior 24
		created: 100, // 72 content allowance (a 3-digit age, then the stale glyph inline: gap 4 · glyph 12 — the word rides the glyph's title and sr-only text) + edge 28
		titleNarrow: 240,
		// Tags drops first + the narrow title floor applies only below this sum → both left out
		get sum() {
			return this.select + this.status + this.id + this.title + this.author + this.created;
		},
		// the narrowest wide ledger (no Tags, narrow title) → a thinner one stacks its rows, never scrolls sideways
		get stackBelow() {
			return this.sum - this.title + this.titleNarrow;
		},
	},
};

// Show filter options. countKey indexes the server's group-unit counts (group_counts);
// a count the payload does not carry renders as nothing, never as 0.
const DOC_STATUS_OPTIONS_CD = [
	{ value: "open", label: "Open", countKey: "open" },
	{ value: TERMINAL_STAGE_CD, label: "Done", countKey: "done" },
	{ value: "", label: "All", countKey: "total" },
];

// Stored token → its stage entry · null = a token no stage covers (rendered as unavailable).
function stageEntryCD(stored) {
	if (stored === RETIRED_STAGE_ALIAS_CD) return DOC_STAGES_CD[0];
	return DOC_STAGES_CD.find((stage) => stage.value === stored) || null;
}

// 1-based rank the meter fills to · 0 = no stage covers the token.
function stageRankCD(stored) {
	const entry = stageEntryCD(stored);
	return entry ? DOC_STAGES_CD.indexOf(entry) + 1 : 0;
}

// The stage a ledger row renders — a group row states its least-advanced member stage, since
// its representative is picked by display_order.
function rowStageCD(row) {
	return row?.group_doc_status ?? row?.doc_status ?? null;
}

// Rows in stage order, stable within a stage. A token no stage covers sorts last so it stays
// visible instead of vanishing between sections.
function sortRowsByStageCD(rows) {
	return rows
		.map((row, index) => ({
			row,
			index,
			rank: stageRankCD(rowStageCD(row)) || DOC_STAGES_CD.length + 1,
		}))
		.sort((a, b) => a.rank - b.rank || a.index - b.index)
		.map((entry) => entry.row);
}

const DAY_MS_CD = 86_400_000;
const FRESH_AGE_DAYS_CD = 3;
// past this many days an open document reads as stale
const STALE_AGE_DAYS_CD = 7;

function getAgeLabelCD(days) {
	return days === 0 ? "today" : `${days}d`;
}

// Whole days since creation · null when the timestamp is missing or unparseable.
function getDocAgeCD(iso, nowMs) {
	const createdMs = iso ? Date.parse(iso) : Number.NaN;
	if (Number.isNaN(createdMs)) return null;

	const days = Math.max(0, Math.floor((nowMs - createdMs) / DAY_MS_CD));
	const bucket = days < FRESH_AGE_DAYS_CD ? "fresh" : days <= STALE_AGE_DAYS_CD ? "aging" : "stale";
	return { days, label: getAgeLabelCD(days), bucket, isStale: bucket === "stale" };
}

// A row's age · stale only on an open row — a done document never goes stale.
function getRowAgeCD(row, nowMs) {
	const age = getDocAgeCD(row.created_at, nowMs);
	return { age, isStale: age?.isStale === true && getOpenStageEntryCD(row) != null };
}

// Stage entry of an open row (a known stage short of done) · null otherwise.
function getOpenStageEntryCD(row) {
	const entry = stageEntryCD(rowStageCD(row));
	return entry != null && entry.value !== TERMINAL_STAGE_CD ? entry : null;
}

// format badge data — dual-encoded from the real doc.format value (color + glyph). Non-html formats are agent-only variants.
const DOC_FORMAT_BADGE_CD = {
	html: {
		glyph: "H",
		label: "Web page",
		desc: "Web page",
	},
	md: {
		glyph: "M",
		label: "MD",
	},
	yaml: {
		glyph: "Y",
		label: "YAML",
	},
	json: {
		glyph: "J",
		label: "JSON",
	},
	txt: {
		glyph: "T",
		label: "TXT",
	},
};

// audience filter — maps the server's 2 audience values {exposed, hidden} (null → treated as 'exposed').
const AUDIENCE_OPTIONS_CD = [
	{ value: "all", label: "All" },
	{ value: "visible", label: "For people" },
	{ value: "agent-only", label: "Agent-only" },
];

// entry view of the list → the filter bar's reset target and its "applied" test
const DEFAULT_FILTERS_CD = Object.freeze({ keyword: "", docStatusFilter: "open", audienceFilter: "all" });

const SEARCH_DEBOUNCE_MS_CD = 250;

const LIST_LIMIT_CD = 50;
const SEARCH_LIMIT_CD = 50;

const TOAST_DURATION_MS_CD = 3200;

// 2-step delete — first click = pending, a 2nd click inside the window = actual delete.
const DELETE_CONFIRM_WINDOW_MS_CD = 3000;

// localStorage key for group expand state — keeps the expanded state across sessions as a JSON array of folder_id.
const GROUP_EXPAND_STORAGE_KEY_CD = "clauded-docs.group-expand.v1";

// Minimum member count to create a group (matches the server contract).
const GROUP_MIN_MEMBERS_CD = 2;

// Main screen
function ScreenClaudedDocs(/* { onNav } */) {
	const {
		PageHeader,
		Icon,
		Badge,
		TypeScaleStyle,
		DetailSurface,
		INITIAL_REGION_STATE,
		putRegionRequest,
		putRegionData,
		putRegionFailure,
	} = window.UI;

	// Search query / filters.
	const [keyword, setKeyword] = useStateCD(DEFAULT_FILTERS_CD.keyword);
	const [debouncedQ, setDebouncedQ] = useStateCD("");
	// Show filter · default 'open' — the operator's open list is the screen's entry state.
	//   · Sent as ?doc_status= to the /groups endpoint — the rows endpoint doesn't support it (search mode excluded).
	const [docStatusFilter, setDocStatusFilter] = useStateCD(DEFAULT_FILTERS_CD.docStatusFilter);
	const [audienceFilter, setAudienceFilter] = useStateCD(DEFAULT_FILTERS_CD.audienceFilter);

	// List / viewer / form state.
	// region state (stale-while-revalidate) — data = latest page answer · shown rows = loadedRows (Load More append)
	const [listState, setListState] = useStateCD(INITIAL_REGION_STATE);
	// held rows stay until the offset=0 answer replaces them → search/refresh never blanks the ledger
	const [loadedRows, setLoadedRows] = useStateCD([]);
	const [currentOffset, setCurrentOffset] = useStateCD(0);
	// server rows consumed so far → next Load More offset (deduped loadedRows runs short of the server position)
	const [consumedCount, setConsumedCount] = useStateCD(0);
	const [selectedId, setSelectedId] = useStateCD(getHashDocIdCD);
	// the row the ladder marks as opened → outlives the viewer until another row opens or the list re-queries
	const [openedId, setOpenedId] = useStateCD(getHashDocIdCD);
	if (selectedId != null && openedId !== selectedId) setOpenedId(selectedId);
	const [viewerState, setViewerState] = useStateCD({
		status: "idle",
		data: null,
		error: null,
	});
	const [pendingDelete, setPendingDelete] = useStateCD(null); // { id, expiresAt }
	const [refreshTick, setRefreshTick] = useStateCD(0);
	// Time of the last successful fetch — failed responses don't update it (an as-of that runs ahead would claim false freshness).
	const [asOf, setAsOf] = useStateCD(null);
	const [toast, setToast] = useStateCD(null); // { tone, message }

	// doc_status toggle optimistic state map.
	//   · togglingIds: Set<number> — ids with a PUT in flight (aria-busy + click blocked).
	//   · optimisticStatusOverrides: Map<number, 'progress'|'done'> — value forced on screen until the response arrives.
	//   · On success → triggerRefresh overwrites with the new row.doc_status, then the entry is deleted · on failure → deleting the entry = automatic rollback.
	//   · Setters always return a new Set / new Map (React identity).
	const [togglingIds, setTogglingIds] = useStateCD(() => new Set());
	const [optimisticStatusOverrides, setOptimisticStatusOverrides] = useStateCD(
		() => new Map(),
	);

	// multi-select state. Set<number> · toggled by the row's leading checkbox. The setter always returns a new Set (React identity).
	//   · Auto-cleared when filter / search / refresh change (avoids unintended side effects — see the deps effect below).
	const [selectedIds, setSelectedIds] = useStateCD(() => new Set());

	// group expand state (keyed by folder_id). Hydrated from localStorage — JSON array → Set; on failure an empty Set (console warn).
	const [expandedFolderIds, setExpandedFolderIds] = useStateCD(() => {
		try {
			const raw = window.localStorage.getItem(GROUP_EXPAND_STORAGE_KEY_CD);
			if (!raw) return new Set();
			const parsed = JSON.parse(raw);
			if (!Array.isArray(parsed)) return new Set();
			return new Set(parsed.filter((id) => typeof id === "number" && id > 0));
		} catch (err) {
			console.warn(
				"[clauded-docs] group-expand localStorage hydrate failed",
				err,
			);
			return new Set();
		}
	});

	// Fullscreen toggle — CSS-only position:fixed · no native Fullscreen API (avoids iframe sandbox workarounds).
	const [isFullscreen, setIsFullscreen] = useStateCD(() => getHashDocIdCD() !== null);

	// AbortController — independent cancellation of list / viewer fetches.
	const listAbortRef = useRefCD(null);
	const viewerAbortRef = useRefCD(null);
	const toastTimerRef = useRefCD(null);
	const deleteTimerRef = useRefCD(null);

	const triggerRefresh = useCallbackCD(() => setRefreshTick((t) => t + 1), []);

	const showToast = useCallbackCD((tone, message) => {
		setToast({ tone, message });
		if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
		toastTimerRef.current = setTimeout(
			() => setToast(null),
			TOAST_DURATION_MS_CD,
		);
	}, []);

	// Fullscreen f/F toggle shortcut — Esc closes · Tab focus-trap · entry focus is delegated to the DetailSurface contract.
	//   - selectedId null → fullscreen auto-exits (avoids an empty fullscreen).
	//   - F toggle: disabled while an edit input has focus (avoids INPUT/TEXTAREA/contentEditable conflicts).
	//   - Closing with F also clears selectedId → back to list-only.
	useEffectCD(() => {
		if (selectedId == null && isFullscreen) {
			setIsFullscreen(false);
			return;
		}
		const onKey = (e) => {
			const t = e.target;
			const isEditing =
				t &&
				(t.tagName === "INPUT" ||
					t.tagName === "TEXTAREA" ||
					t.isContentEditable);
			if (
				!isEditing &&
				(e.key === "f" || e.key === "F") &&
				selectedId != null
			) {
				e.preventDefault();
				if (isFullscreen) {
					setIsFullscreen(false);
					setSelectedId(null);
				} else {
					setIsFullscreen(true);
				}
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [isFullscreen, selectedId]);

	// Search query debounce — applied after 250ms. In-flight requests cancelled via AbortController.
	useEffectCD(() => {
		const id = setTimeout(
			() => setDebouncedQ(keyword.trim()),
			SEARCH_DEBOUNCE_MS_CD,
		);
		return () => clearTimeout(id);
	}, [keyword]);

	// filter/search/refresh change → offset=0 in the same render · an effect-time reset lets the fetch run once with the old offset
	const listKey = `${debouncedQ}\n${docStatusFilter}\n${refreshTick}`;
	const [offsetListKey, setOffsetListKey] = useStateCD(listKey);
	if (offsetListKey !== listKey) {
		setOffsetListKey(listKey);
		setCurrentOffset(0);
		if (selectedId == null) setOpenedId(null);
	}

	// Clear multi-select when filter / refresh change — changing the Show filter = "view a different list" → the previous selection loses its meaning.
	useEffectCD(() => {
		setSelectedIds(new Set());
	}, [debouncedQ, docStatusFilter, refreshTick]);

	// Persist expandedFolderIds to localStorage (JSON array) on change — silent on failure (quota / private mode).
	useEffectCD(() => {
		try {
			window.localStorage.setItem(
				GROUP_EXPAND_STORAGE_KEY_CD,
				JSON.stringify(Array.from(expandedFolderIds)),
			);
		} catch (err) {
			// QuotaExceededError / SecurityError (private mode) — keep session-only behaviour.
			console.warn("[clauded-docs] group-expand localStorage persist failed", err);
		}
	}, [expandedFolderIds]);

	// List / search fetch — empty debouncedQ → list (groups endpoint), otherwise search (rows endpoint).
	//   · offset=0 response → replace loadedRows, offset>0 response → append to loadedRows (Load More).
	//   · search mode (q present) — offset ignored (the search endpoint has no pagination, single-page response).
	//   · groups endpoint = group → rows-like normalization (representative_* → row.*) → single and multi-member render with the same shape, minimizing UI branching.
	useEffectCD(() => {
		const ctrl = new AbortController();
		listAbortRef.current?.abort();
		listAbortRef.current = ctrl;

		// search mode ignores offset — buildListUrlCD goes to the search endpoint when q is set and doesn't use offset.
		const isLoadMore = currentOffset > 0 && !debouncedQ;
		const managedUrl = buildListUrlCD({
			q: debouncedQ,
			docStatus: docStatusFilter,
			offset: currentOffset,
		});
		setListState((s) => putRegionRequest(s, managedUrl, ctrl));

		fetchJsonCD(managedUrl, ctrl.signal)
			.then((managedData) => {
				if (ctrl.signal.aborted) return;
				// /groups endpoint → normalize groups[] · /search or rows endpoint → use rows[] directly.
				// normalizeGroupToRowCD returns null for an invalid group → dropped via flatMap (defensive).
				const rows = Array.isArray(managedData?.groups)
					? managedData.groups.flatMap((g) => {
							const r = normalizeGroupToRowCD(g);
							return r == null ? [] : [r];
						})
					: Array.isArray(managedData?.rows)
						? getCollapsedSearchRowsCD(managedData.rows)
						: [];
				const total = Number(managedData?.total ?? rows.length);
				// Server aggregates only in groups responses (doc-level count + total audience-hidden count) — absent in search rows responses → null.
				const docTotal =
					typeof managedData?.doc_total === "number"
						? managedData.doc_total
						: null;
				const hiddenDocTotal =
					typeof managedData?.hidden_doc_total === "number"
						? managedData.hidden_doc_total
						: null;
				// Only in search responses — false = pg_bigm absent (degraded Korean partial matching) · absent in groups responses → null.
				const bigmEnabled =
					typeof managedData?.bigm_enabled === "boolean"
						? managedData.bigm_enabled
						: null;
					// Only in groups responses: corpus-scoped per-group counts — the source of the Show menu numbers.
					const groupCounts =
						managedData && typeof managedData.group_counts === "object"
							? managedData.group_counts
							: null;
					if (typeof managedData?.fetched_at === "string") {
						setAsOf(managedData.fetched_at);
					}
					setListState((s) =>
						putRegionData(s, ctrl, {
							rows, total, docTotal, hiddenDocTotal, bigmEnabled,
							// a search response carries none → the last corpus counts stay, so the Show menu keeps its counts across the mode
							groupCounts: groupCounts ?? s.data?.groupCounts ?? null,
						}),
					);
				// Load More — existing accumulation + new page · first page / search — replace.
				setLoadedRows((prev) => (isLoadMore ? getMergedGroupRowsCD(prev, rows) : rows));
				const pageLength = Array.isArray(managedData?.groups) ? managedData.groups.length : rows.length;
				setConsumedCount(currentOffset + pageLength);
			})
			.catch((err) => setListState((s) => putRegionFailure(s, ctrl, err)));

		return () => ctrl.abort();
	}, [debouncedQ, docStatusFilter, refreshTick, currentOffset]);

	// Load More callback — plain setter. Ignored if a fetch is already running (prevents infinite loops).
	const loadMore = useCallbackCD(() => {
		if (listState.busy) return;
		if (debouncedQ) return; // not supported in search mode
		const total =
			listState.status === "ready" ? Number(listState.data?.total ?? 0) : 0;
		if (consumedCount >= total) return; // no more pages to fetch
		setCurrentOffset(consumedCount);
	}, [listState, debouncedQ, consumedCount]);

	// Viewer body fetch — format query omitted → uses the server's default resolution (rowFormat auto-detect).
	//   · HTML primary / non-HTML primary (md) / agent-only MD·YAML·JSON·TXT are all returned in their own format.
	//   · Shared by a new selectedId and the forced refetch after a PUT.
	const loadViewerCD = useCallbackCD((id) => {
		const ctrl = new AbortController();
		viewerAbortRef.current?.abort();
		viewerAbortRef.current = ctrl;
		setViewerState({ status: "loading", data: null, error: null });
		fetchJsonCD(`/api/clauded-docs/${encodeURIComponent(id)}`, ctrl.signal)
			.then((data) => setViewerState({ status: "ready", data, error: null }))
			.catch((err) => handleErrorCD(err, setViewerState));
		return ctrl;
	}, []);

	// Fetch the viewer when selectedId changes (default resolution per row type).
	useEffectCD(() => {
		if (selectedId == null) {
			setViewerState({ status: "idle", data: null, error: null });
			return;
		}
		const ctrl = loadViewerCD(selectedId);
		return () => ctrl.abort();
	}, [selectedId, loadViewerCD]);

	// Cleanup — clear toast / deleteConfirm timers on unmount.
	useEffectCD(
		() => () => {
			if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
			if (deleteTimerRef.current) clearTimeout(deleteTimerRef.current);
		},
		[],
	);

	const performDeleteImpl = useCallbackCD(
		async (id) => {
			showToast("info", "Deleting…");
			try {
				const res = await fetch(`/api/clauded-docs/${encodeURIComponent(id)}`, {
					method: "DELETE",
					headers: { Accept: "application/json" },
				});
				const payload = await res.json().catch(() => null);
				if (!res.ok) {
					const reason = describeApiErrorCD(payload, res.status);
					showToast("crit", `Couldn't delete — ${reason}`);
					return;
				}
				showToast("ok", `Deleted #${id}`);
				if (selectedId === id) setSelectedId(null);
				triggerRefresh();
			} catch (err) {
				showToast("crit", `Couldn't delete — ${err?.message || err}`);
			}
		},
		[selectedId, showToast, triggerRefresh],
	);

	// 2-step delete — a 1st click enters the pending state (3-second window), a 2nd click on the same id performs the actual DELETE.
	const requestDelete = useCallbackCD(
		(id) => {
			if (
				pendingDelete &&
				pendingDelete.id === id &&
				Date.now() < pendingDelete.expiresAt
			) {
				void performDeleteImpl(id);
				setPendingDelete(null);
				if (deleteTimerRef.current) clearTimeout(deleteTimerRef.current);
				return;
			}
			setPendingDelete({
				id,
				expiresAt: Date.now() + DELETE_CONFIRM_WINDOW_MS_CD,
			});
			if (deleteTimerRef.current) clearTimeout(deleteTimerRef.current);
			deleteTimerRef.current = setTimeout(
				() => setPendingDelete(null),
				DELETE_CONFIRM_WINDOW_MS_CD,
			);
		},
		[pendingDelete, performDeleteImpl],
	);

	// POST /api/clauded-docs/group · member_ids ≥ 2.
	//   · Success → toast + selection clear + list refresh · failure → describeApiErrorCD mapping + selection kept (retry possible).
	const performGroupCreate = useCallbackCD(
		async (memberIds) => {
			if (memberIds.length < GROUP_MIN_MEMBERS_CD) {
				showToast(
					"warn",
					`Select at least ${GROUP_MIN_MEMBERS_CD} documents to group`,
				);
				return false;
			}
			showToast("info", "Grouping…");
			try {
				const res = await fetch("/api/clauded-docs/group", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Accept: "application/json",
					},
					body: JSON.stringify({ member_ids: memberIds }),
				});
				const payload = await res.json().catch(() => null);
				if (!res.ok) {
					const reason = describeApiErrorCD(payload, res.status);
					showToast("crit", `Couldn't group — ${reason}`);
					return false;
				}
				const count = Number(payload?.member_count ?? memberIds.length);
				showToast("ok", `Grouped ${count}`);
				setSelectedIds(new Set());
				triggerRefresh();
				return true;
			} catch (err) {
				showToast("crit", `Couldn't group — ${err?.message || err}`);
				return false;
			}
		},
		[showToast, triggerRefresh],
	);

	// POST /api/clauded-docs/ungroup · member_ids ≥ 1.
	//   · Surfaces auto_ungrouped_ids — the server automatically dissolves source groups left with 1 member.
	const performUngroup = useCallbackCD(
		async (memberIds) => {
			if (memberIds.length < 1) {
				showToast("warn", "Select documents to ungroup");
				return false;
			}
			showToast("info", "Ungrouping…");
			try {
				const res = await fetch("/api/clauded-docs/ungroup", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Accept: "application/json",
					},
					body: JSON.stringify({ member_ids: memberIds }),
				});
				const payload = await res.json().catch(() => null);
				if (!res.ok) {
					const reason = describeApiErrorCD(payload, res.status);
					showToast("crit", `Couldn't ungroup — ${reason}`);
					return false;
				}
				const count = Number(payload?.ungrouped_count ?? memberIds.length);
				const autoIds = Array.isArray(payload?.auto_ungrouped_ids)
					? payload.auto_ungrouped_ids
					: [];
				const autoNote =
					autoIds.length > 0 ? ` (incl. ${autoIds.length} auto-ungrouped)` : "";
				showToast("ok", `Ungrouped ${count}${autoNote}`);
				setSelectedIds(new Set());
				triggerRefresh();
				return true;
			} catch (err) {
				showToast("crit", `Couldn't ungroup — ${err?.message || err}`);
				return false;
			}
		},
		[showToast, triggerRefresh],
	);

	// Bulk HTML download — POST /api/clauded-docs/html-export → zip blob download.
	//   · More than 50 → client guard before the server returns 400 (first blocked by the disabled button)
	//   · Success → create blob URL → click a temporary <a> → revokeObjectURL (memory cleanup)
	//   · Partial inclusion (X-Included-Count < requested count) → warn toast — never pretend full success from a 200 alone
	//   · Total failure → the server returns export_failed JSON (404/503) instead of a zip → crit toast
	//   · Failure → describeApiErrorCD + crit toast (no silent fallback)
	const exportSelectionAsZip = useCallbackCD(async () => {
		const ids = Array.from(selectedIds);
		if (ids.length === 0 || ids.length > 50) return;
		showToast("info", `Downloading ${ids.length} as HTML…`);
		try {
			const res = await fetch("/api/clauded-docs/html-export", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ ids }),
			});
			if (!res.ok) {
				const payload = await res.json().catch(() => null);
				const reason = describeApiErrorCD(payload, res.status);
				showToast("crit", `Download failed — ${reason}`);
				return;
			}
			// Number of documents the server actually put in the zip — when the header is absent (older server), assume all were included.
			const includedRaw = res.headers.get("x-included-count");
			const included = includedRaw === null ? ids.length : Number(includedRaw);
			const blob = await res.blob();
			const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
			const url = URL.createObjectURL(blob);
			const anchor = document.createElement("a");
			anchor.href = url;
			anchor.download = `clauded-docs-${today}.zip`;
			anchor.style.display = "none";
			document.body.appendChild(anchor);
			anchor.click();
			document.body.removeChild(anchor);
			URL.revokeObjectURL(url);
			if (Number.isFinite(included) && included < ids.length) {
				showToast(
					"warn",
					`Only ${included} of ${ids.length} included — see _manifest.json inside the zip for why`,
				);
			} else {
				showToast("ok", `Downloaded ${ids.length} as zip`);
			}
		} catch (err) {
			showToast("crit", `Download failed — ${err?.message || err}`);
		}
	}, [selectedIds, showToast]);

	// Persist drag-and-drop member reordering. PATCH /api/clauded-docs/group/:rootId/reorder.
	//   · orderedIds = every member id of the rootId group (representative included) in visual order.
	//     The server's set-equality check requires the full folder_id == rootId set → omitting the representative gives 400 missing_ids.
	//     The rep can be anywhere too (the server picks the order-0 member as the new representative).
	//   · Optimistic updates are handled locally in GroupMembersRowsCD · this handler only sends the PATCH, shows a toast and returns a boolean.
	//   · Success → triggerRefresh — when the order-0 member changes the representative changes too, so /groups must be refetched to update the collapsed group header title.
	const performReorder = useCallbackCD(
		async (rootId, orderedIds) => {
			try {
				const res = await fetch(
					`/api/clauded-docs/group/${encodeURIComponent(rootId)}/reorder`,
					{
						method: "PATCH",
						headers: {
							"Content-Type": "application/json",
							Accept: "application/json",
						},
						body: JSON.stringify({ ordered_ids: orderedIds }),
					},
				);
				const payload = await res.json().catch(() => null);
				if (!res.ok) {
					const reason = describeApiErrorCD(payload, res.status);
					showToast("crit", `Order not saved — ${reason}`);
					return false;
				}
				showToast("ok", "Order saved");
				triggerRefresh();
				return true;
			} catch (err) {
				showToast("crit", `Order not saved — ${err?.message || err}`);
				return false;
			}
		},
		[showToast, triggerRefresh],
	);

	// Stage change handler — PUT with the stage picked from the menu. Optimistic update kept.
	//   Why: blast radius is a single row (only terminal transitions cascade to the group) → a latency wait-state is the wrong trade-off.
	//   Order: optimistic apply → get body/hash (GET skipped on a viewer cache hit) → PUT → refresh.
	//   On failure, deleting the optimistic entry = automatic return to the original stage.
	const performStageChange = useCallbackCD(
		async (id, nextStage, cachedRow) => {
			const entry = DOC_STAGES_CD.find((stage) => stage.value === nextStage);
			if (!entry) {
				showToast("warn", `Unknown stage — can't change (#${id})`);
				return false;
			}
			if (togglingIds.has(id)) return false;

			const targetStatus = entry.value;

			setTogglingIds((prev) => {
				const next = new Set(prev);
				next.add(id);
				return next;
			});
			setOptimisticStatusOverrides((prev) => {
				const next = new Map(prev);
				next.set(id, targetStatus);
				return next;
			});

			const rollback = () => {
				setTogglingIds((prev) => {
					const next = new Set(prev);
					next.delete(id);
					return next;
				});
				setOptimisticStatusOverrides((prev) => {
					const next = new Map(prev);
					next.delete(id);
					return next;
				});
			};

			try {
				let body, expectedHash, format;
				if (
					cachedRow &&
					cachedRow.id === id &&
					typeof cachedRow.body === "string" &&
					typeof cachedRow.content_hash === "string" &&
					typeof cachedRow.format === "string"
				) {
					body = cachedRow.body;
					expectedHash = cachedRow.content_hash;
					format = cachedRow.format;
				} else {
					const fetched = await fetchJsonCD(
						`/api/clauded-docs/${encodeURIComponent(id)}`,
					);
					body = fetched.body;
					expectedHash = fetched.content_hash;
					format = fetched.format;
				}

				// format → body field name (matches the server's parseUpdateBody 5-way discriminator).
				const bodyFieldName =
					format === "html"
						? "html_body"
						: format === "md"
							? "md_body"
							: format === "yaml"
								? "yaml_body"
								: format === "json"
									? "json_body"
									: "txt_body";

				const res = await fetch(`/api/clauded-docs/${encodeURIComponent(id)}`, {
					method: "PUT",
					headers: {
						"Content-Type": "application/json",
						Accept: "application/json",
					},
					body: JSON.stringify({
						expected_hash: expectedHash,
						doc_status: targetStatus,
						last_status_model: OPERATOR_ACTOR_CD,
						[bodyFieldName]: body,
					}),
				});
				const payload = await res.json().catch(() => null);
				if (!res.ok) {
					const reason = describeApiErrorCD(payload, res.status);
					showToast("crit", `Couldn't change stage — ${reason}`);
					rollback();
					return false;
				}

				setTogglingIds((prev) => {
					const next = new Set(prev);
					next.delete(id);
					return next;
				});
				setOptimisticStatusOverrides((prev) => {
					const next = new Map(prev);
					next.delete(id);
					return next;
				});
				showToast("ok", `#${id} → ${entry.label}`);
				triggerRefresh();
				if (selectedId === id) loadViewerCD(id);
				return true;
			} catch (err) {
				showToast("crit", `Couldn't change stage — ${err?.message || err}`);
				rollback();
				return false;
			}
		},
		[togglingIds, selectedId, showToast, triggerRefresh, loadViewerCD],
	);

	// multi-select toggle. Checkbox toggle · the setter always returns a new Set.
	const toggleSelection = useCallbackCD((id) => {
		setSelectedIds((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	}, []);

	// group expand toggle (keyed by folder_id). Automatically persisted to localStorage (effect).
	const toggleExpand = useCallbackCD((folderId) => {
		setExpandedFolderIds((prev) => {
			const next = new Set(prev);
			if (next.has(folderId)) next.delete(folderId);
			else next.add(folderId);
			return next;
		});
	}, []);

	// Derived data
	const isSearchMode = debouncedQ.length > 0;
	// loadedRows = Load More accumulated array · in search mode it is replaced by a single page.
	const rows = loadedRows;
	const visibleRows = buildVisibleRowsCD(rows, audienceFilter);
	const total =
		listState.status === "ready" ? Number(listState.data?.total ?? 0) : 0;
	// Server aggregates from the groups response — total is per group · docTotal is per document (null in search mode).
	const docTotal =
		listState.status === "ready" ? (listState.data?.docTotal ?? null) : null;
	const hiddenDocTotal =
		listState.status === "ready"
			? (listState.data?.hiddenDocTotal ?? null)
			: null;
	// Only the visible mode shows the hidden count — 'all' / 'agent-only' are meant to show everything, so 0 is displayed.
	// Prefer the server-wide aggregate (hidden_doc_total) — subtracting from loaded pages misses unloaded rows (F40) · only the search fallback is page-based.
	const hiddenCount =
		audienceFilter === "visible"
			? hiddenDocTotal != null
				? hiddenDocTotal
				: Math.max(0, rows.length - visibleRows.length)
			: 0;
	// Load More button visibility. Shown only outside search mode and when accumulated < total.
	const canLoadMore =
		!isSearchMode && listState.status === "ready" && consumedCount < total;
	const loadMoreRemaining = canLoadMore ? Math.max(0, total - consumedCount) : 0;
	const isLoadingMore = listState.busy && currentOffset > 0 && !isSearchMode;

	return (
		<div className="flex flex-col min-h-0 flex-1">
			{/* Type scale tokens (ui.jsx SoT) — idempotent mount. Supplies the .fs-* utilities + --fs-* CSS vars. */}
			<TypeScaleStyle />
			<style>{`
        @keyframes docSpinCD { to { transform: rotate(360deg); } }
        /* In-flight download spinner — the primary progress signal of the unlabeled icon bar. */
        .doc-action-spinner { animation: docSpinCD 900ms linear infinite; transform-origin: 50% 50%; }
        /* motion: effects 120ms — a row state change, no overshoot */
        .doc-row { transition: background 120ms; }
        @media (prefers-reduced-motion: reduce) { .doc-action-spinner { animation: none; } .doc-row { transition: none; } }
        /* title-cell layout — fixed-width leading slot (20px) + title main (flex).
           Why — the chevron toggle exists only on group-root rows, so plain/member rows had a misaligned title start x.
           Reserving a same-width slot on every row → aligned title column + no row-height differences. */
        .doc-title-row { display: flex; align-items: center; }
        /* spacer slot on the snippet line and the Title header → the title x without the title line's height floor */
        .doc-title-lead.is-spacer { min-height: 0; }
        .doc-title-lead { flex: 0 0 ${DOC_LEAD_SLOT_PX_CD}px; width: ${DOC_LEAD_SLOT_PX_CD}px; display: flex; align-items: center; justify-content: center; min-height: var(--lh-row); }
        /* 1-line clamp — shared by the title and author cells. Overflow gets an ellipsis; the full value is carried by the title= tooltip.
           Why a clamp instead of white-space:nowrap — in an auto-layout table, nowrap grows the cell's min-content to
           the full string width, and that column steals the title's width. */
        .doc-title-text, .doc-cell-clamp { display: -webkit-box; -webkit-line-clamp: 1; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; word-break: break-word; }
        /* Tag cell width cap — chips are nowrap, so without a cap the cell widens to the sum of its chips.
           Same trap as why .doc-title-text above uses a clamp instead of nowrap — lifting the cap shrinks the title body box from 343→340px and the rest spills into horizontal scroll.
           Cap = Tags floor − interior padding. Chips past the cap are clipped away (rev visible width 0px); the predecessor that rev points to is carried by the viewer's Version history panel. */
        .doc-tags-cell > span { max-width: calc(${LEDGER_CD.FLOOR.tags}px - 2 * var(--space-3)); overflow: hidden; }
        /* plain hover → base.css --sunken (design.md §7.5) · row-state fills scoped .tbl tbody tr.doc-row → they outrank it and hold under hover */
        /* ink row-state ladder (design.md §7.5) — viewer --tint-row-1 < checked -2 < both -3; floors on every step §4.1 · non-colour cues in the markup: the viewer's semibold title, the checked checkbox */
        .tbl tbody tr.doc-row.is-selected { background: var(--tint-row-1); }
        /* awaiting delete confirmation → struck-through title + aria-busy; the crit glyph before the title carries the tone.
           no row opacity — a fade drops the empty pip on a checked row below 3:1 */
        .doc-row.is-pending-delete .doc-title-text { text-decoration: line-through; }
        /* margin-left = lead slot + title row gap → the snippet starts under the title */
        .doc-snippet { flex: 1 1 auto; min-width: 0; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
        /* trailing title-line pills never shrink → the title text ellipsizes first */
        button.doc-lineage { flex: none; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; }
        .doc-revision-count { flex: none; }
        /* highlight = a selection fill · weight is the non-colour cue (markup font-medium) */
        .doc-snippet mark { background: var(--tint-select); color: rgb(var(--ink)); border-radius: var(--radius-inline); }
        /* R6 body container — replaces the iframe.
           Scroll hand-off — overflow:visible + height:auto → blocks the regression where a document rescoping its own <body>{...} rule onto .doc-body-isolation won on equal selector/specificity by source order, reset overflow to visible and neutralized the wrap's overflow-y (scroll container moved to .doc-fs-body-wrap).
           --doc-canvas — the same cool canvas as the document's own bg-zinc-950, not the warm --surface → don't swap.
           Line-height/letter-spacing base default — the winning values live in the higher-specificity .doc-fs-body-inner > .doc-body-isolation (below) · this base is the fallback when the document sets no leading.
           contain: layout — the document's fixed/absolute elements are positioned against this box → overflow is clipped by the .doc-fs-body-wrap scroll area and cannot cover the viewer chrome (paint is not used because it would also clip the wide/full-width breakout). */
        .doc-body-isolation { width: 100%; height: auto; min-height: 0; flex: 1 1 auto; overflow: visible; contain: layout; background: rgb(var(--doc-canvas)); border-radius: 0; box-shadow: none; box-sizing: border-box; line-height: 1.7; letter-spacing: 0.01em; }
        /* Body diagram width — the shared config (public/mermaid-config.js) turned off useMaxWidth for every adopted type, so the SVG keeps its intrinsic width → the container takes overflow as scroll to prevent clipping.
           index.html only passes that global to initialize and holds no value — the single source of the value behind this rule is the config file.
           svg max-width:none defends against documents that constrain svg width in their own stylesheet — the same kind of rule the map canvas (architecture.jsx) keeps for the same reason. */
        .doc-body-isolation pre.mermaid, .doc-body-isolation .mermaid { overflow-x: auto; }
        .doc-body-isolation pre.mermaid > svg, .doc-body-isolation .mermaid > svg { max-width: none; }
        /* Size presets — body width (default) · wide · full width. The reference box for wide/full width is the inline size of the scroll container (.doc-fs-body-wrap), not the viewport (cqi).
           With the viewport as reference, in fullscreen the body column is offset left by the meta rail, so the breakout leaves the scroll origin, and that region is unreachable because scrollLeft cannot go negative.
           Negative margin-inline is the breakout out of the column — only the width detaches from the column; the center stays aligned with it.
           The export shell (html-export.ts) has no rail, so body takes the role of the reference box in the same place — the two paths reproduce the same width only if the reference box matches, not the unit. */
        .doc-body-isolation .mermaid.doc-diagram-body { width: 100%; }
        .doc-body-isolation .mermaid.doc-diagram-wide { width: min(100cqi - 4rem, 1600px); margin-inline: calc(50% - min(50cqi - 2rem, 800px)); }
        .doc-body-isolation .mermaid.doc-diagram-full { width: 100cqi; margin-inline: calc(50% - 50cqi); }
        /* Node corners — --radius-tile (8, same as the .arch-mermaid-canvas rule of the map canvas in architecture.jsx).
           mermaid doesn't emit rx at all for most adopted types (computed auto), so only document nodes were square.
           As a CSS geometry property it wins even for types that emit presentation attributes — the same mechanism the map uses for the same reason. */
        .doc-body-isolation pre.mermaid svg :is(.node, .cluster) rect,
        .doc-body-isolation .mermaid svg :is(.node, .cluster) rect { rx: var(--radius-tile); ry: var(--radius-tile); }
        .doc-meta-row { grid-template-columns: 88px 1fr; }
        /* .doc-toast → shared SoT in base.css */
        /* (retired) format('H')/audience/format-row/chain display badges — all moved to the canonical window.UI.Badge; unused screen-local CSS removed. */
        /* code viewer (yaml/json/txt) — --doc-code surface + --doc-line border + --doc-ink text.
           github-dark.min.css colors the .hljs span.hljs-* tokens — this container only defines chrome (background/border/padding/font). */
        .doc-code-pre { margin: var(--space-4) 0; padding: var(--space-4); background: rgb(var(--doc-code)); border: 1px solid rgb(var(--doc-line)); border-radius: var(--radius-control); overflow-x: auto; font-family: 'JetBrains Mono', ui-monospace, SFMono-Regular, monospace; font-size: var(--fs-meta); line-height: 1.6; color: rgb(var(--doc-ink)); }
        .doc-code-pre code { background: transparent; padding: 0; font-family: inherit; font-size: inherit; line-height: inherit; display: block; white-space: pre; }
        /* Fullscreen reading surface — mounted as a DetailSurface variant='fullscreen' bare panel (overlay/backdrop/focus-trap/scroll-lock/Esc close/z contract is the shared .detail-overlay).
           Specificity raised to (0,2,0) with the .detail-fullscreen scope → overrides .detail-fullscreen .detail-panel(0,2,0)'s max-width 980 / border / fade animation by later source order, keeping the opaque zinc full-bleed surface.
           100vw × 100dvh (matches the mobile dynamic viewport) · border-radius 0 (fullscreen is the viewer itself) · container fill --doc-canvas. */
        .detail-fullscreen .doc-fs-container { width: 100vw; max-width: 100vw; height: 100vh; height: 100dvh; background: rgb(var(--doc-canvas)); border: none; border-radius: 0; box-shadow: none; display: flex; flex-direction: column; overflow: hidden; }
        /* bare body — gives .detail-body--bare (padding:0) a full-height flex column → the .doc-fs-split grid fills the panel height · scrolling is owned by the .doc-fs-body-wrap cell (overflow:hidden here, min-height:0 chain kept). */
        .detail-fullscreen .doc-fs-body { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; overflow: hidden; }
        /* split grid: main(fluid) | meta(clamp 260-300). Wider readable body — meta col slightly narrowed (320→300) to give the body room + mobile collapse branch. */
        .doc-fs-split { flex: 1 1 auto; min-height: 0; display: grid; grid-template-columns: 1fr clamp(260px, 20vw, 300px); overflow: hidden; }
        /* body wrap = scroll container — overflow-y:auto → the scrollbar sits at the body cell's right edge (where it meets the meta border) · the grid cell height bound (parent split flex:1+min-height:0) creates the scrollport → the min-height:0 chain must be kept.
           bg --doc-canvas · gutter = markup p-page (same column as the page margin).
           container-type — the box the body diagram breakout uses as its reference (the cqi of the size presets above). */
        .doc-fs-body-wrap { min-height: 0; container-type: inline-size; background: rgb(var(--doc-canvas)); overflow-y: auto; display: flex; flex-direction: column; scrollbar-width: thin; scrollbar-color: rgb(var(--doc-line)) transparent; }
        /* Thin dark scrollbar — overrides the global tokens.css *::-webkit-scrollbar (10px·--line warm) only within the .doc-fs-* scope (specificity 0,1,1 > 0,0,1). 8px · thumb rest --doc-line, hover --faint (same as the global scrollbar hover). */
        .doc-fs-body-wrap::-webkit-scrollbar { width: 8px; }
        .doc-fs-body-wrap::-webkit-scrollbar-track { background: transparent; }
        .doc-fs-body-wrap::-webkit-scrollbar-thumb { background: rgb(var(--doc-line)); border-radius: 4px; border: none; }
        .doc-fs-body-wrap::-webkit-scrollbar-thumb:hover { background: rgb(var(--faint)); }
        /* inner measure-aware — max-width min(90%,1280px) (90% of the screen + ultra-wide ~95-105ch cap) + markup mx-auto (centered) → wrap scrollbar on the outside, body centered. */
        .doc-fs-body-inner { width: 100%; max-width: min(90%, 1280px); flex: 1 0 auto; display: flex; flex-direction: column; }
        /* R6 — after removing the iframe, the .doc-body-isolation container holds the body directly. */
        .doc-fs-body-inner > .doc-body-isolation { flex: 1 0 auto; border-radius: 0; box-shadow: none; }
        /* Justified single !important — overrides the max-w-4xl utility (fixed 56rem) the document authored so the body fills the widened inner (min 90%/1280px). Overriding a third-party class = documented exception. */
        .doc-fs-body-inner > .doc-body-isolation { max-width: 100% !important; }
        /* Winning line-height/letter-spacing values — > + double-class specificity (0,2,1) beats the document's rescoped body rule (0,1,0) → no !important needed.
           line-height 1.75 · letter-spacing 0.012em (light-on-dark halation correction) · inherited base → per-element local overrides (code blocks/headings etc.) still apply. */
        .doc-fs-body-inner > .doc-body-isolation { line-height: 1.75; letter-spacing: 0.012em; }
        /* meta sidebar — full-height sticky grid cell · opaque --doc-side (no body show-through) · border-left --doc-line. */
        .doc-fs-meta-side { overflow-y: auto; border-left: 1px solid rgb(var(--doc-line)); background: rgb(var(--doc-side)); }
        /* Mobile <768px — meta stacks below + border-top.
           max-width min(90%,1280px) resolves to 90% on phones (1280 cap not triggered) → no px floor → no overflow. Scrolling works the same in the wrap. */
        @media (max-width: 768px) {
          .doc-fs-split { grid-template-columns: 1fr; grid-template-rows: 1fr auto; }
          .doc-fs-meta-side { border-left: none; border-top: 1px solid rgb(var(--doc-line)); max-height: 40vh; }
        }
        /* WCAG 2.2 §2.5.8 Target Size (AA) — 24×24 px floor (scoped to this screen only · padding preserved). */
        .card button.btn.sm,
        .doc-fs-container button.btn.sm { min-height: 24px; min-width: 24px; }
        /* multi-select + group UI tokens. */
        /* Selection checkbox column — always shown (hover-only means users don't know it exists → glass-atrium-design-designer reject). */
        /* the cell takes the select floor (checkbox + edge padding) → the checkbox starts on the card-pad column */
        .doc-checkbox-cell, .doc-ledger thead th:first-child { width: ${LEDGER_CD.FLOOR.select}px; text-align: center; vertical-align: middle; }
        /* C24 hit area (§7.15) — padding out to 24, the equal negative margin keeps the 16 layout box → the select floor holds */
        /* header floors by position (getLedgerColumnsCD order) — width alone gives way to min-content once the table overflows; Author and Created count from the end, past an absent Tags */
        .doc-ledger:not(.tbl--stacked) thead th:nth-child(2) { width: ${LEDGER_CD.FLOOR.status}px; min-width: ${LEDGER_CD.FLOOR.status}px; }
        .doc-ledger:not(.tbl--stacked) thead th:nth-child(3) { width: ${LEDGER_CD.FLOOR.id}px; min-width: ${LEDGER_CD.FLOOR.id}px; }
        .doc-ledger:not(.tbl--stacked) thead th:nth-child(4) { min-width: ${LEDGER_CD.FLOOR.title}px; }
        .doc-ledger--tags:not(.tbl--stacked) thead th:nth-child(5) { width: ${LEDGER_CD.FLOOR.tags}px; min-width: ${LEDGER_CD.FLOOR.tags}px; }
        .doc-ledger:not(.tbl--stacked) thead th:nth-last-child(2) { width: ${LEDGER_CD.FLOOR.author}px; min-width: ${LEDGER_CD.FLOOR.author}px; }
        .doc-ledger:not(.tbl--stacked) thead th:last-child { width: ${LEDGER_CD.FLOOR.created}px; min-width: ${LEDGER_CD.FLOOR.created}px; }
        /* Table's measured wrapper hosts the floor steps → they and the stacked switch read one box · column floors + Tags → a narrower ledger drops Tags, the viewer still carries it */
        .tbl-wrap:has(> .doc-ledger) { container: doc-ledger / inline-size; }
        @container doc-ledger (width < ${LEDGER_CD.FLOOR.sum + LEDGER_CD.FLOOR.tags}px) { .doc-col-tags, .doc-ledger--tags thead th:nth-child(5) { display: none; } }
        /* a ledger under its column floors → the title floor narrows */
        @container doc-ledger (width < ${LEDGER_CD.FLOOR.sum}px) { .doc-ledger:not(.tbl--stacked) thead th:nth-child(4) { min-width: ${LEDGER_CD.FLOOR.titleNarrow}px; } }
        /* checked and both — the next two steps of the ink ladder above (design.md §7.5) */
        .tbl tbody tr.doc-row.is-multi-selected { background: var(--tint-row-2); }
        .tbl tbody tr.doc-row.is-multi-selected.is-selected { background: var(--tint-row-3); }
        /* group action bar — the card-bar block (8 + control + 8) · one line, no wrap → its height never jumps on (de)select */
        .doc-group-action-bar { background: rgb(var(--sunken)); border-top: 1px solid rgb(var(--line)); display: flex; align-items: center; }
        /* group root row — chevron + member_count badge slot (no folder icon). Indent as a visual hint. */
        .doc-group-toggle { width: 100%; justify-content: center; cursor: pointer; background: transparent; border: none; color: rgb(var(--dim)); border-radius: var(--radius-control); }
        .doc-group-toggle:hover { background: rgb(var(--elev-2)); color: rgb(var(--ink)); }
        .doc-group-toggle.is-expanded .chevron { transform: rotate(90deg); }
        /* member rows — one nesting step = the indent slot · its guide runs the cell's full height on the slot centre (abspos static x, centred by the slot's flex) */
        tr.doc-row.is-group-member td.title-cell { position: relative; }
        .doc-title-lead.is-indent::before { content: ''; position: absolute; top: 0; bottom: 0; width: 1px; background: rgb(var(--line)); }
        /* group divider — subtle border above the root row (matches the dark base). */
        tr.doc-row.is-group-root { border-top: 1px solid rgb(var(--line) / 0.4); }
        /* DnD reorder affordance.
           drag handle ⠿ — grab cursor + subtle hover inside the leading slot. Only the handle shows grab (the whole row is draggable, but the visual hint is limited to the handle). */
        .doc-drag-handle { display: inline-flex; align-items: center; justify-content: center; width: 100%; height: var(--lh-row); color: rgb(var(--faint)); cursor: grab; border-radius: var(--radius-control); user-select: none; }
        .doc-drag-handle:hover { color: rgb(var(--dim)); background: rgb(var(--elev-2)); }
        .doc-drag-handle:active { cursor: grabbing; }
        /* held rows while a read is in flight — dimmed, still readable and selectable. */
        .tbl.doc-ledger-busy { opacity: 0.55; transition: opacity 120ms; }
        @media (prefers-reduced-motion: reduce) { .tbl.doc-ledger-busy { transition: none; } }
        /* status and its menu share one line (the status track shrinks, the label ellipsizes) → the row keeps its 40 */
        .doc-stage-cell { grid-template-columns: minmax(0, auto) auto; }
        /* a max-width caps the status's min-content → the auto-layout Status column never grows past its floor, whatever font renders the label */
        .doc-ledger .doc-stage-cell, .doc-ledger .doc-stage { max-width: ${LEDGER_CD.FLOOR.status - LEDGER_CD.PADDING.interior}px; min-width: 0; }
        .doc-ledger .doc-stage-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
        /* Retry's focus handoff scrolls the card up to reveal it → one page gap stays above it (no fixed top bar) */
        .doc-list-region { scroll-margin-top: var(--gap-page); border-radius: var(--radius-card); }
        /* clip trims an outside ring → the card ring drawn inset */
        .doc-list-region:focus-visible { outline-offset: calc(-1 * var(--focus-ring-width)); }
        /* fixed basis + content-wide bar → a trigger value, the search note or the count never resizes the field being typed in · width = the basis → the bar's max-content counts the field at 200, so the reset never wraps */
        .doc-bar-search { flex: 0 1 200px; width: 200px; min-width: 180px; }
        /* slot = widest option · start-aligned → the button's centred text never opens a gap after the axis label */
        .doc-trigger-value { display: inline-grid; justify-items: start; }
        .doc-trigger-value > * { grid-area: 1 / 1; }
        .doc-trigger-value > .is-idle { visibility: hidden; }
      `}</style>

			<div className="flex-shrink-0">
				<PageHeader
					title="Documents"
					freshness={<DocHeaderFreshnessCD asOf={asOf} listState={listState} />}
					refresh={<DocHeaderRefreshCD asOf={asOf} listState={listState} onRefresh={triggerRefresh} />}
				/>
			</div>

			{/* single column — search + facets + meta live in the DocListCardCD bar · full height = flex-1, card body uncapped */}
			<div
				className="flex"
				style={{ minHeight: 0, flex: "1 1 auto", width: "100%" }}
			>
				<DocListCardCD
					state={listState}
					rows={visibleRows}
					isSearchMode={isSearchMode}
					selectedId={openedId}
					pendingDelete={pendingDelete}
					hiddenCount={hiddenCount}
					total={total}
					docTotal={docTotal}
					groupCounts={
						listState.status === "ready" ? (listState.data?.groupCounts ?? null) : null
					}
					visibleCount={visibleRows.length}
					canLoadMore={canLoadMore}
					loadMoreRemaining={loadMoreRemaining}
					isLoadingMore={isLoadingMore}
					onLoadMore={loadMore}
					selectedIds={selectedIds}
					onToggleSelection={toggleSelection}
					onSelectAll={(ids) => setSelectedIds(new Set(ids))}
					onClearSelection={() => setSelectedIds(new Set())}
					expandedFolderIds={expandedFolderIds}
					onToggleExpand={toggleExpand}
					onGroupCreate={performGroupCreate}
					onUngroup={performUngroup}
					onExportZip={exportSelectionAsZip}
					onPickStage={performStageChange}
					onReorder={performReorder}
					togglingIds={togglingIds}
					optimisticStatusOverrides={optimisticStatusOverrides}
					inlineFilterProps={{
						keyword,
						onKeywordChange: setKeyword,
						docStatusFilter,
						onDocStatusChange: setDocStatusFilter,
						audienceFilter,
						onAudienceChange: setAudienceFilter,
					}}
					onSelect={(id) => {
						setSelectedId(id);
						setIsFullscreen(true); // row click = enter fullscreen immediately.
					}}
					onRetry={triggerRefresh}
				/>
			</div>

			{/* Fullscreen overlay — the only viewer entry point. Exit = backdrop click · Esc · close button (all clear selectedId and return to list-only).
			    Delegated to DetailSurface variant='fullscreen' bare — the focus-trap/scroll-lock/Esc·backdrop close/z·reduced-motion contract is the shared surface.
			    children own their chrome (CardHead/actions/superseded/meta) → bare · the opaque zinc full-bleed surface is kept via panelClassName/bodyClassName. */}
			{isFullscreen && selectedId != null && viewerState.status !== "idle" && (
				<DetailSurface
					open
					bare
					variant="fullscreen"
					panelClassName="doc-fs-container"
					bodyClassName="doc-fs-body"
					title={
						viewerState.status === "ready"
							? `${viewerState.data.title} full-screen viewer`
							: "Document viewer"
					}
					onClose={() => {
						setIsFullscreen(false);
						setSelectedId(null);
					}}>
					<ViewerPanelCD
						state={viewerState}
						pendingDelete={pendingDelete}
						onDelete={requestDelete}
						onClose={() => {
							setIsFullscreen(false);
							setSelectedId(null);
						}}
						onPickStage={performStageChange}
						togglingIds={togglingIds}
						optimisticStatusOverrides={optimisticStatusOverrides}
						onNavigate={setSelectedId}
						onRetry={() => loadViewerCD(selectedId)}
						showToast={showToast}
					/>
				</DetailSurface>
			)}

			{toast && <DocToastCD toast={toast} />}
		</div>
	);
}

// tone rides the leading glyph; the shell stays neutral (base.css .doc-toast)
function DocToastCD({ toast }) {
	return (
		<div className={`doc-toast ${toast.tone}`} role="status" aria-live="polite">
			<span className="doc-toast-glyph" aria-hidden="true">{window.UI.TONE_GLYPH[toast.tone]}</span>
			{toast.message}
		</div>
	);
}

// literal classes so the Tailwind runtime scan sees each tone
const TONE_TEXT_CLASS_CD = { crit: "text-crit", warn: "text-warn" };

// severity glyph before neutral words — a tone never paints the words themselves
function ToneGlyphCD({ tone }) {
	return <window.UI.Icon name={window.UI.TONE_ICON[tone]} size={12} className={TONE_TEXT_CLASS_CD[tone]} />;
}

// before the first read the list placeholder is the one loading label → no stamp, and Refresh is not busy yet
// the freshness slot: the stamp after a first read only
function DocHeaderFreshnessCD({ asOf, listState }) {
	const { FreshnessStamp } = window.UI;
	return asOf != null ? <FreshnessStamp {...getFreshnessInputCD(asOf, listState)} /> : null;
}

// the refresh slot: busy only over a held read
function DocHeaderRefreshCD({ asOf, listState, onRefresh }) {
	const { RefreshButton } = window.UI;
	const hasRead = asOf != null;
	return (
		<RefreshButton
			isBusy={hasRead && listState.busy === true}
			hasRead={hasRead}
			onRefresh={onRefresh}
			label="Refresh documents"
		/>
	);
}

// Cell for descriptive tags only — renders audience/format chips outside the title column.
function DocTagsCellCD({ view, audience, format, commonFormat, commonAudience = null }) {
	const { AbsentValue, Badge, TableCell } = window.UI;
	const isAudienceShown = audience === "hidden" && commonAudience !== "hidden";
	const isFormatShown = Boolean(DOC_FORMAT_BADGE_CD[format]) && format !== commonFormat;
	return (
		<TableCell view={view} textRole="meta" label="Tags" className="doc-tags-cell doc-col-tags">
			{/* nowrap — if chips wrap onto 2 lines the row height jumps. */}
			<span className="inline-flex items-center gap-label-inline whitespace-nowrap">
				{/* audience = descriptive attribute (not a state) → neutral metadata pill, no glyph/color. */}
				{isAudienceShown && <Badge role="metadata">agent-only</Badge>}
				{/* format = descriptive attribute → neutral metadata pill. */}
				{isFormatShown && <Badge role="metadata">{format}</Badge>}
				{/* no tag of its own varies by row → faint None, never a blank cell */}
				{!isAudienceShown && !isFormatShown && <AbsentValue kind="none" />}
			</span>
		</TableCell>
	);
}

// Author cell — 1-line clamp. The full value is carried by the title= tooltip.
function DocAuthorCellCD({ view, author }) {
	const { TableCell, AgentName } = window.UI;
	return (
		<TableCell view={view} textRole="meta" label="Author" className="fs-meta text-dim">
			<span className="doc-cell-clamp" title={author}>
				<AgentName name={author} />
			</span>
		</TableCell>
	);
}

// the list card takes focus when a recovered read unmounts the Retry that held it
const DOC_LIST_CARD_ID_CD = "docs-list";

// Center list card — toolbar (search + facets + count) + ledger · ledger scroll = page scroll
function DocListCardCD({
	state,
	rows,
	isSearchMode,
	selectedId,
	pendingDelete,
	hiddenCount,
	total,
	docTotal,
	groupCounts,
	visibleCount,
	canLoadMore,
	loadMoreRemaining,
	isLoadingMore,
	onLoadMore,
	selectedIds,
	onToggleSelection,
	onSelectAll,
	onClearSelection,
	expandedFolderIds,
	onToggleExpand,
	onGroupCreate,
	onUngroup,
	onExportZip,
	onReorder,
	onPickStage,
	togglingIds,
	optimisticStatusOverrides,
	inlineFilterProps,
	onSelect,
	onRetry,
}) {
	const { Card, Icon, Badge, MachineString, RegionUnavailable, LoadingPlaceholder, ROW_CONTROL_PROPS, getRegionView, Table, TableRow, TableCell } = window.UI;
	const [focusRowId, setFocusRowId] = useStateCD(null);
	// load-more keeps its own button spinner → only a first-page read dims the held rows
	const isHeldBusy = state.busy === true && state.status === "ready" && !isLoadingMore;
	// the header Refresh already says Refreshing… → only a search, which it never names, speaks here
	const busyText = isHeldBusy && isSearchMode ? "Searching…" : null;
	// Right-side count label — groups mode uses dual group/document units + server-aggregated hidden count (same rule as hiddenCount, F40) ·
	// search mode uses row units ("matched") + a dual "shown/total" label when some are hidden.
	// Groups are the default unit · the document count only when it differs from the group count (don't say the same number twice).
	// Counts only when known — in loading / error, total is downgraded to 0, so an unreceived number would read as '0 matched' (same rule as the Show menu).
	// search total = uncollapsed server hits · visible/hidden = collapsed chain rows → the fraction stays in rows, hits get their own unit
	const rowCount = visibleCount + hiddenCount;
	const hitsLabel = isSearchMode && total !== rowCount ? ` · ${formatIntCD(total)} hits` : "";
	const countedTotal = isSearchMode ? rowCount : total;
	// a count of 0 repeats the empty state's words → no caption
	const totalLabel =
		state.status !== "ready" || countedTotal === 0
			? null
			: !isSearchMode && docTotal != null
				? `${formatIntCD(total)} documents${docTotal !== total ? ` · ${formatIntCD(docTotal)} versions` : ""}${hiddenCount > 0 ? ` · ${formatIntCD(hiddenCount)} hidden` : ""}`
				: hiddenCount > 0
					? `${formatIntCD(visibleCount)} of ${formatIntCD(countedTotal)} shown${hitsLabel}`
					: `${formatIntCD(countedTotal)} matched${hitsLabel}`;

	// multi-select derived values. Matches the server contract (group ≥ 2, ungroup ≥ 1).
	const selectionSize = selectedIds.size;
	const canGroup = selectionSize >= GROUP_MIN_MEMBERS_CD;
	const canUngroup = selectionSize >= 1;
	const allRowIds = rows.map((r) => r.id);
	// Whether all visible rows are selected — decides the select-all toggle state.
	const isAllSelected =
		rows.length > 0 && allRowIds.every((id) => selectedIds.has(id));
	const isPartialSelected =
		!isAllSelected && allRowIds.some((id) => selectedIds.has(id));

	// Stage sections — only under the open/all filters. Under a single-stage filter they would repeat the Show value.
	const isSectioned =
		!isSearchMode &&
		(inlineFilterProps.docStatusFilter === "" ||
			inlineFilterProps.docStatusFilter === "open");
	const orderedRows = isSectioned ? sortRowsByStageCD(rows) : rows;
	const nowMs = Date.now();
	const rovingId = getRovingIdCD(orderedRows.map((r) => r.id), focusRowId, selectedId);
	const commonFormat = getCommonFormatCD(orderedRows);
	const commonAudience = getCommonAudienceCD(orderedRows);
	const hasTagsColumn = orderedRows.some((row) => hasOwnTagCD(row, commonFormat, commonAudience));
	// shared tag values in words → said once beside the count, never per row nor under the header
	const sharedTagsLabel =
		commonAudience === "hidden"
			? `agent records${commonFormat ? ` in ${commonFormat}` : ""}`
			: commonFormat
				? `${commonFormat} format`
				: "";
	// Section counts are page-scoped — a different unit from the Show menu's corpus-scoped numbers.
	const sectionCounts = new Map();
	for (const row of orderedRows) {
		const rank = stageRankCD(rowStageCD(row));
		sectionCounts.set(rank, (sectionCounts.get(rank) || 0) + 1);
	}
	// Header only before a section's first row — null when the same stage continues.
	const renderSectionHead = (row, index, view) => {
		if (!isSectioned) return null;
		const rank = stageRankCD(rowStageCD(row));
		const previous = index === 0 ? null : orderedRows[index - 1];
		if (previous && stageRankCD(rowStageCD(previous)) === rank) return null;
		const entry = stageEntryCD(rowStageCD(row));
		return (
			<TableRow view={view} className="doc-stage-section">
				<TableCell view={view} kind="group-header" level={2}>
					{entry ? entry.label : "stage unavailable"}
					<span className="doc-stage-section-count text-faint ml-label-inline fs-meta tabular-nums">
						{formatIntCD(sectionCounts.get(rank) || 0)}
					</span>
				</TableCell>
			</TableRow>
		);
	};

	const bar = (
		<>
			{/* one control row — the filter bar (search · Show · Audience · reset) · the count meta at the row's right end */}
			<div className="control-row">
				<DocFilterBarCD isSearchMode={isSearchMode} groupCounts={groupCounts} inlineFilterProps={inlineFilterProps} />
				{(busyText || totalLabel) && (
					<div className="doc-list-meta ml-auto flex flex-wrap justify-end items-center gap-x-list">
						{busyText && (
							<span className="doc-list-busy fs-meta text-dim" role="status">
								{busyText}
							</span>
						)}
						{totalLabel && (
							<span className="doc-list-count fs-meta tabular-nums whitespace-nowrap text-dim" title={totalLabel} aria-live="polite">
								{totalLabel}
							</span>
						)}
						{totalLabel && sharedTagsLabel && (
							<span className="doc-list-shared fs-meta text-dim">
								{hasTagsColumn ? `${sharedTagsLabel} unless tagged` : `all ${sharedTagsLabel}`}
							</span>
						)}
					</div>
				)}
			</div>
			{/* pg_bigm absence disclosure (M6) — the server only logs a startup warning, so the degraded Korean partial matching
            (tsvector matches whole words only) would be invisible to users → stated on screen in search mode.
            Strict === false comparison — hidden when the field is absent (groups response · older server). */}
			{isSearchMode &&
				state.status === "ready" &&
				state.data?.bigmEnabled === false && (
					<div
						className="px-card-pad mb-label fs-meta text-faint"
						role="note">
						Whole-word matches only — Korean partial-word search is unavailable.
					</div>
				)}
			{/* doc_type filter/badge subsystem fully removed.
            · Why: the server dropped the doc_type column from monitor.documents → the ?doc_type filter is a no-op · the GET /:id response has no such key → the badge was always null.
              GOLDEN RULE — align the monitor with the system (column absent). doc_status (progress/done) stays as a separate live axis. */}
			{/* GroupActionBar (multi-select bulk action).
            · selectionSize == 0 → hint bar ("select 2 or more documents to make a group")
            · selectionSize ≥ 1 → shows N selected + ungroup enabled + (at ≥2) make group enabled
            · also shown in search mode (users may want to group search results — consistent) */}
			<GroupActionBarCD
				selectionSize={selectionSize}
				canGroup={canGroup}
				canUngroup={canUngroup}
				onGroup={() => onGroupCreate(Array.from(selectedIds))}
				onUngroup={() => onUngroup(Array.from(selectedIds))}
				onExportZip={onExportZip}
				onClear={onClearSelection}
			/>
		</>
	);
	// Load More — groups mode only, while server groups remain · the label cell keeps its widest value → no width jump on loading
	const foot = state.status === "ready" && canLoadMore && (
		<button
			type="button"
			className="btn ghost sm mx-auto"
			onClick={onLoadMore}
			disabled={isLoadingMore}
			aria-label={isLoadingMore ? "Loading more" : `Show ${formatIntCD(loadMoreRemaining)} more`}
		>
			<DocTriggerValueCD
				options={[{ value: "idle", label: `Show ${formatIntCD(loadMoreRemaining)} more` }, { value: "busy", label: "Loading…" }]}
				chosenKey={isLoadingMore ? "busy" : "idle"}
			/>
		</button>
	);

	return (
		// Card takes no id → the region wrapper holds the Retry focus target
		<div id={DOC_LIST_CARD_ID_CD} className="doc-list-region flex flex-col flex-auto min-h-0 w-full">
			{/* the list grows with the page → the page scrolls, never this body · x-overflow belongs to the table wrapper */}
			<Card isFlush bar={bar} foot={foot} className="doc-list-card card--bar-flush flex-auto min-h-0 [&>.card-body]:max-h-none [&>.card-body]:overflow-y-visible">
				{getRegionView(state) === "loading" && <LoadingPlaceholder label="documents" minHeight={240} />}
				{state.error != null && (
					<RegionUnavailable
						role="alert"
						source="the document list"
						error={state.error}
						onRetry={onRetry}
						isBusy={state.busy === true}
						focusTargetId={DOC_LIST_CARD_ID_CD}
						className="p-card-pad"
					/>
				)}
				{state.status === "ready" && rows.length === 0 && (
					/* WCAG 4.1.3 → the empty state announces itself */
					<DocEmptyStateCD
						isSearchMode={isSearchMode}
						groupCounts={groupCounts}
						inlineFilterProps={inlineFilterProps}
					/>
				)}
				{state.status === "ready" && rows.length > 0 && (
					<Table
						caption="Documents ledger. Up and Down move between rows, Right reaches a row's controls, Enter opens the focused document."
						columns={getLedgerColumnsCD({
							hasTagsColumn,
							selectAll: (
								/* select-all 3-state cycle: unchecked → checked → indeterminate → checked */
								<window.UI.Checkbox
									isChecked={isAllSelected}
									isMixed={isPartialSelected}
									onChange={() => {
										if (isAllSelected) onClearSelection();
										else onSelectAll(allRowIds);
									}}
									ariaLabel={isAllSelected ? "Clear selection" : "Select all"}
								/>
							),
						})}
						stackBelowPx={LEDGER_CD.FLOOR.stackBelow}
						className={["doc-ledger", hasTagsColumn && "doc-ledger--tags", isHeldBusy && "doc-ledger-busy"].filter(Boolean).join(" ")}
						bodies={[{ key: "rows", isBusy: isHeldBusy, onKeyDown: moveRowFocusCD, rows: (view) =>
							orderedRows.map((row, rowIndex) => {
								const isSelectedViewer = row.id === selectedId;
								const isSelectedMulti = selectedIds.has(row.id);
								const isPending = pendingDelete && pendingDelete.id === row.id;
								const memberCount = Number(row.member_count);
								const isGroupRoot = memberCount > 1 && row.folder_id != null;
								const isExpanded =
									isGroupRoot && expandedFolderIds.has(row.folder_id);
								const storedStage = rowStageCD(row);
								const shownStage = optimisticStatusOverrides.get(row.id) ?? storedStage;
								const { age, isStale: isStaleRow } = getRowAgeCD(row, nowMs);
								const snippetText =
									isSearchMode && row.snippet ? getSnippetTextCD(row.snippet, row.title) : "";
								const rowClass = [
									"doc-row",
									isSelectedViewer && "is-selected",
									isSelectedMulti && "is-multi-selected",
									isPending && "is-pending-delete",
									isGroupRoot && "is-group-root",
									isStaleRow && "is-stale",
								]
									.filter(Boolean)
									.join(" ");
								return (
									<React.Fragment key={row.id}>
										{renderSectionHead(row, rowIndex, view)}
										<TableRow
											view={view}
											className={rowClass}
											onClick={(e) => {
												// checkbox · buttons · the row menu (its padding too) → never a row select
												if (
													e.target.closest(
														'input[type="checkbox"], button, .doc-group-toggle, .row-actions',
													)
												)
													return;
												onSelect(row.id);
											}}
											onKeyDown={(e) => {
												if (e.key === "Enter" || e.key === " ") {
													if (
														e.target.closest('input[type="checkbox"], button')
													)
														return;
													e.preventDefault();
													onSelect(row.id);
												}
											}}
											onFocus={(e) => {
												if (e.target === e.currentTarget) setFocusRowId(row.id);
											}}
											tabIndex={row.id === rovingId ? 0 : -1}
											aria-label={row.title}
											aria-current={isSelectedViewer ? "true" : undefined}
											aria-busy={isPending ? "true" : undefined}
										>
											<TableCell
												view={view}
												textRole="label"
												className="doc-checkbox-cell"
												onClick={(e) => e.stopPropagation()}
											>
												<window.UI.Checkbox
													isRowControl
													isChecked={isSelectedMulti}
													onChange={() => onToggleSelection(row.id)}
													ariaLabel={`Select ${row.title}`}
												/>
											</TableCell>
											{/* optimisticStatusOverrides first — reflects the picked stage immediately before the server refresh arrives. */}
											{/* last stage actor → the cell tooltip + the viewer rail, so the row stays one line · unknown → no tooltip */}
											<TableCell view={view} textRole="label" title={row.last_status_model ? `Set by ${formatActorCD(row.last_status_model)}` : undefined}>
													<DocStageCD
														isRowControl
														docStatus={shownStage}
														docTitle={row.title}
														onPickStage={(stage) => onPickStage(row.id, stage, null)}
														isChanging={togglingIds.has(row.id)}
														note={row.group_stage_uniform === false ? "members differ" : null}
													/>
												</TableCell>
											<TableCell view={view} textRole="meta" label="ID" isNumeric className="fs-meta text-dim">
													<MachineString>#{row.id}</MachineString>
												</TableCell>
											<TableCell view={view} className="title-cell">
												<div
													className="doc-title-row gap-label-inline font-medium fs-body text-ink"
												>
													{/* Fixed-width leading slot — chevron on group-root, blank otherwise (unified title start x). */}
													<span className="doc-title-lead">
														{isGroupRoot && (
															<button
																type="button"
																className={`doc-group-toggle inline-target gap-label-inline fs-meta ${isExpanded ? "is-expanded" : ""}`}
																{...ROW_CONTROL_PROPS}
																onClick={(e) => {
																	e.stopPropagation();
																	onToggleExpand(row.folder_id);
																}}
																aria-expanded={isExpanded}
																aria-label={
																	isExpanded
																		? `Collapse group (${memberCount} documents)`
																		: `Expand group (${memberCount} documents)`
																}
																title={isExpanded ? "Collapse group" : "Expand group"}
															>
																<Icon name="chevron-right" className="chevron" size={10} />
															</button>
														)}
													</span>
													<span className="doc-title-main flex flex-auto min-w-0 items-center flex-nowrap gap-label-inline">
														{isPending && <ToneGlyphCD tone="crit" />}
														<span className={isSelectedViewer ? "doc-title-text font-semibold" : "doc-title-text"} title={row.title}>
															{row.title}
														</span>
														{/* lineage + collapsed revisions trail the title as pills → one row line */}
														{row.supersedes_id != null && (
															<button
																type="button"
																className="doc-lineage link inline-target fs-meta"
																{...ROW_CONTROL_PROPS}
																title={`Open #${row.supersedes_id}, which this replaces`}
																onClick={(e) => {
																	e.stopPropagation();
																	onSelect(row.supersedes_id);
																}}>
																rev of #{row.supersedes_id}
															</button>
														)}
														{row.revision_count > 0 && (
															<span className="doc-revision-count pill pill--count" title="Older revisions matching this search, open the document's version history to reach them">
																{`+${row.revision_count} revision${row.revision_count === 1 ? "" : "s"}`}
															</span>
														)}
														{/* +N member count = a pure quantity → count pill (neutral). Not a descriptive tag, so it stays trailing after the title
														    rather than in the Tags column — what it counts is this row's title. */}
														{/* data-doc-member-count → stable hook so e2e can anchor the group-root member-count badge apart from other count pills. */}
														{isGroupRoot && (
															<span data-doc-member-count>
																<Badge role="count">+{memberCount - 1}</Badge>
															</span>
														)}
													</span>
												</div>
												{snippetText && (
													<div className="doc-title-row gap-label-inline mt-stack">
														<span className="doc-title-lead is-spacer" />
														<div className="doc-snippet fs-meta text-dim">
															{parseSnippetCD(snippetText)}
														</div>
													</div>
												)}
											</TableCell>
											{hasTagsColumn && (
												<DocTagsCellCD
													view={view}
													audience={row.audience}
													format={row.format}
													commonFormat={commonFormat}
													commonAudience={commonAudience}
												/>
											)}
											<DocAuthorCellCD view={view} author={row.author} />
											<DocAgeCellCD view={view} createdAt={row.created_at} age={age} isStale={isStaleRow} />
										</TableRow>
										{isExpanded && (
											<GroupMembersRowsCD
												folderId={row.folder_id}
												representativeId={row.id}
												memberCount={memberCount}
												onReorder={onReorder}
												isSearchMode={isSearchMode}
												commonFormat={commonFormat}
												commonAudience={commonAudience}
												hasTagsColumn={hasTagsColumn}
												view={view}
												selectedId={selectedId}
												selectedIds={selectedIds}
												pendingDelete={pendingDelete}
												onSelect={onSelect}
												onToggleSelection={onToggleSelection}
												onPickStage={onPickStage}
												togglingIds={togglingIds}
												optimisticStatusOverrides={optimisticStatusOverrides}
											/>
										)}
									</React.Fragment>
								);
							}) }]}
					/>
				)}
			</Card>
		</div>
	);
}

// Ledger columns in render order; Tags only while a row carries a tag of its own.
function getLedgerColumnsCD({ hasTagsColumn, selectAll }) {
	return [
		{ key: "select", label: selectAll },
		{ key: "status", label: "Status" },
		{ key: "id", label: "ID", isNumeric: true },
		{
			key: "title",
			label: (
				<span className="doc-title-row gap-label-inline">
					<span className="doc-title-lead is-spacer" />
					<span>Title</span>
				</span>
			),
		},
		hasTagsColumn && { key: "tags", label: "Tags" },
		{ key: "author", label: "Author" },
		{ key: "created", label: "Created", isNumeric: true },
	].filter(Boolean);
}

// search → every stage read, so a trailing note says so · note slot kept in list mode → no move or wrap on search · Show value applies once search clears
function DocFilterBarCD({ isSearchMode, groupCounts, inlineFilterProps }) {
	const { FilterBar, FilterTrigger, BarSearch } = window.UI;
	const { keyword, docStatusFilter, audienceFilter } = inlineFilterProps;
	return (
		<FilterBar label="Document filters" isApplied={isFilterAppliedCD(inlineFilterProps)} onReset={() => setDefaultFiltersCD(inlineFilterProps)} className="min-w-0">
			<BarSearch label="Search documents" value={keyword} onChange={inlineFilterProps.onKeywordChange} placeholder="Search…" className="doc-bar-search" />
			<FilterTrigger axis="Show" value={<DocTriggerValueCD options={DOC_STATUS_OPTIONS_CD} chosenKey={docStatusFilter} />} options={getStageOptionsCD(groupCounts)}
				chosenKeys={[docStatusFilter]} onPick={inlineFilterProps.onDocStatusChange} />
			<FilterTrigger axis="Audience" value={<DocTriggerValueCD options={AUDIENCE_OPTIONS_CD} chosenKey={audienceFilter} />}
				options={AUDIENCE_OPTIONS_CD.map((option) => ({ key: option.value, label: option.label }))}
				chosenKeys={[audienceFilter]} onPick={inlineFilterProps.onAudienceChange} />
			{/* idle → invisible, slot kept → starting a search never reflows the bar */}
			<span className={`doc-show-note fs-meta text-dim whitespace-nowrap${isSearchMode ? "" : " invisible"}`}>All stages while searching</span>
		</FilterBar>
	);
}

function isFilterAppliedCD({ keyword, docStatusFilter, audienceFilter }) {
	return (
		keyword.trim() !== DEFAULT_FILTERS_CD.keyword ||
		docStatusFilter !== DEFAULT_FILTERS_CD.docStatusFilter ||
		audienceFilter !== DEFAULT_FILTERS_CD.audienceFilter
	);
}

function setDefaultFiltersCD(inlineFilterProps) {
	inlineFilterProps.onKeywordChange(DEFAULT_FILTERS_CD.keyword);
	inlineFilterProps.onDocStatusChange(DEFAULT_FILTERS_CD.docStatusFilter);
	inlineFilterProps.onAudienceChange(DEFAULT_FILTERS_CD.audienceFilter);
}

// every option label in one cell, only the chosen one seen → the trigger keeps its widest value's width, so a pick never moves or wraps the bar
function DocTriggerValueCD({ options, chosenKey }) {
	return (
		<span className="doc-trigger-value">
			{options.map((option) => option.value === chosenKey
				? <span key={option.value}>{option.label}</span>
				: <span key={option.value} className="is-idle" aria-hidden="true">{option.label}</span>)}
		</span>
	);
}

// a count the payload does not carry renders as nothing, never as 0
function getStageOptionsCD(groupCounts) {
	return DOC_STATUS_OPTIONS_CD.map((option) => {
		const count = groupCounts?.[option.countKey];
		return {
			key: option.value,
			label: typeof count === "number" ? <>{option.label} <span className="tabular-nums text-dim">{formatIntCD(count)}</span></> : option.label,
		};
	});
}

// Relative age leads · the absolute KST date stays one hover away.
function DocAgeCellCD({ view, createdAt, age, isStale }) {
	const { TableCell } = window.UI;
	return (
		<TableCell
			view={view}
			textRole="meta"
			label="Created"
			isNumeric
			className="doc-age-cell fs-meta text-dim"
			title={`Created ${formatDateCD(createdAt)}`}>
			{/* age, then the stale glyph inline on one line, never stacked */}
			<div className="doc-age-line flex justify-end items-center gap-label-inline">
				<span className="doc-age-value flex-none">{age ? age.label : <window.UI.AbsentValue kind="none" />}</span>
				{/* the Created floor holds no room for the word → glyph-only; "stale" rides the title and sr-only text (relative → the sr-only box resolves here) */}
				{isStale && (
					<span
						className="doc-age-flag relative inline-flex items-center flex-none text-dim"
						title={`Stale: open over ${STALE_AGE_DAYS_CD} days`}>
						<ToneGlyphCD tone="warn" />
						<span className="sr-only">stale</span>
					</span>
				)}
			</div>
		</TableCell>
	);
}

// GroupActionBar — branches into two modes by multi-select state: hint bar / active bulk actions.
//   · selectionSize == 0 → grey hint ("select 2 or more documents to make a group").
//   · selectionSize ≥ 1 → shows N selected + ungroup enabled.
//   · selectionSize ≥ 2 → make group enabled as well.
// Inactive buttons set disabled + aria-disabled explicitly (no silent fallback).
function GroupActionBarCD({
	selectionSize,
	canGroup,
	canUngroup,
	onGroup,
	onUngroup,
	onExportZip,
	onClear,
}) {
	const { Icon } = window.UI;
	// ZIP download disabled above 50 (pre-empts the server's 400)
	const canExportZip = selectionSize >= 1 && selectionSize <= 50;
	const exportZipTitle =
		selectionSize > 50
			? "Up to 50 documents per download"
			: `Download ${selectionSize} as zip`;

	if (selectionSize === 0) {
		return null;
	}
	return (
		<div
			className="doc-group-action-bar card-bar gap-control"
			role="toolbar"
			aria-label="Bulk group actions"
		>
			<span className="selection-count text-ink fs-body font-semibold tabular-nums">{selectionSize} selected</span>
			<button
				type="button"
				className="btn ghost sm"
				onClick={onGroup}
				disabled={!canGroup}
				aria-disabled={!canGroup}
				title={
					canGroup
						? `Group ${selectionSize} documents together`
						: `Select at least ${GROUP_MIN_MEMBERS_CD}`
				}
			>
				Group
			</button>
			<button
				type="button"
				className="btn ghost sm"
				onClick={onUngroup}
				disabled={!canUngroup}
				aria-disabled={!canUngroup}
				title="Remove from group"
			>
				Ungroup
			</button>
			<button
				type="button"
				className="btn ghost sm"
				onClick={onExportZip}
				disabled={!canExportZip}
				aria-disabled={!canExportZip}
				title={exportZipTitle}
				aria-label="Download as zip"
			>
				<Icon name="download" size={13} />
				Download as zip
			</button>
			<div className="ml-auto flex gap-control">
				<button
					type="button"
					className="btn ghost sm"
					onClick={onClear}
					aria-label="Clear selection"
				>
					Clear selection
				</button>
			</div>
		</div>
	);
}

// GroupMembersRowsCD — when a group is expanded, fetch and show member rows of the same folder via /api/clauded-docs?folder_id=X.
//   · Shows every member including the representative — the rep is a draggable row too (no index-0 pin · rep may move).
//   · AbortController — race-safe across expand/collapse.
//   · empty / error → single-row notice message (no silent omission).
function GroupMembersRowsCD({
	folderId,
	representativeId,
	memberCount,
	isSearchMode,
	commonFormat,
	commonAudience,
	hasTagsColumn,
	view,
	selectedId,
	selectedIds,
	pendingDelete,
	onSelect,
	onToggleSelection,
	onReorder,
	onPickStage,
	togglingIds,
	optimisticStatusOverrides,
}) {
	const { TableRow, TableCell, Icon, MachineString } = window.UI;
	const [memberState, setMemberState] = useStateCD({
		status: "loading",
		data: null,
		error: null,
	});
	// id of the member being dragged during DnD (for visual emphasis · null = inactive).
	const [draggingId, setDraggingId] = useStateCD(null);
	// Inline error shown when a DnD/keyboard reorder didn't reach the server (null = OK).
	const [reorderError, setReorderError] = useStateCD(null);

	useEffectCD(() => {
		const ctrl = new AbortController();
		setMemberState({ status: "loading", data: null, error: null });
		// limit=200 — matches the server max LIMIT. Groups over 200 members: 0 in production.
		fetchJsonCD(
			`/api/clauded-docs?folder_id=${encodeURIComponent(folderId)}&include_archived=true&limit=200`,
			ctrl.signal,
		)
			.then((data) => {
				if (ctrl.signal.aborted) return;
				const rows = Array.isArray(data?.rows) ? data.rows : [];
				// Show every member including the representative — the rep is exposed as a draggable row too.
				//   · The server responds sorted by display_order ASC NULLS LAST, created_at ASC, id ASC (row order is the display order).
				//   · The order-0 member = current representative → naturally at the top of the expanded list · moving another member to 0 changes the rep.
				setMemberState({ status: "ready", data: rows, error: null });
			})
			.catch((err) => {
				if (err && err.name === "AbortError") return;
				setMemberState({
					status: "error",
					data: null,
					error: err?.message || String(err),
				});
			});
		return () => ctrl.abort();
	}, [folderId, representativeId]);

	// Replace the member array with the new order, then PATCH the server. Roll back to the previous order on failure.
	//   · A single move fromIndex → toIndex (DnD drop entry point — called from handleDrop).
	//   · orderedIds = every id of nextMembers in the user's arranged order — the rep may be anywhere.
	//     Satisfies the server's set-equality (all of folder_id==rootId) + the order-0 member becomes the new representative.
	//   · Optimistic: immediately reorder via local setMemberState → restore prevMembers if the PATCH result is false.
	const moveMember = useCallbackCD(
		(fromIndex, toIndex) => {
			if (typeof onReorder !== "function") return;
			const current =
				memberState.status === "ready" ? memberState.data || [] : [];
			if (toIndex < 0 || toIndex >= current.length || fromIndex === toIndex)
				return;

			const prevMembers = current;
			const nextMembers = current.slice();
			const [moved] = nextMembers.splice(fromIndex, 1);
			nextMembers.splice(toIndex, 0, moved);

			// Optimistic reorder + clear inline error.
			setMemberState({ status: "ready", data: nextMembers, error: null });
			setReorderError(null);

			// Send the full visual order as is (rep-first pin removed) — the order-0 member becomes the new representative.
			const orderedIds = nextMembers.map((m) => m.id);
			Promise.resolve(onReorder(folderId, orderedIds)).then((ok) => {
				if (!ok) {
					// rollback — restore the previous order + show inline error when the server update fails.
					setMemberState({ status: "ready", data: prevMembers, error: null });
					setReorderError(
						"Order not saved — reverted to the previous order",
					);
				}
			});
		},
		[memberState, onReorder, folderId],
	);

	// DnD drop handler. Moves dragId (the dragged member) to the targetId position.
	const handleDrop = useCallbackCD(
		(targetId) => {
			const current =
				memberState.status === "ready" ? memberState.data || [] : [];
			const fromIndex = current.findIndex((m) => m.id === draggingId);
			const toIndex = current.findIndex((m) => m.id === targetId);
			if (fromIndex === -1 || toIndex === -1) return;
			moveMember(fromIndex, toIndex);
		},
		[memberState, draggingId, moveMember],
	);

	// Reorder affordance shown when: members incl. rep ≥ 2 (the rep is a row too, so 2 is enough to swap and change the rep)
	//   AND onReorder is injected AND not search mode (search sorts by rank — reordering is meaningless).
	const members = memberState.status === "ready" ? memberState.data || [] : [];
	const isReorderable =
		typeof onReorder === "function" && !isSearchMode && members.length >= 2;

	if (memberState.status === "loading") {
		return (
			<TableRow view={view} className="doc-row is-group-member" aria-live="polite">
				<TableCell view={view} textRole="label" className="doc-checkbox-cell" />
				<TableCell
					view={view}
					kind="span"
					start={1}
					className="fs-meta"
				>
					<span className="text-faint">Loading group members…</span>
				</TableCell>
			</TableRow>
		);
	}
	if (memberState.status === "error") {
		return (
			<TableRow view={view} className="doc-row is-group-member" role="alert">
				<TableCell view={view} textRole="label" className="doc-checkbox-cell" />
				<TableCell
					view={view}
					kind="span"
					start={1}
					className="fs-meta"
				>
					<span className="doc-inline-alert inline-flex items-center gap-label-inline text-ink">
						<ToneGlyphCD tone="crit" />
						Couldn't load group members — {memberState.error}
					</span>
				</TableCell>
			</TableRow>
		);
	}
	if (members.length === 0) {
		return (
			<TableRow view={view} className="doc-row is-group-member">
				<TableCell view={view} textRole="label" className="doc-checkbox-cell" />
				<TableCell
					view={view}
					kind="span"
					start={1}
					className="fs-meta"
				>
					<span className="text-faint">This group is empty</span>
				</TableCell>
			</TableRow>
		);
	}
	// Phase F — inline reorder error row (shown only after a rollback · WCAG 4.1.3 role=alert announce).
	//   · React needs a key on every element when returning an array fragment → concat the error row + member rows into one array.
	const errorRow = reorderError ? (
		<TableRow view={view} key="reorder-error" className="doc-row is-group-member" role="alert">
			<TableCell view={view} textRole="label" className="doc-checkbox-cell" />
			<TableCell
				view={view}
				kind="span"
				start={1}
				className="doc-reorder-error fs-meta text-ink"
			>
				{/* the crit glyph carries the tone → the message stays ink */}
				<span className="doc-inline-alert inline-flex items-center gap-label-inline">
					<ToneGlyphCD tone="crit" />
					{reorderError}
				</span>
			</TableCell>
		</TableRow>
	) : null;

	const nowMs = Date.now();
	const memberRows = members.map((member) => {
		const { age, isStale } = getRowAgeCD(member, nowMs);
		const isSelectedViewer = member.id === selectedId;
		const isSelectedMulti = selectedIds.has(member.id);
		const isPending = pendingDelete && pendingDelete.id === member.id;
		const isDragging = isReorderable && draggingId === member.id;
		const rowClass = [
			"doc-row",
			"is-group-member",
			isSelectedViewer && "is-selected",
			isSelectedMulti && "is-multi-selected",
			isPending && "is-pending-delete",
			isDragging && "text-faint",
			isStale && "is-stale",
		]
			.filter(Boolean)
			.join(" ");
		return (
			<TableRow
				view={view}
				key={member.id}
				className={rowClass}
				// Make the whole row draggable (when members ≥ 2 + onReorder + non-search).
				//   · The drag handle (⠿) conveys the grab affordance visually/via aria · a draggable row gives a natural OS drag image.
				draggable={isReorderable || undefined}
				onDragStart={
					isReorderable
						? (e) => {
								setDraggingId(member.id);
								// setData is required (Firefox won't start a drag without it) — passes the id string.
								e.dataTransfer.effectAllowed = "move";
								try {
									e.dataTransfer.setData("text/plain", String(member.id));
								} catch (_e) {
									/* Some browsers restrict setData — the draggingId state is enough */
								}
							}
						: undefined
				}
				onDragOver={
					isReorderable
						? (e) => {
								// preventDefault is required for onDrop to fire (HTML5 DnD rule).
								e.preventDefault();
								e.dataTransfer.dropEffect = "move";
							}
						: undefined
				}
				onDrop={
					isReorderable
						? (e) => {
								e.preventDefault();
								handleDrop(member.id);
								setDraggingId(null);
							}
						: undefined
				}
				onDragEnd={isReorderable ? () => setDraggingId(null) : undefined}
				onClick={(e) => {
					if (
						e.target.closest('input[type="checkbox"], button, .doc-drag-handle, .row-actions')
					)
						return;
					onSelect(member.id);
				}}
				onKeyDown={(e) => {
					if (e.target !== e.currentTarget) return;
					if (e.key !== "Enter" && e.key !== " ") return;
					e.preventDefault();
					onSelect(member.id);
				}}
				tabIndex={-1}
				aria-label={`${member.title} (group member)`}
				aria-current={isSelectedViewer ? "true" : undefined}
				aria-busy={isPending ? "true" : undefined}
			>
				<TableCell view={view} textRole="label" className="doc-checkbox-cell" onClick={(e) => e.stopPropagation()}>
					<window.UI.Checkbox
						isRowControl
						isChecked={isSelectedMulti}
						onChange={() => onToggleSelection(member.id)}
						ariaLabel={`Select ${member.title}`}
					/>
				</TableCell>
				{/* doc_status badge in its own column (GroupMembersRows · user directive).
            onPickStage injected (same behaviour as list-row). */}
				<TableCell view={view} textRole="label">
					{member.doc_status ? (
						<DocStageCD
								isRowControl
								docTitle={member.title}
								docStatus={
									optimisticStatusOverrides.get(member.id) ?? member.doc_status
								}
								onPickStage={(stage) => onPickStage(member.id, stage, null)}
								isChanging={togglingIds.has(member.id)}
							/>
					) : (
						<window.UI.AbsentValue kind="none" />
					)}
				</TableCell>
				<TableCell view={view} textRole="meta" label="ID" isNumeric className="fs-meta text-dim">
					<MachineString>#{member.id}</MachineString>
				</TableCell>
				<TableCell view={view} className="title-cell">
					<div
						className="doc-title-row gap-label-inline font-medium fs-body text-ink"
					>
						<span className="doc-title-lead is-spacer is-indent" />
						{/* Member row leading slot — drag handle (⠿) when reorderable, otherwise blank (unified title start x). */}
						<span className="doc-title-lead">
							{isReorderable && (
								<span
									className="doc-drag-handle"
									aria-hidden="true"
									title="Drag to reorder"
									onClick={(e) => e.stopPropagation()}
								>
									<Icon name="grip-vertical" size={12} />
								</span>
							)}
						</span>
						<span className="doc-title-main flex flex-auto min-w-0 items-center flex-nowrap gap-label-inline">
							{isPending && <ToneGlyphCD tone="crit" />}
							<span className={isSelectedViewer ? "doc-title-text font-semibold" : "doc-title-text"} title={member.title}>
								{member.title}
							</span>
						</span>
					</div>
				</TableCell>
				{/* Member row tags — descriptive attributes only. The chain (rev) is shown by the group root row. */}
				{hasTagsColumn && (
					<DocTagsCellCD
						view={view}
						audience={member.audience}
						format={member.format}
						commonFormat={commonFormat}
						commonAudience={commonAudience}
					/>
				)}
				<DocAuthorCellCD view={view} author={member.author} />
				<DocAgeCellCD view={view} createdAt={member.created_at} age={age} isStale={isStale} />
			</TableRow>
		);
	});

	// Prepend the inline error row above the member rows (so the rollback notice appears right above the affected group).
	return errorRow ? [errorRow, ...memberRows] : memberRows;
}

// Viewer panel (mounted inside the fullscreen container).
// The outer .doc-fs-container owns the card visual language → avoid nesting an inner .card.
// Body grid split: main (left, fluid) + meta (right, sidebar). Non-ready states show main only.
function ViewerPanelCD({
	state,
	pendingDelete,
	onDelete,
	onClose,
	onPickStage,
	togglingIds,
	optimisticStatusOverrides,
	onNavigate,
	onRetry,
	showToast,
}) {
	const { CardHead, AlertCard } = window.UI;
	const isReady = state.status === "ready";
	return (
		<div className="h-full flex flex-col min-h-0">
			<CardHead
				isCompact
				title={isReady ? state.data.title : "Document viewer"}
				sub={null}
				right={
					<ViewerActionsCD
						doc={isReady ? state.data : null}
						onClose={onClose}
						showToast={showToast}
					/>
				}
			/>
			{/* superseded banner — a successor exists = viewing an old revision (superseded rows are fixed to done by the server contract, F34). */}
			{isReady && state.data.superseded_by_id != null && (
				<div className="px-card-pad">
					<AlertCard
						tone="warn"
						surface="inset"
						className="mb-block"
						title="A newer version exists — you're viewing an old revision"
						actions={
							<button
								type="button"
								className="btn sm"
								onClick={() => onNavigate?.(state.data.superseded_by_id)}
								aria-label={`View latest revision #${state.data.superseded_by_id}`}
							>
								View latest → #{state.data.superseded_by_id}
							</button>
						}
					/>
				</div>
			)}
			{isReady ? (
				<div className="doc-fs-split">
					<ViewerBodyCD state={state} />
					<aside className="doc-fs-meta-side py-card-pad px-page" aria-label="Document metadata">
						{/* Pass doc (=viewer cache) as cachedRow → GET skipped (saves a network round trip). */}
						<DocMetaPanelCD
							doc={state.data}
							pendingDelete={pendingDelete}
							onDelete={onDelete}
							onPickStage={onPickStage}
							togglingIds={togglingIds}
							optimisticStatusOverrides={optimisticStatusOverrides}
							onNavigate={onNavigate}
						/>
					</aside>
				</div>
			) : (
				<ViewerBodyCD state={state} onRetry={onRetry} />
			)}
		</div>
	);
}

// Close in every state · download only when the document is ready (doc null = loading / error).
function ViewerActionsCD({ doc, onClose, showToast }) {
	const { Icon } = window.UI;
	// Icon-only bar — each button carries its name over 2 channels: aria-label (screen reader) + title (mouse tooltip).
	return (
		<div className="flex items-center gap-control flex-wrap">
			{doc && <ViewerDownloadCD doc={doc} showToast={showToast} />}
			{onClose && (
				<button
					type="button"
					className="btn ghost sm icon"
					onClick={onClose}
					aria-label="Close viewer"
					title="Close viewer"
				>
					<Icon name="x" size={14} />
				</button>
			)}
		</div>
	);
}

function ViewerDownloadCD({ doc, showToast }) {
	const { Icon } = window.UI;
	const [isExporting, setIsExporting] = useStateCD(false);
	// Single-document HTML download — headless chromium has a render wait, so use a fetch→blob flow to get in-flight feedback.
	//   · A native <a download> can't tell JS when it finishes → mirrors the exportSelectionAsZip blob pattern.
	//   · File name: keeps the Content-Disposition filename (falls back to title/id without the header) — supports every format (HTML/YAML/JSON/TXT).
	//   · In-progress signal: button disabled + spinning glyph + swapped title/aria-label is primary.
	//     · The info toast is secondary — it disappears automatically after 3.2s.
	const handleHtmlExport = useCallbackCD(async () => {
		if (isExporting) return; // block double clicks — ignore re-entry while in flight.
		setIsExporting(true);
		showToast("info", "Generating HTML…");
		try {
			const res = await fetch(`/api/clauded-docs/${doc.id}/html-export`);
			if (!res.ok) {
				const payload = await res.json().catch(() => null);
				const reason = describeApiErrorCD(payload, res.status);
				showToast("crit", `Download failed — ${reason}`);
				return;
			}
			const filename =
				window.UI.getAttachmentName(
					res.headers.get("content-disposition"),
				) || `${doc.title || doc.id}.html`;
			const blob = await res.blob();
			const url = URL.createObjectURL(blob);
			const anchor = document.createElement("a");
			anchor.href = url;
			anchor.download = filename;
			anchor.style.display = "none";
			document.body.appendChild(anchor);
			anchor.click();
			document.body.removeChild(anchor);
			URL.revokeObjectURL(url);
			showToast("ok", `Downloaded ${filename}`);
		} catch (err) {
			showToast("crit", `Download failed — ${err?.message || err}`);
		} finally {
			setIsExporting(false);
		}
	}, [doc.id, doc.title, isExporting, showToast]);

	return (
		<button
			type="button"
			className="btn ghost sm icon"
			onClick={handleHtmlExport}
			disabled={isExporting}
			aria-busy={isExporting ? "true" : undefined}
			aria-label={isExporting ? "Generating HTML file…" : "Download as HTML"}
			title={isExporting ? "Generating HTML…" : "Download HTML"}
			style={{ cursor: isExporting ? "wait" : "pointer", opacity: isExporting ? 0.65 : 1 }}
		>
			<Icon
				name={isExporting ? "loader" : "download"}
				size={14}
				className={isExporting ? "doc-action-spinner" : ""}
			/>
		</button>
	);
}

// R6 body isolation container className — htmlToReactCD prefix-scopes <style> selectors with this class.
const DOC_BODY_SCOPE_CD = "doc-body-isolation";

// Stored-body language = the export shell's <html lang> — declared on the body container since the app shell declares en
const DOC_BODY_LANG_CD = "ko";

// SYNC: MERMAID_NODE_SELECTOR in src/server/clauded-docs/mermaid-selector.ts is the
// source of truth. This inline copy is for the client viewer only (server .ts can't be imported —
// esbuild IIFE transpile, no module bundling) — keep the literal byte-identical.
// Drift turns red in clauded-docs.md-mermaid.test.ts, which reads both files together.
//
// This selector is the definition of "what counts as a diagram block" — the writers of the body (HTML primary's
// pre.mermaid · MD's ``` mermaid fence conversion) and the readers (the render effect below · export driver ·
// validator) must agree on the same shape. If they diverge, a document passes saving, validation and export and then
// shows as a code block — a silent failure that turns no layer red.
const MERMAID_NODE_SELECTOR_CD = "pre.mermaid, .mermaid";

// SYNC: src/server/clauded-docs/mermaid-normalize.ts is the source of truth for normalizeMermaidSource.
// This inline copy is for the client viewer only (server .ts can't be imported —
// esbuild IIFE transpile, no module bundling) — keep the logic identical on both sides (helper names differ).
// Not byte-identical: the client copy's private helpers use a CD suffix to avoid shared .jsx namespace collisions
// (isMermaidTypeLineCD etc.) → a plain byte-diff drift check is expected to show differences.
// Keep the keyword set + boundary class + acc/frontmatter/init/CRLF reordering logic identical on both sides.
//
// mermaid v11 detectType requires the diagram-type keyword (flowchart etc.) on the FIRST significant
// line. If an acc directive (accTitle:/accDescr:) sits above the type line,
// "No diagram type detected" → this viewer falls back to a raw <pre>. This function moves the type line
// to the first line and the preceding acc directives right after it, restoring normal rendering.
const MERMAID_TYPE_KEYWORDS_CD = [
	"flowchart",
	"graph",
	"sequenceDiagram",
	"classDiagram-v2",
	"classDiagram",
	"stateDiagram-v2",
	"stateDiagram",
	"erDiagram",
	"gantt",
	"pie",
	"journey",
	"gitGraph",
	"mindmap",
	"timeline",
	"quadrantChart",
	"requirementDiagram",
	"C4Context",
	"C4Container",
	"C4Component",
	"C4Dynamic",
	"C4Deployment",
	"block-beta",
	"packet-beta",
	"architecture-beta",
	"kanban",
	"xychart-beta",
	"sankey-beta",
	"zenuml",
];

function isMermaidTypeLineCD(line) {
	const trimmed = line.trim();
	if (trimmed.length === 0) return false;
	const lower = trimmed.toLowerCase();
	for (const kw of MERMAID_TYPE_KEYWORDS_CD) {
		const kwLower = kw.toLowerCase();
		if (!lower.startsWith(kwLower)) continue;
		const after = trimmed.charAt(kw.length);
		if (after === "" || /[\s:;{(]/.test(after)) return true;
	}
	return false;
}

function isMermaidAccLineCD(line) {
	const trimmed = line.trim();
	return (
		trimmed.startsWith("accTitle:") ||
		trimmed.startsWith("accDescr:") ||
		trimmed.startsWith("accDescr {") ||
		trimmed.startsWith("accDescr{")
	);
}

function holdMermaidFrontmatterCD(lines) {
	if (lines.length === 0 || lines[0].trim() !== "---") {
		return { held: [], next: 0 };
	}
	for (let i = 1; i < lines.length; i += 1) {
		if (lines[i].trim() === "---") {
			return { held: lines.slice(0, i + 1), next: i + 1 };
		}
	}
	return { held: [], next: 0 };
}

function holdMermaidInitAndCommentsCD(lines, start) {
	const held = [];
	let i = start;
	while (i < lines.length) {
		const line = lines[i];
		if (line.trim().startsWith("%%") || line.trim().length === 0) {
			held.push(line);
			i += 1;
			continue;
		}
		break;
	}
	while (held.length > 0 && held[held.length - 1].trim().length === 0) {
		held.pop();
		i -= 1;
	}
	return { held, next: i };
}

function collectMermaidAccUnitCD(lines, start) {
	const first = lines[start];
	const trimmed = first.trim();
	const isBraced =
		trimmed.startsWith("accDescr {") || trimmed.startsWith("accDescr{");
	if (!isBraced) {
		return { unit: [first], next: start + 1 };
	}
	const unit = [first];
	if (trimmed.includes("}")) {
		return { unit, next: start + 1 };
	}
	for (let i = start + 1; i < lines.length; i += 1) {
		unit.push(lines[i]);
		if (lines[i].includes("}")) {
			return { unit, next: i + 1 };
		}
	}
	return { unit, next: lines.length };
}

function normalizeMermaidSource(src) {
	if (src.length === 0) return src;
	const usesCrlf = src.includes("\r\n");
	const eol = usesCrlf ? "\r\n" : "\n";
	const lines = src.split(/\r\n|\n/);

	const frontmatter = holdMermaidFrontmatterCD(lines);
	const preamble = holdMermaidInitAndCommentsCD(lines, frontmatter.next);
	let cursor = preamble.next;

	const leadingAcc = [];
	const betweenLines = [];
	let typeLineIdx = -1;
	while (cursor < lines.length) {
		const line = lines[cursor];
		if (line.trim().length === 0) {
			betweenLines.push(line);
			cursor += 1;
			continue;
		}
		if (isMermaidAccLineCD(line)) {
			const acc = collectMermaidAccUnitCD(lines, cursor);
			leadingAcc.push(...acc.unit);
			cursor = acc.next;
			continue;
		}
		if (isMermaidTypeLineCD(line)) {
			typeLineIdx = cursor;
			break;
		}
		break;
	}

	if (leadingAcc.length === 0 || typeLineIdx === -1) {
		return src;
	}

	const typeLine = lines[typeLineIdx];
	const remaining = lines.slice(typeLineIdx + 1);
	const rebuilt = [
		...frontmatter.held,
		...preamble.held,
		typeLine,
		...leadingAcc,
		...betweenLines,
		...remaining,
	];
	return rebuilt.join(eol);
}

/**
 * Mermaid's SVG for a document diagram, through the viewer's sanitize config with the svg profile.
 * Mermaid's own pass (DOMPurify defaults) keeps a label's form controls, which the viewer config drops.
 */
function getDiagramMarkupCD(svg) {
	return window.DOMPurify.sanitize(svg, {
		...window.UI.SANITIZE_CONFIG,
		WHOLE_DOCUMENT: false,
		USE_PROFILES: { html: true, svg: true, svgFilters: true },
		// mermaid.core → DOMPURIFY_TAGS / DOMPURIFY_ATTR: html labels sit in a foreignObject
		ADD_TAGS: ["foreignobject"],
		ADD_ATTR: ["dominant-baseline"],
		HTML_INTEGRATION_POINTS: { foreignobject: true },
	});
}

function ViewerBodyCD({ state, onRetry }) {
	// Mermaid post-render hook — right after htmlToReactCD commits the React tree to the host DOM, converts <pre class="mermaid"> text to SVG.
	//   · Why: htmlToReactCD only passes className through → the <pre> body mounts as text → JS conversion needed
	//   · scope: limited to bodyContainerRef.current (avoids colliding with architecture.jsx's .arch-mermaid-canvas)
	//   · in-place edit safe: when content_hash changes React reuses the same <pre> DOM → effect reruns with the new textContent
	//   · Avoids mermaid.run({nodes}): its internal entityDecode relies on the global escape() → this page's escape shim (babel-standalone etc.) fails to decode &gt; → --&gt; Lexical error · workaround = pass textContent (browser-native decode) directly to mermaid.render(id, src) (mirrors the architecture.jsx pattern)
	//   · failure isolation: render promise reject → console.warn only, prevents crashing the whole viewer
	//   · race-safety: prevents an in-flight Promise from injecting SVG into stale nodes during a doc switch (cancelled flag · cleanup function)
	//   · deps: status + doc.id + content_hash — guarantees reruns for both doc switches and in-place edits
	const bodyContainerRef = useRefCD(null);
	useEffectCD(() => {
		if (state.status !== "ready") return;
		if (!window.mermaid || typeof window.mermaid.render !== "function") return;
		const container = bodyContainerRef.current;
		if (!container) return;
		const nodes = Array.from(
			container.querySelectorAll(MERMAID_NODE_SELECTOR_CD),
		);
		if (nodes.length === 0) return;
		let cancelled = false;
		// ELK layout readiness (public/mermaid-elk-loader.js) — the vendor bundle first arrives when a document that actually
		// has a diagram is opened. Thanks to the early return above on 0 nodes, documents without diagrams
		// never request the 5 MB, and this document's second diagram receives the remembered promise as is.
		// Drawing without waiting means it isn't registered yet, so layout:'elk' silently falls back to dagre.
		const elkReady = window.ensureElkLayout ? window.ensureElkLayout() : Promise.resolve();
		nodes.forEach((n, i) => {
			// detectType fix: if an acc directive sits above the type line, normalization moves the type line to the first line (mermaid-normalize.ts SYNC).
			const source = normalizeMermaidSource(n.textContent);
			const id = `cd-mermaid-${state.data?.id || "x"}-${i}`;
			elkReady
				.then(() => window.mermaid.render(id, source))
				.then(({ svg, bindFunctions }) => {
					if (cancelled) return;
					// SECURITY: the source is agent-written text → mermaid's SVG passes the viewer's sanitize config before it mounts
					n.innerHTML = getDiagramMarkupCD(svg);
					if (typeof bindFunctions === "function") bindFunctions(n);
				})
				.catch((err) => {
					if (cancelled) return;
					console.warn("[clauded-docs] mermaid.render failed:", err);
				});
		});
		return () => {
			cancelled = true;
		};
	}, [state.status, state.data?.id, state.data?.content_hash]);

	// highlight.js post-render hook — right after renderCodeFormatCD commits the React tree, syntax-highlights yaml/json code nodes.
	//   · scope: limited to bodyContainerRef.current (doesn't affect code blocks on other screens)
	//   · in-place edit safe: when content_hash changes React reuses the same <code> DOM — force-clear data-highlighted, then rerun (same as the mermaid pattern)
	//   · txt has no language class, so hljs.highlightElement skips auto-detect — noop (safe)
	//   · failure isolation: hljs.highlightElement throw → console.warn only, prevents crashing the whole viewer
	//   · deps: status + doc.id + content_hash + format — guarantees reruns for doc switches, in-place edits and format switches
	useEffectCD(() => {
		if (state.status !== "ready") return;
		if (!window.hljs || typeof window.hljs.highlightElement !== "function")
			return;
		const container = bodyContainerRef.current;
		if (!container) return;
		const nodes = Array.from(container.querySelectorAll("code[data-format]"));
		if (nodes.length === 0) return;
		nodes.forEach((n) => {
			n.removeAttribute("data-highlighted");
			try {
				window.hljs.highlightElement(n);
			} catch (err) {
				console.warn("[clauded-docs] hljs.highlightElement failed:", err);
			}
		});
	}, [
		state.status,
		state.data?.id,
		state.data?.content_hash,
		state.data?.format,
	]);

	if (state.status === "idle") {
		return <window.UI.EmptyState message="Select a document from the list" />;
	}
	if (state.status === "loading") {
		return <window.UI.LoadingPlaceholder label="the document" minHeight={260} className="p-card-pad" />;
	}
	if (state.status === "error") {
		return <window.UI.RegionUnavailable source="this document" error={state.error} onRetry={onRetry} className="p-card-pad" />;
	}

	// Body render — branches (MD primary + 4-format code viewer):
	//   · Code format (agent-only — format ∈ {yaml, json, txt}) → renderCodeFormatCD (<pre><code> + follow-up hljs hook)
	//   · HTML primary (report/plan/structure — html_path .html) → straight into htmlToReactCD
	//   · MD primary (format=md or html_path .md) → renderMarkdownCD (frontmatter strip + marked.parse + htmlToReactCD chain)
	//   · Both MD / HTML primary go through DOMPurify + DOMParser + React tree (consistent defense-in-depth)
	//   · Code formats pass the body as a React text child — no sanitize path needed (raw HTML surface 0)
	//   · throw / null → ErrorBanner fail-safe — no silent fallback
	const doc = state.data;
	const isCodeFormat = isCodeFormatDocCD(doc);
	const isMdPrimary = !isCodeFormat && isMdPrimaryDocCD(doc);
	let rendered = null;
	let renderError = null;
	try {
		if (isCodeFormat) {
			rendered = renderCodeFormatCD(doc.body, doc.format, DOC_BODY_SCOPE_CD);
		} else if (isMdPrimary) {
			rendered = renderMarkdownCD(doc.body, DOC_BODY_SCOPE_CD, doc.title);
		} else {
			rendered = htmlToReactCD(doc.body, DOC_BODY_SCOPE_CD);
		}
	} catch (err) {
		renderError = err && err.message ? err.message : String(err);
	}
	if (renderError || rendered == null) {
		return (
			<div className="p-card-pad">
				<ErrorBannerCD
					title="Couldn't render the document body"
					detail={
						renderError ||
						"DOMPurify or DOMParser unavailable — refresh the page and try again"
					}
				/>
			</div>
		);
	}

	// Lift the body tag's className/style to the container → utilities like bg-zinc-950 apply directly to the container.
	const bodyClass = rendered.className
		? `${DOC_BODY_SCOPE_CD} ${rendered.className}`
		: DOC_BODY_SCOPE_CD;
	return (
		<div className="doc-fs-body-wrap p-page">
			<div className="doc-fs-body-inner mx-auto">
				<div
					ref={bodyContainerRef}
					lang={DOC_BODY_LANG_CD}
					className={bodyClass}
					style={rendered.style || undefined}
					aria-label={`${doc.title} — document body`}
				>
					{rendered.children}
				</div>
			</div>
		</div>
	);
}

function DocMetaPanelCD({
	doc,
	pendingDelete,
	onDelete,
	onPickStage,
	togglingIds,
	optimisticStatusOverrides,
	onNavigate,
}) {
	const { Badge, Stack } = window.UI;
	return (
		<Stack gap="block">
			<Stack gap="list">
				{/* ID = a meta item on par with AUTHOR/CREATED → carried by the label row, not the badge row. */}
				<div className="doc-meta-row grid gap-x-label-inline fs-meta">
					<span className="doc-meta-label text-faint">ID</span>
					<window.UI.MachineString className="doc-meta-value text-ink break-words">#{doc.id}</window.UI.MachineString>
				</div>
				<div className="doc-meta-row grid gap-x-label-inline fs-meta">
					<span className="doc-meta-label text-faint">Author</span>
					<window.UI.AgentName name={doc.author} className="doc-meta-value text-ink break-words" />
				</div>
				<div className="doc-meta-row grid gap-x-label-inline fs-meta">
					<span className="doc-meta-label text-faint">Created</span>
					<span className="doc-meta-value text-ink break-words tabular-nums">
						{formatDateTimeCD(doc.created_at)}
					</span>
				</div>
				{/* Lineage is always-visible text — separate from the history you have to expand. */}
				<div className="doc-meta-row grid gap-x-label-inline fs-meta">
					<span className="doc-meta-label text-faint">Lineage</span>
					<span className="doc-meta-value text-ink break-words">
						{doc.supersedes_id != null ? `rev of #${doc.supersedes_id}` : "chain root"}
						{doc.superseded_by_id != null
							? ` · superseded by #${doc.superseded_by_id}`
							: ""}
					</span>
				</div>
				{/* an unrecorded actor is left out, never printed as "unknown" */}
				{doc.last_status_model && (
					<div className="doc-meta-row grid gap-x-label-inline fs-meta">
						<span className="doc-meta-label text-faint">Last action</span>
						<span className="doc-meta-value text-ink break-words">{formatActorCD(doc.last_status_model)}</span>
					</div>
				)}
			</Stack>
			<div className="flex items-center gap-control flex-wrap">
				{/* onPickStage absent → status only · cachedRow=doc → the viewer cache skips the GET */}
				<DocStageCD
					docTitle={doc.title}
					docStatus={optimisticStatusOverrides?.get(doc.id) ?? doc.doc_status}
					onPickStage={
						typeof onPickStage === "function"
							? (stage) => onPickStage(doc.id, stage, doc)
							: undefined
					}
					isChanging={togglingIds?.has(doc.id) ?? false}
				/>
				{/* format = descriptive attribute → neutral metadata pill.
				    · Unspecified formats render no badge (avoids false claims). */}
				{DOC_FORMAT_BADGE_CD[doc.format] && (
					<Badge role="metadata">{doc.format}</Badge>
				)}
			</div>
			{/* supersedes chain predecessor.
			    · when supersedes_id != null, single predecessor fetch + surfaced in a meta drawer section
			    · the successor is handled by the ViewerPanelCD top banner (superseded_by_id) — bidirectional 1-hop navigation (F34) */}
			{doc.supersedes_id != null && (
				<PredecessorPanelCD
					predecessorId={doc.supersedes_id}
					currentDoc={doc}
					onNavigate={onNavigate}
				/>
			)}
			{typeof onDelete === "function" && (
				<DocDeleteButtonCD docId={doc.id} pendingDelete={pendingDelete} onDelete={onDelete} />
			)}
		</Stack>
	);
}

// Destructive action kept apart from Download/Close — labelled, 2-step confirm.
//   · armed state = glyph swap + danger class, so severity never rides on colour alone
function DocDeleteButtonCD({ docId, pendingDelete, onDelete }) {
	const { Icon } = window.UI;
	const isPending = Boolean(pendingDelete) && pendingDelete.id === docId;
	return (
		<div className="doc-meta-danger">
			<button
				type="button"
				className={`btn sm ${isPending ? "danger" : "ghost"}`}
				onClick={() => onDelete(docId)}>
				<Icon name={isPending ? "triangle-alert" : "trash"} size={14} />
				{isPending ? "Confirm delete" : "Delete document"}
			</button>
		</div>
	);
}

// Stage status — glyph + word, no container; the stage change rides the shared row-action menu.
//   · every stage reads in the neutral tone (39578 §E): the terminal stage takes a check, the rest an open circle.
//   · the rank lives in the accessible name, so the word never carries "N of 5" on screen.
//   · a token no stage covers renders as unavailable — distinct from a stage and from empty.
//   · onPickStage absent → status only · a pick while changing is dropped (duplicate PUT guard).
function DocStageCD({
	docStatus,
	docTitle,
	onPickStage,
	isChanging = false,
	note,
	isRowControl = false,
}) {
	const { Icon, RowActions } = window.UI;
	const entry = stageEntryCD(docStatus);

	if (!entry) {
		return (
			<span
				className="fs-meta text-faint"
				title={`Stage unavailable — stored '${docStatus ?? "none"}'`}>
				stage unavailable
			</span>
		);
	}

	// note → tooltip + sr-only only, never a second line, so the row keeps its 40
	const rankText = [`stage ${stageRankCD(entry.value)} of ${DOC_STAGES_CD.length}`, note].filter(Boolean).join(", ");
	const status = (
		<span className="doc-stage inline-flex items-center gap-label-inline min-w-0 font-sans" title={`${entry.label} — ${rankText}`}>
			<Icon name={entry.value === TERMINAL_STAGE_CD ? "check" : "circle"} size={12} className="doc-stage-glyph flex-none text-dim" />
			<span className="doc-stage-label">{isChanging ? "Changing…" : entry.label}</span>
			<span className="sr-only"> — {rankText}</span>
		</span>
	);

	if (typeof onPickStage !== "function") return status;

	// action items, not a radio set: the shared row menu is action-only, and the current stage reads beside it
	const items = DOC_STAGES_CD.filter((stage) => stage.value !== entry.value).map((stage) => ({
		key: stage.value,
		label: `Move to ${stage.label}`,
	}));
	return (
		<span className="doc-stage-cell inline-grid items-center gap-x-label-inline">
			{status}
			<RowActions
				label={`Change stage of ${docTitle}`}
				items={items}
				isRowControl={isRowControl}
				onPick={(stage) => {
					if (!isChanging) onPickStage(stage);
				}}
			/>
		</span>
	);
}

// trailing context-window tag ("[1m]") → not part of the model name, so both spellings read alike
const MODEL_CONTEXT_TAG_CD = /\[[^\]]*\]$/;

// last-status-model → the Status cell tooltip and the viewer rail. The operator's own action is a reserved literal
// and reads as such; a model id renders through its display name. An unknown actor renders nowhere.
function formatActorCD(model) {
	return model === OPERATOR_ACTOR_CD ? "operator" : window.UI.getDisplayName("model", String(model).replace(MODEL_CONTEXT_TAG_CD, ""));
}

// version-history (supersede chain) section — collapsible <details>, collapsed by default (T-DOC-3).
//   · Current revision emphasized (--ink) + predecessor dimmed via .acked (opacity 0.5) → visually distinguishes which one is latest.
//   · predecessor fetch + 1-hop navigation (F34) — reuses GET /api/clauded-docs/:id (server route unchanged).
//   · AbortController makes predecessor switches race-safe · fetch failure (404 etc.) → warning shown (no silent fallback).
//   · onNavigate(setSelectedId) = open the predecessor — the successor direction is handled by the ViewerPanelCD top banner.
function PredecessorPanelCD({ predecessorId, currentDoc, onNavigate }) {
	const [predState, setPredState] = useStateCD({
		status: "loading",
		data: null,
		error: null,
	});

	useEffectCD(() => {
		const ctrl = new AbortController();
		setPredState({ status: "loading", data: null, error: null });
		fetchJsonCD(
			`/api/clauded-docs/${encodeURIComponent(predecessorId)}`,
			ctrl.signal,
		)
			.then((data) => {
				if (ctrl.signal.aborted) return;
				setPredState({ status: "ready", data, error: null });
			})
			.catch((err) => {
				if (err && err.name === "AbortError") return;
				setPredState({
					status: "error",
					data: null,
					error: err?.message || String(err),
				});
			});
		return () => ctrl.abort();
	}, [predecessorId]);

	return (
		<details className="doc-version-history">
			<summary className="group disclosure fs-meta">
				<window.UI.DisclosureChevron />
				<span>Version history</span>
			</summary>
			<div className="mt-label flex flex-col gap-list">
				{/* Current revision — emphasized (--ink) · acked not applied. */}
				<div className="doc-revision-current">
					<span
						className="fs-meta text-ink"
					>
						Current revision
					</span>
				</div>
				{/* predecessor — .acked (opacity 0.5) dim. */}
				{predState.status === "loading" && (
					<window.UI.LoadingPlaceholder label="the previous revision" />
				)}
				{predState.status === "error" && (
					<div
						className="fs-meta doc-inline-alert inline-flex items-center gap-label-inline text-ink"
						role="alert"
					>
						<ToneGlyphCD tone="warn" />
						<span>
							Couldn't load previous revision #{predecessorId} —{" "}
							{predState.error}
						</span>
					</div>
				)}
				{predState.status === "ready" && predState.data && (
					<div className="doc-revision-predecessor text-faint flex flex-col gap-stack">
						<div className="flex items-center gap-control flex-wrap">
							<window.UI.MachineString className="fs-meta text-dim">
								#{predState.data.id}
							</window.UI.MachineString>
							<span
								className="fs-meta text-faint"
							>
								Previous
							</span>
							{typeof onNavigate === "function" && (
								<button
									type="button"
									className="btn ghost sm"
									onClick={() => onNavigate(predecessorId)}
									aria-label={`View previous revision #${predecessorId}`}
								>
									View previous →
								</button>
							)}
						</div>
						<div
							className="fs-body mt-stack text-ink break-words"
						>
							{predState.data.title}
						</div>
						<div
							className="fs-meta tabular-nums text-faint"
						>
							{formatDateTimeCD(predState.data.created_at)} ·{" "}
							<window.UI.AgentName name={predState.data.author} />
						</div>
					</div>
				)}
			</div>
		</details>
	);
}

function ErrorBannerCD({ title, detail, onRetry }) {
	const { AlertCard, Icon } = window.UI;
	const retry = onRetry && (
		<button type="button" className="btn sm" onClick={onRetry}>
			<Icon name="refresh" size={12} />
			Retry
		</button>
	);
	return <AlertCard tone="crit" surface="inset" title={title} body={detail} actions={retry || undefined} />;
}

// asOf advances on successful list reads only · the region carries busy and failed → stamp never reads Fresh mid-read
function getFreshnessInputCD(asOf, listState) {
	return { at: asOf, regions: [listState] };
}

// spec §5 empty states — empty corpus → first use in every view, nothing to narrow · applied (isFilterAppliedCD) → no-results + echo + the bar's reset · entry view → a pointer to Show All while other stages hold documents
//   docStatus is ignored while searching → never echoed as applied
function DocEmptyStateCD({ isSearchMode, groupCounts, inlineFilterProps }) {
	const { EmptyState } = window.UI;
	if (groupCounts?.total === 0 || !isFilterAppliedCD(inlineFilterProps)) {
		const hasDocuments = (groupCounts?.total ?? 0) > 0;
		return hasDocuments ? (
			<EmptyState role="status" message="No open documents" hint="Pick All in Show to list done documents too." />
		) : (
			<EmptyState role="status" message="No documents yet" hint="A report or plan appears here once an agent posts it." />
		);
	}
	const { keyword, docStatusFilter, audienceFilter } = inlineFilterProps;
	const statusLabel = (
		DOC_STATUS_OPTIONS_CD.find((o) => o.value === docStatusFilter) || {}
	).label;
	const audienceLabel = (
		AUDIENCE_OPTIONS_CD.find((o) => o.value === audienceFilter) || {}
	).label;
	const activeFilters = [];
	if (keyword && keyword.trim()) activeFilters.push(`“${keyword.trim()}”`);
	if (docStatusFilter && !isSearchMode) activeFilters.push(`status: ${statusLabel}`);
	if (audienceFilter !== "all") activeFilters.push(`audience: ${audienceLabel}`);

	return <EmptyState role="status" kind="no-results" hint={activeFilters.length > 0 ? `Filters: ${activeFilters.join(" · ")}` : undefined} onReset={() => setDefaultFiltersCD(inlineFilterProps)} />;
}

// audience filter — the server's 2 audience values {exposed, hidden}.
//   · Rows with undefined audience (null) get an explicit 'exposed' default (no silent inference · consistent with the legacy normalize result).
//   · Legacy ops/public/agent-only arrive normalized to exposed/hidden on the server read side.
function buildVisibleRowsCD(rows, audienceFilter) {
	if (!Array.isArray(rows)) return [];
	if (audienceFilter === "all") return rows;
	return rows.filter((row) => {
		const audience = row?.audience ?? "exposed";
		if (audienceFilter === "agent-only") return audience === "hidden";
		return audience === "exposed";
	});
}

// With q use the search endpoint, otherwise the groups endpoint (folder grouping default).
//   · offset argument added (basis for Load More pagination).
//   · The search endpoint doesn't support offset (current scope) — offset ignored on the q branch.
//   · The list mode default switched to /api/clauded-docs/groups.
//     · groups endpoint = folder grouping list (group/page · single + multi-member combined) · supports the doc_status filter
//     · rows endpoint (/api/clauded-docs) is search mode only (FTS results — no group concept)
//     · groups response shape {total, groups, ...} → callers normalize to row-like via normalizeGroupToRowCD
//     · docStatus new param — not sent when the value is '' (all)
// search hits → one row per revision chain: the chain's newest hit, at its best-ranked hit's place
function getCollapsedSearchRowsCD(hits) {
	const chains = new Map();
	for (const hit of hits) {
		const rootId = hit.chain_root_id ?? hit.id;
		const chain = chains.get(rootId);
		if (!chain) {
			chains.set(rootId, { newest: hit, count: 1 });
			continue;
		}
		chain.count += 1;
		if (hit.id > chain.newest.id) chain.newest = hit;
	}
	return Array.from(chains.values(), ({ newest, count }) => ({ ...newest, revision_count: count - 1 }));
}

// `#clauded-docs?doc=<id>` deep link (Queue report cards) → that document opens in the viewer on mount
function getHashDocIdCD() {
	const match = /[?&]doc=(\d+)(?:&|$)/.exec(window.location?.hash ?? "");
	const id = match === null ? 0 : Number(match[1]);
	return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function buildListUrlCD({ q, docStatus, offset = 0 }) {
	const params = new URLSearchParams();
	if (q) {
		params.set("q", q);
		params.set("limit", String(SEARCH_LIMIT_CD));
		return `/api/clauded-docs/search?${params.toString()}`;
	}
	if (docStatus) params.set("doc_status", docStatus);
	params.set("limit", String(LIST_LIMIT_CD));
	if (offset > 0) params.set("offset", String(offset));
	return `/api/clauded-docs/groups?${params.toString()}`;
}

// /api/clauded-docs/groups response group → row-like normalization.
//   · Flattens group.representative_* fields into row.* → reuses DocListCardCD's existing row render code (minimal UI branching)
//   · Keeps member_count → when row.member_count is above 1 the group badge is shown (used by DocListCardCD)
//   · Keeps folder_id → for the fetch helper if an expand UI is added later (out of current scope — single-member groups are 100% of production)
//   · On user click, opens the viewer for representative_id (id = representative_id mapping)
//   · Missing fields (content_hash etc.) are filled in later by the viewer fetch — list rows only surface representative_*
// group identity = folder_id (a new member swaps representative_id) · a doc outside any folder is its own group
function getGroupKeyCD(row) {
	return row.folder_id != null ? `folder:${row.folder_id}` : `doc:${row.id}`;
}

// held rows + page rows not already held — a concurrent insert shifts the offset window and page 2 repeats page 1's tail
// ponytail: a concurrent delete shifts the window back and skips a group, which dedupe cannot recover → keyset cursor + dedupe on /groups
function getMergedGroupRowsCD(heldRows, pageRows) {
	const heldKeys = new Set(heldRows.map(getGroupKeyCD));
	return heldRows.concat(pageRows.filter((row) => !heldKeys.has(getGroupKeyCD(row))));
}

function normalizeGroupToRowCD(group) {
	if (!group || typeof group !== "object") return null;
	return {
		id: group.representative_id,
		title: group.representative_title,
		author: group.representative_author,
		doc_status: group.representative_doc_status,
		// Stage the group row renders = the least-progressed member (not the representative row) + whether members agree.
		group_doc_status: group.group_doc_status,
		group_stage_uniform: group.group_stage_uniform,
		last_status_model: group.representative_last_status_model ?? null,
		audience: group.representative_audience,
		format: group.representative_format,
		created_at: group.representative_created_at,
		folder_id: group.folder_id,
		member_count: group.member_count,
		// Source of the revision-chain glyph — null = chain root (F34).
		supersedes_id:
			typeof group.representative_supersedes_id === "number"
				? group.representative_supersedes_id
				: null,
		// List rows don't hold body / hash / path — filled in by the viewer fetch.
		content_hash: null,
		html_path: null,
		md_copy_path: null,
		last_synced_at: null,
	};
}

// Parse the error envelope → enter describeApiErrorCD's user-facing message mapping.
//   · Server ClaudedDocsErrorBody enum (not_found / invalid_param / hash_conflict etc.) JSON shape → user-friendly message.
//   · JSON parse failure (truncated · non-JSON 500) → shared getFetchError (status + tag-free body, Details only).
//   · AbortError propagates as is from browser fetch — handleErrorCD swallows it (regression guard).
async function fetchJsonCD(url, signal) {
	const res = await fetch(url, {
		signal,
		headers: { Accept: "application/json" },
	});
	if (!res.ok) {
		const fallbackRes = res.clone();
		let payload = null;
		try {
			payload = JSON.parse(await res.text());
		} catch (_e) {
			/* non-JSON body → fallback below */
		}
		if (payload && typeof payload === "object" && payload.error) {
			throw new Error(describeApiErrorCD(payload, res.status));
		}
		throw await window.UI.getFetchError(fallbackRes);
	}
	return res.json();
}

// AbortError means a screen switch / filter change — not a user-visible failure.
function handleErrorCD(err, setter) {
	if (err && err.name === "AbortError") return;
	setter({
		status: "error",
		data: null,
		error: err && err.message ? err.message : String(err),
	});
}

// Backend ClaudedDocsErrorBody enum → user message mapping.
//   · payload.error comes in two forms, a flat string (enum) or a nested object ({code,message,details}) —
//     switching on the object form (HTML validation error) as a string would show [object Object], so code/message are split first.
function describeApiErrorCD(payload, status) {
	if (!payload || typeof payload !== "object") return `HTTP ${status}`;
	const err = payload.error;
	const code = err && typeof err === "object" ? err.code : err;
	const serverMsg = err && typeof err === "object" ? err.message : null;
	switch (code) {
		case "invalid_param":
			return `Invalid parameter (${payload.param})`;
		case "invalid_body":
			return `Invalid input — ${payload.reason || ""}`;
		case "invalid_input":
			return `Invalid input — ${serverMsg || payload.reason || ""}`;
		case "not_found":
			return `Document not found (#${payload.id})`;
		case "audience_invalid":
			return `Invalid audience — ${serverMsg || "not an allowed value"}`;
		case "members_not_found":
			return `Members not found — ${serverMsg || "one or more recipients do not exist"}`;
		case "hash_conflict":
			return "Someone else saved changes first — refresh and try again";
		case "duplicate_content":
			return `Duplicate content — already exists as #${payload.existing_id}`;
		case "conversion_failed":
			return `Conversion failed — ${payload.reason || ""}`;
		case "export_failed":
			return `Export included 0 of ${payload.requested ?? "?"} requested — ${payload.reason || ""}`;
		case "database_unavailable":
			return "Database connection failed";
		case "filesystem_unavailable":
			return `File system error — ${payload.reason || ""}`;
		default:
			// nested validation error (placeholder_residue etc.) → show the server message first, code secondary.
			if (serverMsg) return `HTTP ${status} — ${serverMsg}`;
			return `HTTP ${status} — ${code || "unknown"}`;
	}
}

// Delegates to the shared formatInt (ui.jsx SoT) — local reimplementation removed
const formatIntCD = window.UI.formatInt;

// Every displayed time such as created_at = a real-UTC instant from the server's .toISOString()
// → delegated to a fixed-KST formatter instead of browser-local getHours/getDate (user instruction: show times explicitly in KST).
const formatDateCD = window.UI.formatKstDate;
const formatDateTimeCD = window.UI.formatKstDateTime;

// Converts ts_headline 'StartSel=<mark>, StopSel=</mark>' output into React nodes.
// Whitelist: only the single <mark> tag — no raw HTML (XSS defense).
function parseSnippetCD(snippet) {
	if (!snippet) return null;
	const text = String(snippet);
	const matches = Array.from(text.matchAll(/<mark>([\s\S]*?)<\/mark>/g));
	const out = [];
	let cursor = 0;
	let key = 0;
	for (const m of matches) {
		if (m.index > cursor) out.push(text.slice(cursor, m.index));
		out.push(<mark key={`m${key++}`} className="font-medium">{m[1]}</mark>);
		cursor = m.index + m[0].length;
	}
	if (cursor < text.length) out.push(text.slice(cursor));
	return out;
}

// ts_headline fragments carry raw markdown and often open on the title → plain words, title echo dropped.
function getSnippetTextCD(snippet, title) {
	const flat = String(snippet ?? "")
		.replaceAll("<mark>", "\u0001")
		.replaceAll("</mark>", "\u0002")
		.replace(/\]\([^)]*\)/g, " ")
		.replace(/<[^>]*>|[#*`|>[\]~<]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return dropTitleEchoCD(flat, String(title ?? "").trim())
		.replaceAll("\u0001", "<mark>")
		.replaceAll("\u0002", "</mark>");
}

// Highlight markers are skipped when matching the title; a highlight cut open by the drop is reopened.
function dropTitleEchoCD(flat, title) {
	const bare = flat.replace(/[\u0001\u0002]/g, "");
	let cut = 0;
	if (title && bare.toLowerCase().startsWith(title.toLowerCase())) {
		for (let seen = 0; cut < flat.length && seen < title.length; cut++) {
			if (flat[cut] !== "\u0001" && flat[cut] !== "\u0002") seen++;
		}
		while (flat[cut] === "\u0002") cut++;
	}
	const head = flat.slice(0, cut);
	const isMarkOpen = head.lastIndexOf("\u0001") > head.lastIndexOf("\u0002");
	const rest = (isMarkOpen ? "\u0001" : "") + flat.slice(cut);
	return rest.replace(/^(\u0001?)[^\p{L}\p{N}\u0001]+/u, "$1");
}

// Audience every row shares · null = mixed or no rows.
function getCommonAudienceCD(rows) {
	if (rows.length === 0) return null;
	const first = rows[0].audience;
	return rows.every((row) => row.audience === first) ? first : null;
}

// true = the row prints a tag chip the shared values do not already say.
function hasOwnTagCD(row, commonFormat, commonAudience) {
	const isOwnAudience = row.audience === "hidden" && commonAudience !== "hidden";
	const isOwnFormat = Boolean(DOC_FORMAT_BADGE_CD[row.format]) && row.format !== commonFormat;
	return isOwnAudience || isOwnFormat;
}

// Majority format of the rendered page → said once beside the count; cells keep only the exceptions.
function getCommonFormatCD(rows) {
	const counts = new Map();
	for (const row of rows) counts.set(row.format, (counts.get(row.format) || 0) + 1);
	for (const [format, count] of counts) {
		if (DOC_FORMAT_BADGE_CD[format] && count * 2 > rows.length) return format;
	}
	return null;
}

// One Tab stop in the ledger → last-focused row, else the open document, else the first row.
function getRovingIdCD(rowIds, focusId, selectedId) {
	if (rowIds.includes(focusId)) return focusId;
	if (rowIds.includes(selectedId)) return selectedId;
	return rowIds[0] ?? null;
}

// Up/Down/Home/End walk the ledger rows; Right enters a row's controls, Left past the first or Escape returns to the row.
function moveRowFocusCD(e) {
	const row = e.target.closest("tr.doc-row");
	if (!row) return;
	const controls = Array.from(row.querySelectorAll("[data-row-control]"));
	const controlIndex = controls.indexOf(e.target);
	if (e.target !== row && controlIndex < 0) return;
	const rows = Array.from(e.currentTarget.querySelectorAll("tr.doc-row"));
	const action = window.UI.getRowKeyAction({
		key: e.key,
		rowIndex: rows.indexOf(row),
		rowCount: rows.length,
		controlIndex: controlIndex < 0 ? null : controlIndex,
		controlCount: controls.length,
	});
	if (!action || action.activate) return;
	e.preventDefault();
	(action.focus === "row" ? rows[action.index] : controls[action.index]).focus();
}

// R6 body render helpers — DOMPurify + DOMParser + React tree.
//   · Why the iframe srcdoc + sandbox path was dropped — when the Tailwind CDN JIT is blocked, utility classes silently no-op.
//   · Body HTML → React tree → the host context's Tailwind JIT scans className → CSS generated normally.
//   · Layer 2 (client re-sanitize after server sanitize) — defense-in-depth.

// MD primary detection — based on format/html_path (format is the single signal).
//   · short-circuit — format ∈ {yaml, json, txt} is delegated to the code viewer branch (isCodeFormatDocCD below).
//   · html_path ending in .md → MD primary (the server stores a .md file · format=md primary signal).
//   · Everything else stays HTML primary (htmlToReactCD path).
function isMdPrimaryDocCD(doc) {
	if (!doc) return false;
	if (doc.format === "yaml" || doc.format === "json" || doc.format === "txt")
		return false;
	if (doc.format === "md") return true;
	if (typeof doc.html_path === "string" && /\.md$/i.test(doc.html_path))
		return true;
	return false;
}

// code viewer branch detection — format ∈ {yaml, json, txt}.
//   · Trusts the doc.format field of the server response envelope (GetClaudedDocResponse · routes/clauded-docs.ts L770-802)
//   · yaml/json → highlight.js syntax highlighting (CDN loaded · ViewerBodyCD post-render hook)
//   · txt → plain monospace (no highlight · no language class)
function isCodeFormatDocCD(doc) {
	if (!doc) return false;
	return doc.format === "yaml" || doc.format === "json" || doc.format === "txt";
}

// code viewer renderer — mounts yaml/json/txt bodies as <pre><code class="language-{format}">.
//   · Matches the htmlToReactCD return shape — { className, style, children } → callers lift it to the container
//   · Body passed as a React text child — keeps the XSS defense layer (raw HTML path 0)
//   · txt gets no language class → highlight.js skips auto-detect (plain monospace output)
//   · data-format attribute → the post-render hook identifies nodes via querySelectorAll
//   · body className 'bg-zinc-950 text-zinc-300 antialiased' = matches the dark base (visually consistent with HTML/MD primary)
function renderCodeFormatCD(body, format, _scopeClass) {
	const text =
		typeof body === "string" ? body : String(body == null ? "" : body);
	const langClass = format === "txt" ? "" : `language-${format}`;
	return {
		className: "bg-zinc-950 text-zinc-300 antialiased",
		style: null,
		children: [
			React.createElement(
				"pre",
				{ key: "code-pre", className: "doc-code-pre" },
				React.createElement(
					"code",
					{ key: "code", className: langClass, "data-format": format },
					text,
				),
			),
		],
	};
}

// YAML frontmatter strip — on a `---\n...\n---\n` match (leading + trailing fence), keep only the body.
//   · No strip if the body doesn't start with '---\n' (or '---\r\n')
//   · No strip if the closing fence isn't found (defensive — render everything as MD)
//   · glass-atrium-intel-reporter metadata such as audience / agent / tokens_estimate must not be shown to users
function stripYamlFrontmatterCD(md) {
	if (typeof md !== "string" || md.length === 0) return "";
	const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
	if (!m) return md;
	return md.slice(m[0].length);
}

// A leading h1 repeating the viewer title is dropped — the dialog heading already says it.
function dropTitleHeadingCD(md, title) {
	const heading = md.match(/^#[ \t]+(.*?)[ \t#]*(?:\r?\n|$)/);
	const expected = String(title ?? "").trim().toLowerCase();
	if (!heading || !expected || heading[1].trim().toLowerCase() !== expected) return md;
	return md.slice(heading[0].length).replace(/^\s+/, "");
}

// After MD → HTML conversion, inject Tailwind utility classes matching the dark base default.
//   · marked.parse output is plain HTML (h1/h2/p/ul/ol/li/code/pre/table/blockquote/hr/a/strong/em) — no classes
//   · The host Tailwind CDN JIT scans className → generates utility CSS dynamically (same mechanism as HTML primary)
//   · Visual consistency — same zinc dark hue / hierarchy as HTML primary doc bodies (h1 >> h2 > h3 > body)
//   · Simple regex replacement — marked output is well-formed (closing tags predictable); the following DOMPurify pass is the safety net
function injectMdTypographyClassesCD(html) {
	if (typeof html !== "string" || html.length === 0) return "";
	// class="..." form — matches opening tags only (closing </tag> unaffected). marked's default output has no existing attrs here (marked doesn't auto-assign heading ids — no separate slugger used).
	// marked v13 default injects no anchor ids — zero risk of heading id collisions.
	return (
		html
			// ``` mermaid fence → diagram container. marked emits every fenced code block as
			// <pre><code class="language-xxx">, so mermaid also ends up as a code block —
			// when the render effect below scans with MERMAID_NODE_SELECTOR_CD it finds 0 and the block silently stays code.
			// Here it is turned into the shape the render effect knows (pre.mermaid) to put it on that path.
			//   · Why it is first in the chain — the following /<pre>/g replacement only matches opening tags
			//     without attributes, so this node, which already has a class, doesn't get the dark code-block utilities.
			//   · doc-diagram-body = the default of the 3 width presets (body width · wide · full width).
			//   · The captured body is left as marked escaped it — it must remain the node's textContent so that
			//     the render effect (browser-native decode) reads the original source. Decoding it here would
			//     reinterpret &gt; as tag boundaries and break the source.
			.replace(
				/<pre><code class="language-mermaid">([\s\S]*?)<\/code><\/pre>/g,
				'<pre class="mermaid doc-diagram-body">$1</pre>',
			)
			// the viewer title is the dialog's h2 → a body h1 renders as h2 with the h1 look (no inverted outline)
			.replace(
				/<h1>/g,
				'<h2 class="text-2xl font-bold text-zinc-100 mt-8 mb-4">',
			)
			.replace(/<\/h1>/g, "</h2>")
			.replace(
				/<h2>/g,
				'<h2 class="text-xl font-semibold text-zinc-200 mt-6 mb-3">',
			)
			.replace(
				/<h3>/g,
				'<h3 class="text-lg font-semibold text-zinc-200 mt-4 mb-2">',
			)
			.replace(
				/<h4>/g,
				'<h4 class="text-base font-semibold text-zinc-200 mt-3 mb-2">',
			)
			.replace(
				/<h5>/g,
				'<h5 class="text-sm font-semibold text-zinc-200 mt-2 mb-1">',
			)
			.replace(
				/<h6>/g,
				'<h6 class="text-sm font-semibold text-zinc-300 mt-2 mb-1">',
			)
			.replace(/<p>/g, '<p class="text-zinc-400 leading-[1.75] mb-4">')
			.replace(
				/<ul>/g,
				'<ul class="text-zinc-400 list-disc pl-6 mb-4 space-y-1">',
			)
			.replace(
				/<ol>/g,
				'<ol class="text-zinc-400 list-decimal pl-6 mb-4 space-y-1">',
			)
			.replace(/<li>/g, '<li class="text-zinc-400">')
			.replace(
				/<pre>/g,
				'<pre class="bg-zinc-900 border border-zinc-800 rounded p-3 overflow-x-auto mb-4 text-sm">',
			)
			.replace(
				/<code>/g,
				'<code class="bg-zinc-900 text-zinc-300 px-1 rounded text-sm font-mono">',
			)
			.replace(/<table>/g, '<table class="border-collapse w-full mb-4">')
			.replace(/<thead>/g, '<thead class="bg-zinc-900">')
			.replace(
				/<th>/g,
				'<th class="text-left p-2 border border-zinc-800 text-zinc-200 font-semibold">',
			)
			.replace(
				/<td>/g,
				'<td class="text-left p-2 border border-zinc-800 text-zinc-400">',
			)
			.replace(
				/<blockquote>/g,
				'<blockquote class="border-l-4 border-zinc-700 pl-4 italic text-zinc-400 mb-4">',
			)
			.replace(/<hr>/g, '<hr class="border-zinc-800 my-6">')
			.replace(/<hr\/>/g, '<hr class="border-zinc-800 my-6"/>')
			.replace(/<strong>/g, '<strong class="text-zinc-200 font-semibold">')
			.replace(/<em>/g, '<em class="text-zinc-300 italic">')
			// <a href="..."> — keep the href attr + add className. R6 anchor onClick / external rel are handled by htmlToReactCD.
			.replace(
				/<a(\s+href="[^"]*")>/g,
				'<a$1 class="text-blue-400 hover:text-blue-300 underline">',
			)
			// <pre><code class="language-xxx"> — marked code fence output. Remove the inner code's bg/padding (pre already has a dark background).
			// marked v13 default gives fenced code a 'language-xxx' class (highlight library hook). Avoid bg clash — code's bg-zinc-900 px-1 rounded is visual noise inside pre.
			// Simple handling: on a <pre><code match, drop code's inline bg classes (keep only text classes).
			.replace(
				/<pre class="([^"]*)"><code class="bg-zinc-900 text-zinc-300 px-1 rounded text-sm font-mono">/g,
				'<pre class="$1"><code class="text-zinc-300 text-sm font-mono">',
			)
			.replace(
				/<pre class="([^"]*)"><code class="bg-zinc-900 text-zinc-300 px-1 rounded text-sm font-mono ([^"]*)">/g,
				'<pre class="$1"><code class="text-zinc-300 text-sm font-mono $2">',
			)
	);
}

// MD body → React tree.
//   1. Check window.marked is available (CDN failure → throw → caller's ErrorBanner)
//   2. YAML frontmatter strip (hides audience / agent / tokens_estimate)
//   3. marked.parse — GFM on (tables / fenced code / autolinks) · breaks=false (single newlines don't become <br> — Korean prose semantic newlines)
//   4. Inject dark base default Tailwind utility classes
//   5. Wrap in <body> so htmlToReactCD lifts the body className to the container → bg-zinc-950 applies
//   6. htmlToReactCD chain — DOMPurify sanitize → DOMParser → React.createElement (reuses the defense layers)
function renderMarkdownCD(mdBody, scopeClass, title) {
	if (
		typeof window === "undefined" ||
		!window.marked ||
		typeof window.marked.parse !== "function"
	) {
		throw new Error("marked library unavailable");
	}
	const stripped = dropTitleHeadingCD(stripYamlFrontmatterCD(String(mdBody || "")), title);
	// gfm=true → tables / strikethrough / autolink on. breaks=false → keeps Korean prose semantic newlines.
	// marked's default allows inline raw HTML pass-through — DOMPurify backstops it with the following sanitize.
	const rawHtml = window.marked.parse(stripped, { gfm: true, breaks: false });
	if (typeof rawHtml !== "string") {
		throw new Error("marked.parse returned non-string");
	}
	const classed = injectMdTypographyClassesCD(rawHtml);
	// body wrapper — htmlToReactCD lifts the body className to the container (same mechanism as HTML primary).
	// bg-zinc-950 text-zinc-300 antialiased = dark base default (user directive + toned down for AA contrast).
	const wrapped = `<body class="bg-zinc-950 text-zinc-300 antialiased"><article>${classed}</article></body>`;
	return htmlToReactCD(wrapped, scopeClass);
}

// Entry — htmlToReactCD(htmlString, scopeClass)
//   Returns:
//     · success: { className: string, style: object|null, children: ReactNode[] }
//     · DOMPurify/DOMParser missing or throw: null (caller renders ErrorBanner)
//
// Self-test:
//   In the console run `window.__claudedDocsTest = true; location.reload()` → check the console output right after reload.
//   Test cases: <script> · onerror · javascript: URL · <svg onload> · <style body{}> scoping · Tailwind className · <iframe srcdoc>.

// HTML attribute → React prop mapping (handles only attrs that passed DOMPurify — React receives them after an extra whitelist sanitize).
const HTML_TO_REACT_ATTR_CD = {
	class: "className",
	for: "htmlFor",
	tabindex: "tabIndex",
	autofocus: "autoFocus",
	colspan: "colSpan",
	rowspan: "rowSpan",
	cellpadding: "cellPadding",
	cellspacing: "cellSpacing",
	crossorigin: "crossOrigin",
	srcdoc: "srcDoc",
	spellcheck: "spellCheck",
	contenteditable: "contentEditable",
};

// Body HTML → { className, style, children }.
// Returns a React tree — the caller lifts className/style to the container, then mounts children.
// null on failure — no silent fallback (caller shows ErrorBanner).
function htmlToReactCD(htmlString, scopeClass) {
	if (typeof htmlString !== "string" || htmlString.length === 0) return null;
	const purifier = window.DOMPurify;
	if (!purifier || typeof purifier.sanitize !== "function") return null;
	if (typeof DOMParser === "undefined") return null;

	try {
		const sanitized = purifier.sanitize(htmlString, window.UI.SANITIZE_CONFIG);
		if (typeof sanitized !== "string") return null;
		const dom = new DOMParser().parseFromString(sanitized, "text/html");
		if (!dom || !dom.documentElement) return null;

		// Lift <body>'s className/style to the caller's container → utility classes (bg-zinc-950 etc.) apply.
		const bodyEl = dom.body;
		let liftedClassName = "";
		let liftedStyle = null;
		if (bodyEl) {
			liftedClassName = bodyEl.getAttribute("class") || "";
			const inlineStyle = bodyEl.getAttribute("style");
			if (inlineStyle) liftedStyle = parseInlineStyleCD(inlineStyle);
		}

		// Flatten <head> + <body> children — the html/head/body wrappers themselves are only used as buffers.
		const children = [];
		const headChildren = dom.head ? Array.from(dom.head.childNodes) : [];
		const bodyChildren = bodyEl ? Array.from(bodyEl.childNodes) : [];
		const allNodes = headChildren.concat(bodyChildren);
		for (let i = 0; i < allNodes.length; i++) {
			const converted = convertNodeCD(allNodes[i], scopeClass, `r${i}`);
			if (converted != null) children.push(converted);
		}

		return { className: liftedClassName, style: liftedStyle, children };
	} catch (_e) {
		return null;
	}
}

// Parent tags whose direct text children React rejects — DOM nesting validation rule.
//   · table/thead/tbody/tfoot/tr/colgroup — the table content model doesn't allow whitespace text
//   · optgroup — rejects children other than option
//   · Indentation in the HTML source (`<table>\n  <thead>`) survives DOMParser as text nodes →
//     React emits validateDOMNesting warnings → whitespace-only text children of this set are dropped.
//   · Non-whitespace text is kept — no silent suppression of text the user intended (rare, effectively invalid HTML).
const NO_TEXT_CHILD_PARENTS_CD = new Set([
	"table",
	"thead",
	"tbody",
	"tfoot",
	"tr",
	"colgroup",
	"optgroup",
]);

// DOM node → React node, recursively.
//   - TEXT_NODE → string (React renders it as text) · but whitespace-only text is dropped when the parent is table-family
//   - ELEMENT_NODE → React.createElement
//   - COMMENT/PROCESSING_INSTRUCTION → null
//   - <style> → React <style> element after selector prefix scoping
//   - <script> → null (DOMPurify already removed it; defensive)
function convertNodeCD(node, scopeClass, keyPath) {
	if (!node) return null;
	const TEXT = 3,
		ELEMENT = 1;

	if (node.nodeType === TEXT) {
		const text = node.textContent;
		// whitespace-only text + table-family parent → drop (avoids validateDOMNesting)
		if (typeof text === "string" && /^\s*$/.test(text)) {
			const parentTag =
				node.parentNode && node.parentNode.tagName
					? node.parentNode.tagName.toLowerCase()
					: "";
			if (NO_TEXT_CHILD_PARENTS_CD.has(parentTag)) return null;
		}
		return text;
	}
	if (node.nodeType !== ELEMENT) return null;

	const tag = (node.tagName || "").toLowerCase();
	if (!tag) return null;
	if (tag === "script") return null;

	// <style> — returned as a React element after selector scoping. CSS string passed as children (not innerHTML).
	if (tag === "style") {
		const css = node.textContent || "";
		const scoped = scopeCssRulesCD(css, scopeClass);
		return React.createElement("style", { key: keyPath }, scoped);
	}

	// Regular element — attribute conversion + recursive children.
	const props = { key: keyPath };
	let hrefValue = null; // for <a> handling — keeps the raw href value
	let targetIsBlank = false; // target="_blank" hygiene flag
	if (node.attributes) {
		for (let i = 0; i < node.attributes.length; i++) {
			const attr = node.attributes[i];
			const name = (attr.name || "").toLowerCase();
			const value = attr.value;

			// Defensive drop of inline event handlers — double guard on top of the DOMPurify FORBID_ATTR whitelist.
			if (name.startsWith("on")) continue;

			// Defensive drop of javascript: URLs — double guard on top of DOMPurify ALLOW_UNKNOWN_PROTOCOLS=false.
			if (
				(name === "href" || name === "src") &&
				typeof value === "string" &&
				/^\s*javascript\s*:/i.test(value)
			) {
				continue;
			}

			// style — converts the CSS string into a React style object.
			if (name === "style") {
				const parsed = parseInlineStyleCD(value);
				if (parsed) props.style = parsed;
				continue;
			}

			// Track <a> href / target — used to decide the later onClick / rel injection.
			if (tag === "a" && name === "href" && typeof value === "string") {
				hrefValue = value;
			}
			if (
				tag === "a" &&
				name === "target" &&
				typeof value === "string" &&
				value.toLowerCase() === "_blank"
			) {
				targetIsBlank = true;
			}

			// React name mapping such as class → className.
			const reactName = HTML_TO_REACT_ATTR_CD[name] || name;
			props[reactName] = value === "" ? true : value;
		}
	}

	// Intercept <a href="#fragment"> clicks — avoids conflicts with the host hash router (app.jsx).
	//   - Cause: clicking a body anchor → the browser changes location.hash → app.jsx's hashchange listener routes the unmatched NAV fragment to the dashboard fallback → the viewer unmounts.
	//   - Fix: only for <a> outside SVG, an onClick performs a scoped scrollIntoView — location.hash / history untouched.
	//   - href attribute kept — compatible with right-click "copy link" / external bookmarks (no safety impact; the hash value itself is a same-origin sub-uri).
	//   - External links (not starting with #) are handled natively — with target="_blank", rel="noopener noreferrer" is added (reverse-tabnabbing guard, core-security.md A05).
	if (tag === "a") {
		if (
			typeof hrefValue === "string" &&
			hrefValue.length > 1 &&
			hrefValue.charAt(0) === "#"
		) {
			const targetId = hrefValue.slice(1);
			props.onClick = function handleAnchorJumpCD(e) {
				e.preventDefault();
				e.stopPropagation();
				const scopeEl =
					e.currentTarget && e.currentTarget.closest
						? e.currentTarget.closest(`.${scopeClass}`)
						: null;
				if (!scopeEl) return;
				let targetEl = null;
				try {
					const selector =
						"#" +
						(typeof window !== "undefined" &&
						window.CSS &&
						typeof window.CSS.escape === "function"
							? window.CSS.escape(targetId)
							: targetId);
					targetEl = scopeEl.querySelector(selector);
				} catch (_err) {
					targetEl = null;
				}
				if (!targetEl) return;
				// Explicit prefers-reduced-motion branch — modern browsers handle auto themselves, but defensive.
				const reduceMotion =
					typeof window !== "undefined" &&
					typeof window.matchMedia === "function" &&
					window.matchMedia("(prefers-reduced-motion: reduce)").matches;
				targetEl.scrollIntoView({
					behavior: reduceMotion ? "auto" : "smooth",
					block: "start",
				});
			};
		} else if (targetIsBlank) {
			// External link + target="_blank" → reverse-tabnabbing guard (window.opener null).
			const existingRel = typeof props.rel === "string" ? props.rel : "";
			const tokens = existingRel.toLowerCase().split(/\s+/).filter(Boolean);
			if (tokens.indexOf("noopener") < 0) tokens.push("noopener");
			if (tokens.indexOf("noreferrer") < 0) tokens.push("noreferrer");
			props.rel = tokens.join(" ");
		}
	}

	// Recursive children — assign a stable key path per sibling (no Math.random).
	const children = [];
	const cnodes = node.childNodes;
	for (let i = 0; i < cnodes.length; i++) {
		const child = convertNodeCD(cnodes[i], scopeClass, `${keyPath}.${i}`);
		if (child != null) children.push(child);
	}

	// void elements (br/hr/img/input etc.) are called without children.
	if (children.length === 0) {
		return React.createElement(tag, props);
	}
	return React.createElement(tag, props, ...children);
}

// CSS 'background-color: red; font-size: 14px' → { backgroundColor: 'red', fontSize: '14px' }.
//   - kebab-case property → camelCase (vendor prefixes like -webkit- → WebkitTransform are handled by React)
//   - strip '!important' tokens (React style objects don't understand important)
//   - CSS variables (--foo) are kept as is (supported in React 18+)
function parseInlineStyleCD(cssText) {
	if (!cssText || typeof cssText !== "string") return null;
	const out = {};
	const decls = cssText.split(";");
	for (let i = 0; i < decls.length; i++) {
		const decl = decls[i].trim();
		if (!decl) continue;
		const idx = decl.indexOf(":");
		if (idx < 0) continue;
		const prop = decl.slice(0, idx).trim();
		let value = decl.slice(idx + 1).trim();
		if (!prop) continue;
		value = value.replace(/\s*!important\s*$/i, "");
		const reactProp = prop.startsWith("--")
			? prop
			: prop.replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
		out[reactProp] = value;
	}
	return Object.keys(out).length > 0 ? out : null;
}

// CSS source → CSS source with selector prefix scoping.
//   - 'body { ... }' → '.${scopeClass} { ... }'
//   - 'p { ... }' → '.${scopeClass} p { ... }'
//   - '@media (...) { p { ... } }' → '@media (...) { .${scopeClass} p { ... } }'
//   - '@keyframes foo { 0% { ... } 100% { ... } }' → inner steps are not prefixed (CSS spec)
//   - '@font-face' / '@import' → not prefixed (kept top-level)
//
// State machine — regex alone can't handle nested braces. Handled safely with a depth-counted scanner.
function scopeCssRulesCD(cssSource, scopeClass) {
	if (!cssSource || typeof cssSource !== "string") return "";
	if (!scopeClass) return cssSource;

	const src = cssSource;
	const len = src.length;
	const scopeSel = `.${scopeClass}`;
	const out = [];
	let i = 0;

	// Top-level tokenizing — by selector list / at-rule / brace block.
	while (i < len) {
		// Skip whitespace / comments.
		while (i < len && /\s/.test(src[i])) {
			out.push(src[i]);
			i++;
		}
		if (i >= len) break;
		if (src[i] === "/" && src[i + 1] === "*") {
			const end = src.indexOf("*/", i + 2);
			const stop = end < 0 ? len : end + 2;
			out.push(src.slice(i, stop));
			i = stop;
			continue;
		}

		if (src[i] === "@") {
			// @-rule — extract the at-keyword. Ignore '{' / ';' inside strings / URLs.
			const start = i;
			while (i < len) {
				const ch = src[i];
				if (ch === '"' || ch === "'") {
					const quote = ch;
					i++;
					while (i < len && src[i] !== quote) {
						if (src[i] === "\\") i++;
						i++;
					}
					if (i < len) i++; // closing quote.
					continue;
				}
				if (ch === "/" && src[i + 1] === "*") {
					const end = src.indexOf("*/", i + 2);
					i = end < 0 ? len : end + 2;
					continue;
				}
				if (ch === "{" || ch === ";") break;
				i++;
			}
			const prelude = src.slice(start, i);
			const atKeyword = (prelude.match(/^@(-\w+-)?[\w-]+/) || [""])[0]
				.toLowerCase()
				.replace(/^@(-\w+-)?/, "@");

			if (i < len && src[i] === ";") {
				// @import / @charset / @namespace — top-level statement, not prefixed.
				out.push(prelude);
				out.push(";");
				i++;
				continue;
			}

			if (i >= len) {
				out.push(prelude);
				break;
			}

			// '{' — block start. Branch by keyword on whether nested rules are inside.
			const nestedRulesInside =
				atKeyword === "@media" ||
				atKeyword === "@supports" ||
				atKeyword === "@container" ||
				atKeyword === "@layer" ||
				atKeyword === "@document" ||
				atKeyword === "@scope";
			const innerStart = i + 1;
			const innerEnd = findMatchingBraceCD(src, i);
			if (innerEnd < 0) {
				// Unmatched brace — safely append the original as is + stop.
				out.push(src.slice(start));
				i = len;
				break;
			}
			out.push(prelude);
			out.push("{");
			const innerCss = src.slice(innerStart, innerEnd);
			if (nestedRulesInside) {
				// @media etc. — recurse into scopeCssRulesCD inside (nested rule prefix).
				out.push(scopeCssRulesCD(innerCss, scopeClass));
			} else {
				// @keyframes / @font-face / @page etc. — no prefix inside (CSS spec).
				out.push(innerCss);
			}
			out.push("}");
			i = innerEnd + 1;
			continue;
		}

		// Regular rule — selector list { declarations }. Ignore '{' inside strings / comments.
		const selStart = i;
		let braceAt = -1;
		while (i < len) {
			const ch = src[i];
			if (ch === '"' || ch === "'") {
				const quote = ch;
				i++;
				while (i < len && src[i] !== quote) {
					if (src[i] === "\\") i++;
					i++;
				}
				if (i < len) i++;
				continue;
			}
			if (ch === "/" && src[i + 1] === "*") {
				const end = src.indexOf("*/", i + 2);
				i = end < 0 ? len : end + 2;
				continue;
			}
			if (ch === "{") {
				braceAt = i;
				break;
			}
			if (ch === "}") break;
			i++;
		}
		if (braceAt < 0) {
			// Selector without a brace — treated as damaged input, appended as is.
			out.push(src.slice(selStart, i));
			continue;
		}

		const selectorList = src.slice(selStart, braceAt);
		const blockEnd = findMatchingBraceCD(src, braceAt);
		if (blockEnd < 0) {
			out.push(src.slice(selStart));
			i = len;
			break;
		}
		const declarations = src.slice(braceAt + 1, blockEnd);

		// Prefix each selector in the list (comma split).
		const prefixed = selectorList
			.split(",")
			.map((sel) => prefixSelectorCD(sel.trim(), scopeSel))
			.filter((s) => s.length > 0)
			.join(", ");

		out.push(prefixed);
		out.push(" { ");
		out.push(declarations);
		out.push(" }");
		i = blockEnd + 1;
	}

	return out.join("");
}

// Single selector → apply the scope prefix.
//   - 'body' / 'html' → scopeSel alone
//   - 'body p' / 'html div.foo' → 'scopeSel p' / 'scopeSel div.foo' (root replaced)
//   - 'p.foo' → 'scopeSel p.foo' (descendant prefix)
//   - ':root' → scopeSel alone (CSS custom prop scope compatible)
//   - empty string / '*' → handled as is.
function prefixSelectorCD(sel, scopeSel) {
	if (!sel) return "";
	const trimmed = sel.trim();
	if (!trimmed) return "";
	if (trimmed === "body" || trimmed === "html" || trimmed === ":root")
		return scopeSel;
	if (/^body\s+/i.test(trimmed)) return scopeSel + trimmed.slice(4);
	if (/^html\s+/i.test(trimmed)) return scopeSel + trimmed.slice(4);
	if (/^:root\s+/i.test(trimmed)) return scopeSel + trimmed.slice(5);
	return `${scopeSel} ${trimmed}`;
}

// '{' position → position of the matching '}'. -1 if unmatched.
//   - braces inside string literals / comments are ignored.
function findMatchingBraceCD(src, openIdx) {
	if (src[openIdx] !== "{") return -1;
	let depth = 0;
	const len = src.length;
	for (let i = openIdx; i < len; i++) {
		const ch = src[i];
		if (ch === "/" && src[i + 1] === "*") {
			const end = src.indexOf("*/", i + 2);
			if (end < 0) return -1;
			i = end + 1;
			continue;
		}
		if (ch === '"' || ch === "'") {
			const quote = ch;
			i++;
			while (i < len && src[i] !== quote) {
				if (src[i] === "\\") i++;
				i++;
			}
			continue;
		}
		if (ch === "{") depth++;
		else if (ch === "}") {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

// Self-test — prints results to the console when window.__claudedDocsTest=true.
// Cases: script · img onerror · javascript: URL · svg onload · style body{} scoping · Tailwind className · iframe srcdoc · DOMPurify missing · anchor onClick injection · external link native + rel · href kept.
function runClaudedDocsViewerTestsCD() {
	const results = [];
	const expect = (name, cond, detail) => {
		results.push({ name, pass: !!cond, detail: detail || "" });
	};
	const before = window.XSS_FIRED;

	// 1. <script>window.XSS_FIRED = true</script>
	{
		delete window.XSS_FIRED;
		const r = htmlToReactCD(
			"<body><p>before</p><script>window.XSS_FIRED = true</script><p>after</p></body>",
			DOC_BODY_SCOPE_CD,
		);
		expect(
			"1. <script> tag stripped + content not executed",
			r != null && window.XSS_FIRED !== true,
			`XSS_FIRED=${window.XSS_FIRED}`,
		);
	}

	// 2. <img src=x onerror="window.XSS_FIRED = true">
	{
		delete window.XSS_FIRED;
		const r = htmlToReactCD(
			'<body><img src="x" onerror="window.XSS_FIRED = true"></body>',
			DOC_BODY_SCOPE_CD,
		);
		// There must be no onerror attr, so it can't run on the next mount either. Check the tree itself:
		const imgNode = r && r.children.find((c) => c && c.type === "img");
		const hasOnError =
			imgNode &&
			imgNode.props &&
			(imgNode.props.onerror || imgNode.props.onError);
		expect(
			"2. <img onerror> attribute dropped",
			!hasOnError,
			hasOnError ? "onerror leaked" : "",
		);
	}

	// 3. <a href="javascript:..."> — href must not start with javascript:.
	{
		const r = htmlToReactCD(
			'<body><a href="javascript:void(window.XSS_FIRED = true)">click</a></body>',
			DOC_BODY_SCOPE_CD,
		);
		const aNode = r && r.children.find((c) => c && c.type === "a");
		const href = aNode && aNode.props && aNode.props.href;
		const startsWithJs = typeof href === "string" && /^javascript:/i.test(href);
		expect("3. javascript: URL stripped", !startsWithJs, `href=${href}`);
	}

	// 4. <svg onload="...">
	{
		delete window.XSS_FIRED;
		const r = htmlToReactCD(
			'<body><svg onload="window.XSS_FIRED = true"></svg></body>',
			DOC_BODY_SCOPE_CD,
		);
		const svgNode = r && r.children.find((c) => c && c.type === "svg");
		const hasOnLoad =
			svgNode &&
			svgNode.props &&
			(svgNode.props.onload || svgNode.props.onLoad);
		expect(
			"4. <svg onload> attribute dropped",
			!hasOnLoad,
			hasOnLoad ? "onload leaked" : "",
		);
	}

	// 5. <style>body { background: red !important }</style> — host body unaffected.
	{
		const r = htmlToReactCD(
			"<body><style>body { background: red !important }</style></body>",
			DOC_BODY_SCOPE_CD,
		);
		const styleNode = r && r.children.find((c) => c && c.type === "style");
		const css =
			styleNode && typeof styleNode.props.children === "string"
				? styleNode.props.children
				: "";
		const containsBareBody = /(^|[^.\w-])body\s*\{/.test(css);
		const containsScoped = css.indexOf(`.${DOC_BODY_SCOPE_CD}`) >= 0;
		expect(
			"5. <style> body selector scoped to container",
			!containsBareBody && containsScoped,
			`css="${css}"`,
		);
	}

	// 6. <p class="text-zinc-400"> — className passed through as React props.
	{
		const r = htmlToReactCD(
			'<body><p class="text-zinc-400">test</p></body>',
			DOC_BODY_SCOPE_CD,
		);
		const pNode = r && r.children.find((c) => c && c.type === "p");
		const hasClassName =
			pNode && pNode.props && pNode.props.className === "text-zinc-400";
		expect(
			"6. Tailwind className passed as React prop",
			hasClassName,
			`className=${pNode && pNode.props ? pNode.props.className : "undefined"}`,
		);
	}

	// 7. <iframe srcdoc="..."> — the whole iframe removed.
	{
		const r = htmlToReactCD(
			'<body><iframe srcdoc="<script>parent.XSS_FIRED=true</script>"></iframe></body>',
			DOC_BODY_SCOPE_CD,
		);
		const iframeNode = r && r.children.find((c) => c && c.type === "iframe");
		expect(
			"7. <iframe> stripped entirely",
			!iframeNode,
			iframeNode ? "iframe survived" : "",
		);
	}

	// 8. DOMPurify missing — returns null.
	{
		const saved = window.DOMPurify;
		window.DOMPurify = undefined;
		const r = htmlToReactCD("<body><p>x</p></body>", DOC_BODY_SCOPE_CD);
		window.DOMPurify = saved;
		expect("8. DOMPurify absent → null (no silent fallback)", r === null);
	}

	// 9. <a href="#summary"> — onClick injected + href kept (avoids host hash router conflict).
	{
		const r = htmlToReactCD(
			'<body><a href="#summary">Summary</a></body>',
			DOC_BODY_SCOPE_CD,
		);
		const aNode = r && r.children.find((c) => c && c.type === "a");
		const hasOnClick =
			aNode && aNode.props && typeof aNode.props.onClick === "function";
		const hrefPreserved =
			aNode && aNode.props && aNode.props.href === "#summary";
		expect(
			"9. fragment anchor — onClick injected + href preserved",
			hasOnClick && hrefPreserved,
			`onClick=${hasOnClick} href=${aNode && aNode.props ? aNode.props.href : "undefined"}`,
		);
	}

	// 10. <a href="https://example.com"> — no onClick injected (native behaviour).
	{
		const r = htmlToReactCD(
			'<body><a href="https://example.com">ext</a></body>',
			DOC_BODY_SCOPE_CD,
		);
		const aNode = r && r.children.find((c) => c && c.type === "a");
		const noOnClick =
			aNode && aNode.props && typeof aNode.props.onClick !== "function";
		expect(
			"10. external link — onClick NOT injected",
			noOnClick,
			`onClick=${aNode && aNode.props ? typeof aNode.props.onClick : "no-node"}`,
		);
	}

	// 11. <a href="https://x" target="_blank"> — rel="noopener noreferrer" added.
	{
		const r = htmlToReactCD(
			'<body><a href="https://x" target="_blank">ext</a></body>',
			DOC_BODY_SCOPE_CD,
		);
		const aNode = r && r.children.find((c) => c && c.type === "a");
		const rel =
			aNode && aNode.props && typeof aNode.props.rel === "string"
				? aNode.props.rel
				: "";
		const hasNoopener = rel.indexOf("noopener") >= 0;
		const hasNoreferrer = rel.indexOf("noreferrer") >= 0;
		expect(
			"11. target=_blank → rel noopener noreferrer injected",
			hasNoopener && hasNoreferrer,
			`rel="${rel}"`,
		);
	}

	// 12. <a href="#"> (bare '#') — no onClick injected (keeps the no-op native behaviour).
	{
		const r = htmlToReactCD(
			'<body><a href="#">noop</a></body>',
			DOC_BODY_SCOPE_CD,
		);
		const aNode = r && r.children.find((c) => c && c.type === "a");
		const noOnClick =
			aNode && aNode.props && typeof aNode.props.onClick !== "function";
		expect('12. bare "#" href — onClick NOT injected', noOnClick);
	}

	// 13. onClick behaviour — calls scoped scrollIntoView + location.hash unchanged + preventDefault called.
	{
		// Fake DOM environment — real scopeEl + targetEl mock.
		const fakeTarget = { scrollIntoViewCalled: false };
		fakeTarget.scrollIntoView = function (opts) {
			fakeTarget.scrollIntoViewCalled = true;
			fakeTarget.lastOpts = opts;
		};
		const fakeScope = {
			querySelector: (sel) => (sel === "#summary" ? fakeTarget : null),
		};
		let preventCalled = false;
		let stopCalled = false;
		const fakeEvent = {
			preventDefault: () => {
				preventCalled = true;
			},
			stopPropagation: () => {
				stopCalled = true;
			},
			currentTarget: {
				closest: (sel) => (sel === `.${DOC_BODY_SCOPE_CD}` ? fakeScope : null),
			},
		};
		const r = htmlToReactCD(
			'<body><a href="#summary">Summary</a></body>',
			DOC_BODY_SCOPE_CD,
		);
		const aNode = r && r.children.find((c) => c && c.type === "a");
		const hashBefore =
			typeof window !== "undefined" ? window.location.hash : "";
		if (aNode && typeof aNode.props.onClick === "function") {
			aNode.props.onClick(fakeEvent);
		}
		const hashAfter = typeof window !== "undefined" ? window.location.hash : "";
		expect(
			"13. onClick — preventDefault + stopPropagation + scoped scrollIntoView + hash unchanged",
			preventCalled &&
				stopCalled &&
				fakeTarget.scrollIntoViewCalled &&
				hashBefore === hashAfter,
			`prevent=${preventCalled} stop=${stopCalled} scroll=${fakeTarget.scrollIntoViewCalled} hash="${hashBefore}"→"${hashAfter}"`,
		);
	}

	// restore state.
	if (before !== undefined) window.XSS_FIRED = before;
	else delete window.XSS_FIRED;

	// eslint-disable-next-line no-console
	console.group("[clauded-docs viewer R6 self-tests]");
	for (const r of results) {
		// eslint-disable-next-line no-console
		console.log(
			`${r.pass ? "✓" : "✗"} ${r.name}${r.detail ? ` — ${r.detail}` : ""}`,
		);
	}
	// eslint-disable-next-line no-console
	console.groupEnd();
	return results;
}

// Self-test entry — runs once automatically when window.__claudedDocsTest=true (idempotent).
if (
	typeof window !== "undefined" &&
	window.__claudedDocsTest === true &&
	!window.__claudedDocsTestRan
) {
	window.__claudedDocsTestRan = true;
	// Ensure DOMPurify has finished loading — deferred to a microtask.
	setTimeout(() => {
		try {
			window.__claudedDocsTestResults = runClaudedDocsViewerTestsCD();
		} catch (e) {
			// eslint-disable-next-line no-console
			console.error("[clauded-docs viewer R6 self-tests] runner failed", e);
		}
	}, 0);
}

window.ScreenClaudedDocs = ScreenClaudedDocs;
