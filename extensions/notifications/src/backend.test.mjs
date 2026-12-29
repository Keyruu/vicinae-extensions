import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bridgeSetupError,
  defaultActionFirst,
  formatReceived,
  groupNotifications,
  newestFirst,
  parseNotifications,
  toMarkdown,
  toPlainText,
  urgencyLabel,
} from "./backend.ts";

test("identifies a missing or disabled DMS bridge plugin", () => {
  assert.match(
    bridgeSetupError("PLUGIN_NOT_FOUND: vicinaeNotifications"),
    /not installed/,
  );
  assert.match(bridgeSetupError("disabled"), /installed but disabled/);
  assert.equal(bridgeSetupError("enabled"), undefined);
});

function notification(overrides) {
  return {
    id: "17",
    timestamp: "123456789",
    appName: "Mail",
    summary: "Subject",
    body: "Body",
    urgency: 1,
    icon: "",
    actions: [],
    ...overrides,
  };
}

test("parses notification content and actions without altering their text", () => {
  const item = notification({
    summary: 'Say "hello"',
    body: "line 1\nline 2",
    actions: [{ index: 0, id: "reply", title: "Reply" }],
  });
  assert.deepEqual(parseNotifications(JSON.stringify([item])), [item]);
});

test("rejects malformed bridge responses", () => {
  assert.throws(
    () => parseNotifications('{"id":"1"}'),
    /invalid notification data/,
  );
  assert.throws(
    () => parseNotifications('[{"id":"1","actions":null}]'),
    /invalid notification data/,
  );
  assert.throws(
    () =>
      parseNotifications(
        '[{"id":"1","actions":[{"id":"reply","title":"Reply"}]}]',
      ),
    /invalid notification data/,
  );
});

test("strips notification markup for the detail view", () => {
  assert.equal(
    toPlainText("• 12:00 <i>Lunch</i> () &amp; more"),
    "• 12:00 Lunch () & more",
  );
  assert.equal(
    toPlainText("line1<br/>line2</p><p>para2"),
    "line1\nline2\npara2",
  );
});

test("keeps text that only looks like markup", () => {
  assert.equal(toPlainText("if a < b and c > d"), "if a < b and c > d");
  assert.equal(toPlainText("Vec<T> &lt;b&gt;"), "Vec<T> <b>");
});

test("decodes entities once and leaves unknown ones alone", () => {
  assert.equal(toPlainText("it&apos;s &#8217;x&#x27;"), "it's ’x'");
  assert.equal(toPlainText("&amp;lt; &bogus; &#99999999;"), "&lt; &bogus; &#99999999;");
});

test("keeps link addresses", () => {
  assert.equal(
    toPlainText('see <a href="https://x.dev/?a=1&amp;b=2"><b>here</b></a>'),
    "see here (https://x.dev/?a=1&b=2)",
  );
  assert.equal(toPlainText('<a href="https://x.dev">https://x.dev</a>'), "https://x.dev");
});

test("escapes markdown but keeps line breaks and links", () => {
  assert.equal(toMarkdown("# a_b\n    c"), "\\# a\\_b  \n\u00a0\u00a0\u00a0\u00a0c");
  assert.equal(toMarkdown("go to https://x.dev/a_b."), "go to <https://x.dev/a_b>\\.");
  assert.ok(!toMarkdown("![x](https://evil.dev/p.png)").includes("]("));
  assert.ok(toMarkdown("![x](https://evil.dev/p.png)").startsWith("\\!\\["));
});

test("adds the day to notifications that are not from today", () => {
  const now = new Date(2026, 11, 29, 12, 0);
  const at = (...args) => String(new Date(...args).getTime());
  const time = formatReceived(at(2026, 11, 29, 9, 5), now);
  assert.match(time, /9.05/);
  assert.equal(formatReceived(at(2026, 11, 28, 9, 5), now), `Yesterday ${time}`);
  assert.match(formatReceived(at(2026, 11, 26, 9, 5), now), /26/);
});

test("puts the default action first and keeps the other order", () => {
  const actions = ["reply", "default", "mute"].map((id, index) => ({ index, id, title: id }));
  assert.deepEqual(
    defaultActionFirst(actions).map((action) => [action.id, action.index]),
    [["default", 1], ["reply", 0], ["mute", 2]],
  );
});

test("skips malformed notifications when others are fine", () => {
  const item = notification({});
  assert.deepEqual(parseNotifications(JSON.stringify([null, { id: 1 }, item])), [item]);
  assert.deepEqual(parseNotifications("[]"), []);
});

test("labels known urgencies and falls back to normal", () => {
  assert.equal(urgencyLabel(0), "Low");
  assert.equal(urgencyLabel(2), "Critical");
  assert.equal(urgencyLabel(9), "Normal");
});

test("lists all apps together, newest first, without changing the input", () => {
  const items = [
    notification({ id: "1", appName: "Mail", timestamp: "100", urgency: 2 }),
    notification({ id: "2", appName: "Chat", timestamp: "300" }),
    notification({ id: "3", appName: "Mail", timestamp: "200" }),
  ];
  assert.deepEqual(newestFirst(items).map((n) => n.id), ["2", "3", "1"]);
  assert.deepEqual(items.map((n) => n.id), ["1", "2", "3"]);
});

test("orders notifications newest first inside a group", () => {
  const groups = groupNotifications([
    notification({ id: "1", timestamp: "100" }),
    notification({ id: "2", timestamp: "300" }),
    notification({ id: "3", timestamp: "200" }),
  ]);
  assert.equal(groups.length, 1);
  assert.deepEqual(
    groups[0].notifications.map((n) => n.id),
    ["2", "3", "1"],
  );
});

test("orders groups by urgency and then by recency", () => {
  const groups = groupNotifications([
    notification({ id: "1", appName: "Mail", timestamp: "300" }),
    notification({ id: "2", appName: "Chat", timestamp: "100" }),
    notification({ id: "3", appName: "Chat", timestamp: "400", urgency: 2 }),
    notification({ id: "4", appName: "News", timestamp: "500" }),
  ]);
  // Chat leads with a critical newest notification; News and Mail follow by recency.
  assert.deepEqual(
    groups.map((group) => group.appName),
    ["Chat", "News", "Mail"],
  );
});
