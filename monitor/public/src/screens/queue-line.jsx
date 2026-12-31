// The machine's waiting line above the Queue desk: who runs in a heavy slot or under a lock, then who waits, in the server's order.
// queue.jsx draws the part and reads it on its own tick; nobody there → nothing drawn.
import {
  Badge, Disclosure, INITIAL_REGION_STATE, MachineString, NoWrap, RegionUnavailable, TONE_GLYPH, formatKstDateTime,
  formatKstFull, formatKstTimeOnDay, getFetchError, getLimitedAnswer, putRegionData, putRegionFailure, putRegionRequest,
} from "../ui.js";

const {
	useCallback: useCallbackQL,
	useEffect: useEffectQL,
	useLayoutEffect: useLayoutEffectQL,
	useRef: useRefQL,
	useState: useStateQL,
} = React;

// HEAVY = the listing's name for a heavy slot; every other name is a lock's own · RAISE_PATH = below the page's owner routes · NOTICE_MS = how long a press's answer shows at least
const LINE_QL = { URL: "/api/queue/owner/line", RAISE_PATH: "/line/raise", SOURCE: "the waiting line", HEAVY: "heavy", NOTICE_MS: 10_000 };
const NO_PROJECT_QL = "Unknown project";
const HOLDER_QL = {
	held: { getWhen: (since) => `running since ${getSinceQL(since)}`, warning: null },
	uncertain: { getWhen: (since) => `since ${getSinceQL(since)}`, warning: "May have ended" },
	damaged: { getWhen: () => null, warning: "Record unreadable" },
};

/**
 * The line's region state, its `read`, the owner's `raise` of a waiting call and the `notice` that answers it.
 * One read in flight, joined by every ask meanwhile; a failed read or a refused raise settles in the state, never as a rejection.
 * @param send - the page's owner request
 * @param getActionError - the page's words for a refused act
 */
function useWaitingLine({ send, getActionError }) {
	const [region, setRegion] = useStateQL(INITIAL_REGION_STATE);
	const [notice, setNotice] = useStateQL(null);
	const flight = useRefQL(null);
	const read = useCallbackQL(() => {
		flight.current ??= updateLineQL(setRegion).finally(() => { flight.current = null; });
		return flight.current;
	}, []);
	const raise = useCallbackQL(async ({ lock, project, since }) => {
		setNotice(null);
		const answer = await send(LINE_QL.RAISE_PATH, { lock, project, since });
		// a read asked before the answer may bring the order before it
		await flight.current;
		await read();
		setNotice({ ...getNoticeQL(answer, getActionError), at: Date.now() });
	}, [send, getActionError, read]);
	useEffectQL(() => { read(); }, [read]);
	return { region, read, notice, raise };
}

function getNoticeQL(answer, getActionError) {
	if (answer.status === 200) return { tone: "ok", text: "Moved to front" };
	return { tone: "crit", text: answer.data?.error === "not_waiting" ? "This entry is no longer waiting." : getActionError(answer) };
}

async function updateLineQL(setRegion) {
	const request = {};
	setRegion((state) => putRegionRequest(state, LINE_QL.SOURCE, request));
	try {
		const line = await getLimitedAnswer(getLineOrThrowQL);
		setRegion((state) => putRegionData(state, request, line));
	} catch (error) {
		setRegion((state) => putRegionFailure(state, request, error));
	}
}

async function getLineOrThrowQL(signal) {
	const response = await fetch(LINE_QL.URL, { headers: { Accept: "application/json" }, signal });
	if (!response.ok) throw await getFetchError(response);
	const line = await response.json();
	// another shape → a failed read, never an empty line
	if (!Array.isArray(line?.holders) || !Array.isArray(line.waiting)) throw new Error(`HTTP ${response.status} without holders and waiting calls`);
	if (!line.holders.every((holder) => Object.hasOwn(HOLDER_QL, holder.state))) throw new Error(`HTTP ${response.status} with an unknown holder state`);
	return line;
}

/**
 * The latest read decides: failed → the failure alone, since counts of a line that moves on would mislead; the fold stays mounted unseen → a list
 * the owner opened is open again with the next good read · somebody there → one folded line, which also stays while a press's answer shows: the
 * refused call may have been the last one there.
 * Each card carries `queue-line` itself and stands right before the desk → base.css reaches card, title and desk by it.
 * @param line - what useWaitingLine returns
 * @param getAge - the desk rows' own wording of a time's age, so a wait reads as they do
 */
