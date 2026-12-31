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

/** screens/queue.js → every name the shell takes from it, for a shell mounted for other matters: no order of reads. */
export const QUEUE_PAGE_NAMES = {
  QueueNav: IDLE_QUEUE_NAV,
  createReadOrder: () => () => ({ isPassed: (): boolean => false, putLanded: (): void => undefined }),
};

/** The window's names ui.js → getLimitedAnswer takes, for a shell mounted for other matters: a limit that never passes, so no timer stays behind. */
export const IDLE_READ_LIMIT = {
  AbortController,
  setTimeout: (): number => 0,
  clearTimeout: (): void => undefined,
};

/** tweaks-panel.js → a panel that draws nothing, its sections and controls included. */
export const TweaksPanel = (): null => null;
