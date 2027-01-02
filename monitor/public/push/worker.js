// The notification worker: turns the kinds and counts of a push message into fixed words, and a click into one new Queue tab.
// SECURITY: a message sets no word, no address and no act → only known keys, known kinds and whole numbers in range pass, anything
// else shows the fixed line. Two handlers alone: no request, import, stored message or button (its policy: response-headers.ts → PUSH_WORKER).

// in the order the body names them
const KIND = {
  approval: { one: "approval", many: "approvals" },
  prompt: { one: "permission prompt", many: "permission prompts" },
  decision: { one: "decision", many: "decisions" },
  report: { one: "report", many: "reports" },
};
// COUNT.MAX is one past the largest number shown
const COUNT = { MAX: 100, PAST: "99+" };
const FIXED = {
  test: { title: "Queue notifications are on", body: "New items for you show up like this." },
  unreadable: { title: "Queue", body: "Something is waiting for you." },
};
// TLS is the remote listener's alone (src/ui.jsx → isRemotePage) → a worker under https runs on a registered device
const IS_ON_DEVICE = self.location.protocol === "https:";
// the last line of every notification there
const DEVICE_LINE = "Opens only on the Mac's Wi-Fi.";
const QUEUE_URL = "/#queue";
// one tag → a new notification takes the old one's place
const TAG = "queue";

self.addEventListener("push", (event) => event.waitUntil(showNote(getNote(readMessage(event.data)))));
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(self.clients.openWindow(getQueueUrl(event.notification.data?.itemId)));
});

// renotify → the replacement alerts like a first one
function showNote({ title, body, itemId = null }) {
  return self.registration.showNotification(title, { body: IS_ON_DEVICE ? `${body}\n${DEVICE_LINE}` : body, tag: TAG, renotify: true, data: { itemId } });
}

/** The message as the monitor builds it (push-message.ts → PushMessage), null when anything in it is unknown. */
function readMessage(data) {
  try {
    const message = data.json();
    return isMessage(message) ? message : null;
  } catch {
    return null;
  }
}

function isMessage(message) {
  if (!hasKeys(message, ["newCount", "item", "waiting"]) || !hasKeys(message.waiting, Object.keys(KIND))) return false;
  const counts = Object.values(message.waiting);
  if (![message.newCount, ...counts].every(isCount)) return false;
  // a new item waits too, and its number comes with it only when it is the one new item
  if (message.newCount > 0 && counts.every((count) => count === 0)) return false;
  return message.newCount === 1 ? isItem(message.item) : message.item === null;
}

function isItem(item) {
  return hasKeys(item, ["id", "kind"]) && isItemId(item.id) && Object.hasOwn(KIND, item.kind);
}

function hasKeys(value, keys) {
  if (typeof value !== "object" || value === null) return false;
  const held = Object.keys(value);
  return held.length === keys.length && keys.every((key) => held.includes(key));
}

function isCount(value) {
  return Number.isInteger(value) && value >= 0 && value <= COUNT.MAX;
}

function isItemId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function getNote(message) {
  if (message === null) return FIXED.unreadable;
  const { newCount, item, waiting } = message;
  if (newCount === 0) return FIXED.test;
  const title = item === null ? `Queue: ${getCountText(newCount)} new items` : `Queue: new ${KIND[item.kind].one}`;
  return { title, body: getWaitingText(waiting), itemId: item?.id };
}

function getWaitingText(waiting) {
  const parts = Object.entries(KIND)
    .filter(([kind]) => waiting[kind] > 0)
    .map(([kind, word]) => `${getCountText(waiting[kind])} ${waiting[kind] === 1 ? word.one : word.many}`);
  return `Waiting: ${parts.join(" · ")}`;
}

function getCountText(count) {
  return count < COUNT.MAX ? String(count) : COUNT.PAST;
}

// checked again here → a click never leads anywhere but this Queue
function getQueueUrl(itemId) {
  return isItemId(itemId) ? `${QUEUE_URL}?item=${itemId}` : QUEUE_URL;
}
