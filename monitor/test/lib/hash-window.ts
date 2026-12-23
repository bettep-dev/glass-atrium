// A window with just the address surface the view-state helper touches: location.hash, history and the
// hashchange listeners. One instance is handed to ui.jsx and to the screen under test, so both read and
// write the same address the way they do in the one real window.

type Listener = () => void;

export interface HashWindow {
  location: { hash: string };
  history: {
    replaceState: (state: unknown, title: string, url: string) => void;
    pushState: (state: unknown, title: string, url: string) => void;
  };
  addEventListener: (type: string, listener: Listener) => void;
  removeEventListener: (type: string, listener: Listener) => void;
  /** Every address a replaceState call wrote, in order. */
  replaced: string[];
  /** Every address a pushState call wrote, in order. */
  pushed: string[];
  /** A Back, Forward or hand edit: the address changes, then hashchange fires. */
  go: (hash: string) => void;
  listenerCount: () => number;
  [name: string]: unknown;
}

export function createHashWindow(hash = ""): HashWindow {
  const listeners = new Set<Listener>();
  const win: HashWindow = {
    location: { hash },
    history: {
      replaceState: (_state, _title, url) => {
        win.replaced.push(url);
        win.location.hash = url;
      },
      pushState: (_state, _title, url) => {
        win.pushed.push(url);
        win.location.hash = url;
      },
    },
    addEventListener: (type, listener) => {
      if (type === "hashchange") listeners.add(listener);
    },
    removeEventListener: (type, listener) => {
      if (type === "hashchange") listeners.delete(listener);
    },
    replaced: [],
    pushed: [],
    go: (next) => {
      win.location.hash = next;
      for (const listener of Array.from(listeners)) listener();
    },
    listenerCount: () => listeners.size,
  };
  return win;
}
