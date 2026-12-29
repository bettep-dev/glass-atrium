// The machine's waiting line above the Queue desk: who runs in a heavy slot or under a lock, then who waits, in the server's order.
// queue.jsx draws the part and reads it on its own tick; nobody there → nothing drawn.
import {
  Badge, Disclosure, INITIAL_REGION_STATE, MachineString, NoWrap, RegionUnavailable, formatDuration, formatKstDate,
  formatKstDateTime, formatKstFull, formatKstTime, getFetchError, putRegionData, putRegionFailure, putRegionRequest,
} from "../ui.js";

const { useCallback: useCallbackQL, useEffect: useEffectQL, useRef: useRefQL, useState: useStateQL } = React;

// HEAVY = the listing's name for a heavy slot; every other name is a lock's own
const LINE_QL = { URL: "/api/queue/owner/line", SOURCE: "the waiting line", HEAVY: "heavy" };
const HOLDER_QL = {
	held: { getWhen: (since) => `running since ${getSinceQL(since)}`, warning: null },
	uncertain: { getWhen: (since) => `since ${getSinceQL(since)}`, warning: "May have ended" },
	damaged: { getWhen: () => null, warning: "Record unreadable" },
};

/** The line's region state and its `read`: one read in flight, joined by every ask meanwhile; a failed read settles in the state, never as a rejection. */
function useWaitingLine() {
	const [region, setRegion] = useStateQL(INITIAL_REGION_STATE);
	const flight = useRefQL(null);
	const read = useCallbackQL(() => {
		flight.current ??= updateLineQL(setRegion).finally(() => { flight.current = null; });
		return flight.current;
	}, []);
	useEffectQL(() => { read(); }, [read]);
	return { region, read };
}

async function updateLineQL(setRegion) {
	const request = {};
	setRegion((state) => putRegionRequest(state, LINE_QL.SOURCE, request));
	try {
		const line = await getLineOrThrowQL();
		setRegion((state) => putRegionData(state, request, line));
	} catch (error) {
		setRegion((state) => putRegionFailure(state, request, error));
	}
}

async function getLineOrThrowQL() {
	const response = await fetch(LINE_QL.URL, { headers: { Accept: "application/json" } });
	if (!response.ok) throw await getFetchError(response);
	const line = await response.json();
	// another shape → a failed read, never an empty line
	if (!Array.isArray(line?.holders) || !Array.isArray(line.waiting)) throw new Error(`HTTP ${response.status} without holders and waiting calls`);
	return line;
}

/**
 * The latest read decides: failed → the failure alone, since counts of a line that moves on would mislead · somebody there → one folded line.
 * @param line - what useWaitingLine returns
 */
function WaitingLine({ line: { region, read } }) {
	if (region.error !== null) {
		return (
			<div className="card queue-line">
				<RegionUnavailable source={LINE_QL.SOURCE} error={region.error} isBusy={region.busy} onRetry={read} />
			</div>
		);
	}
	const { holders = [], waiting = [] } = region.data ?? {};
	if (holders.length + waiting.length === 0) return null;
	// a damaged record blocks its place until a person looks → the shared fold opens itself on warn
	const tone = holders.some((holder) => holder.state === "damaged") ? "warn" : undefined;
	return (
		<Disclosure className="queue-line" title={getCountsQL(holders.length, waiting.length)} tone={tone}>
			<ol className="queue-line-list" role="list" tabIndex={0} aria-label="Running, then waiting in the order they start">
				{holders.map((holder, index) => <HolderRowQL key={`holder-${index}`} holder={holder} />)}
				{waiting.map((entry, index) => <LineRowQL key={`waiting-${index}`} entry={entry} when={`waiting ${getWaitedQL(entry.since)}`} place={entry.place} />)}
			</ol>
		</Disclosure>
	);
}

function getCountsQL(running, waiting) {
	if (waiting === 0) return `${running} running on this machine`;
	if (running === 0) return `${waiting} waiting for this machine`;
	return `${running} running · ${waiting} waiting for this machine`;
}

function HolderRowQL({ holder }) {
	const { getWhen, warning } = HOLDER_QL[holder.state];
	return <LineRowQL entry={holder} when={getWhen(holder.since)} warning={warning} />;
}

// a project's name is a session's own text → isolated, so its script never reorders the words after it
function LineRowQL({ entry: { project, lock, since }, when, place = null, warning = null }) {
	return (
		<li className="queue-line-row">
			<bdi className="text-ink font-medium">{project ?? "Unknown project"}</bdi>
			{" · "}
			{lock === LINE_QL.HEAVY ? "heavy command" : <>lock <MachineString>{lock}</MachineString></>}
			{when !== null && <span title={formatKstFull(since)}>{` · ${when}`}</span>}
			{place !== null && <>{" · "}<NoWrap>{`place ${place}`}</NoWrap></>}
			{warning !== null && <>{" "}<Badge role="status" tone="warn">{warning}</Badge></>}
		</li>
	);
}

function getSinceQL(since) {
	const isToday = formatKstDate(since) === formatKstDate(new Date().toISOString());
	return isToday ? formatKstTime(since) : formatKstDateTime(since);
}

// the shared duration without the seconds after its minutes; a clock behind the server's → a wait of 0s
function getWaitedQL(since) {
	const seconds = Math.max(0, (Date.now() - Date.parse(since)) / 1000);
	return formatDuration(seconds).replace(/m \d+s$/, "m");
}

export { WaitingLine, useWaitingLine };