function WaitingLine({ line: { region, read, notice, raise }, getAge }) {
	const isFailed = region.error !== null;
	const { holders = [], waiting = [] } = region.data ?? {};
	const shownNotice = notice !== null && Date.now() - notice.at < LINE_QL.NOTICE_MS ? notice : null;
	const hasFold = holders.length + waiting.length > 0 || shownNotice !== null;
	return (
		<>
			{isFailed && <div className="card queue-line"><RegionUnavailable source={LINE_QL.SOURCE} error={region.error} isBusy={region.busy} onRetry={read} /></div>}
			{hasFold && <LineFoldQL isHidden={isFailed} holders={holders} waiting={waiting} notice={shownNotice} getAge={getAge} onRaise={raise} />}
		</>
	);
}

function LineFoldQL({ isHidden, holders, waiting, notice, getAge, onRaise }) {
	// a damaged record blocks its place until a person looks → the shared fold opens itself on warn
	const tone = holders.some((holder) => holder.state === "damaged") ? "warn" : undefined;
	return (
		<Disclosure className={isHidden ? "queue-line hidden" : "queue-line"} title={getCountsQL(holders.length, waiting.length)} tone={tone}>
			<div className="queue-line-body">
				<ol className="queue-line-list" role="list" tabIndex={0} aria-label="Running, then waiting in the order they start">
					{holders.map((holder, index) => <HolderRowQL key={`holder-${index}`} holder={holder} />)}
					{waiting.map((entry, index) => <LineRowQL key={getCallKeyQL(waiting, index)} entry={entry} when={`waiting ${getAge(entry.since)}`} place={entry.place} onRaise={onRaise} />)}
				</ol>
				<p role="status" className="queue-line-note">
					{notice !== null && <><span aria-hidden="true" className={`text-${notice.tone}`}>{`${TONE_GLYPH[notice.tone]} `}</span>{notice.text}</>}
				</p>
			</div>
		</Disclosure>
	);
}

function getCountsQL(running, waiting) {
	if (waiting === 0) return `${running} running on this machine`;
	if (running === 0) return `${waiting} waiting for this machine`;
	return `${running} running · ${waiting} waiting for this machine`;
}

// a call keeps its row while others come and go before it → a second press never lands on the call that took its place
function getCallKeyQL(waiting, index) {
	const getCall = ({ lock, project, since }) => JSON.stringify([lock, project, since]);
	const call = getCall(waiting[index]);
	const twins = waiting.slice(0, index).filter((entry) => getCall(entry) === call);
	return `waiting-${call}-${twins.length}`;
}

function HolderRowQL({ holder }) {
	const { getWhen, warning } = HOLDER_QL[holder.state];
	return <LineRowQL entry={holder} when={getWhen(holder.since)} warning={warning} />;
}

// a project's name is a session's own text → isolated, so its script never reorders the words after it · the first of its lock has nobody to pass → no act
function LineRowQL({ entry, when, place = null, warning = null, onRaise }) {
	const { project, lock, since } = entry;
	return (
		<li className="queue-line-row">
			<span className="queue-line-words">
				<bdi className="text-ink font-medium">{project ?? NO_PROJECT_QL}</bdi>
				{" · "}
				{lock === LINE_QL.HEAVY ? "heavy command" : <>lock <MachineString>{lock}</MachineString></>}
				{when !== null && <span title={formatKstFull(since)}>{` · ${when}`}</span>}
				{place !== null && <>{" · "}<NoWrap>{`place ${place}`}</NoWrap></>}
				{warning !== null && <>{" "}<Badge role="status" tone="warn">{warning}</Badge></>}
			</span>
			{place > 1 && <>{" "}<RaiseButtonQL entry={entry} onRaise={onRaise} /></>}
		</li>
	);
}

/** Under way until the new order shows: it keeps the focus and takes no press. Gone while focused, since its call is first or left → the list takes the focus. */
function RaiseButtonQL({ entry, onRaise }) {
	const [isBusy, setBusy] = useStateQL(false);
	const buttonRef = useRefQL(null);
	useLayoutEffectQL(() => {
		const button = buttonRef.current;
		return () => { if (document.activeElement === button) button.closest("ol").focus({ preventScroll: true }); };
	}, []);
	const press = async () => {
		setBusy(true);
		await onRaise(entry);
		setBusy(false);
	};
	const label = isBusy ? "Moving…" : "Move to front";
	return (
		<button ref={buttonRef} type="button" className="btn ghost sm" aria-label={`${label}: ${entry.project ?? NO_PROJECT_QL}`} aria-disabled={isBusy || undefined} aria-busy={isBusy || undefined} onClick={isBusy ? undefined : press}>
			{label}
		</button>
	);
}

function getSinceQL(since) {
	return formatKstTimeOnDay(since, new Date().toISOString(), formatKstDateTime);
}

export { WaitingLine, useWaitingLine };
