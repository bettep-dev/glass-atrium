// Names public/src/app.jsx imports and calls while it loads and renders. A sandbox that leaves the real file out
// hands these in, so the shell runs the same lines it runs on the page.

/** ui.js → the three calls app.jsx makes at load, answered as the Mac's own (loopback) page. */
export const LOOPBACK_PAGE_UI = {
  installRemoteFetch: (): void => undefined,
  installOwnerFetch: (): void => undefined,
  isRemotePage: (): boolean => false,
};

/** screens/queue.js → QueueNav with nothing waiting: no badge, the app's own title, the shell's own viewport. */
export const IDLE_QUEUE_NAV = {
  getQueueNavBadge: (): Record<string, unknown> => ({}),
  getQueueTitle: (_countState: unknown, appTitle: string): string => appTitle,
  getPhoneViewport: (): null => null,
};

/** tweaks-panel.js → a panel that draws nothing, its sections and controls included. */
export const TweaksPanel = (): null => null;
