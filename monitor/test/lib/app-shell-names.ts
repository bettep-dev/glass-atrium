// Names public/src/app.jsx imports and calls while it loads and renders. A sandbox that leaves the real file out
// hands these in, so the shell runs the same lines it runs on the page.

/** ui.js → the three calls app.jsx makes at load, answered as the Mac's own (loopback) page. */
export const LOOPBACK_PAGE_UI = {
  installRemoteFetch: (): void => undefined,
  installOwnerFetch: (): void => undefined,
  isRemotePage: (): boolean => false,
};

/** screens/queue.js → QueueNav with nothing waiting: no badge, the app's own title. */
export const IDLE_QUEUE_NAV = {
  getQueueNavBadge: (): Record<string, unknown> => ({}),
  getQueueTitle: (_countState: unknown, appTitle: string): string => appTitle,
};

/** screens/queue.js → getLimitedAnswer with no limit: a shell mounted for other matters leaves no timer behind. */
export const getUnlimitedAnswer = <T>(ask: (signal: AbortSignal) => Promise<T>): Promise<T> => ask(new AbortController().signal);

/** tweaks-panel.js → a panel that draws nothing, its sections and controls included. */
export const TweaksPanel = (): null => null;
