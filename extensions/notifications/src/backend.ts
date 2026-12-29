import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

type NotificationAction = { index: number; id: string; title: string };
export type Notification = {
  id: string;
  timestamp: string;
  appName: string;
  summary: string;
  body: string;
  urgency: number;
  icon: string;
  actions: NotificationAction[];
};

export type NotificationGroup = {
  appName: string;
  notifications: Notification[];
};

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  bull: "•",
  middot: "·",
  hellip: "…",
};

// Only real markup is stripped, so text like "a < b" or "Vec<T>" survives.
const MARKUP_TAG =
  /<\/?(?:a|b|big|blockquote|body|br|center|code|div|em|font|h[1-6]|hr|html|i|img|li|ol|p|pre|qt|s|small|span|strong|sub|sup|table|td|th|tr|tt|u|ul)(?:\s[^<>]*)?\/?>/gi;

// Single pass, so an escaped "&amp;lt;" becomes "&lt;" and not "<".
function decodeEntities(value: string): string {
  return value.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (match, entity: string) => {
    if (!entity.startsWith("#")) return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
    const code = /^#x/i.test(entity)
      ? Number.parseInt(entity.slice(2), 16)
      : Number.parseInt(entity.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

/**
 * Turns the markup senders put into notification bodies into plain text.
 * Links keep their address.
 */
export function toPlainText(value: string): string {
  const text = value
    .replace(
      /<a\s[^<>]*?href\s*=\s*(["'])(.*?)\1[^<>]*>(.*?)<\/a>/gis,
      (_, _quote, href: string, label: string) => {
        const visible = label.replace(MARKUP_TAG, "").trim();
        return visible && visible !== href ? `${visible} (${href})` : href;
      },
    )
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr)>/gi, "\n")
    .replace(MARKUP_TAG, "");
  return decodeEntities(text)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Escapes plain text for a markdown view. Senders control this text, so it must
 * not be able to embed images, which the launcher would fetch from the network.
 */
export function toMarkdown(text: string): string {
  return text
    .split(/(https?:\/\/[^\s<>]*[^\s<>.,;:!?'")\]])/)
    .map((part, index) =>
      index % 2 === 1
        ? `<${part}>`
        : part
            .replace(/[!-/:-@[-`{-~]/g, "\\$&")
            .replace(/^[ \t]+/gm, (indent) => "\u00a0".repeat(indent.length))
            .replace(/\n/g, "  \n"),
    )
    .join("");
}

/** Time for today's notifications, with the day added for older ones. */
export function formatReceived(timestamp: string, now = new Date()): string {
  const date = new Date(Number(timestamp));
  const time = date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (date.toDateString() === now.toDateString()) return time;
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return `Yesterday ${time}`;
  return `${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${time}`;
}

/** Puts the sender's default action first, so Enter runs it. */
export function defaultActionFirst(actions: NotificationAction[]): NotificationAction[] {
  return [...actions].sort(
    (a, b) => Number(b.id === "default") - Number(a.id === "default"),
  );
}

export const URGENCY_LABELS = ["Low", "Normal", "Critical"];

export function urgencyLabel(urgency: number): string {
  return URGENCY_LABELS[urgency] ?? "Normal";
}

function isNotification(item: unknown): item is Notification {
  if (!item || typeof item !== "object") return false;
  const value = item as Record<string, unknown>;
  return (
    ["id", "timestamp", "appName", "summary", "body", "icon"].every(
      (key) => typeof value[key] === "string",
    ) &&
    typeof value.urgency === "number" &&
    Array.isArray(value.actions) &&
    value.actions.every(
      (action) =>
        action &&
        typeof action === "object" &&
        typeof action.index === "number" &&
        typeof action.id === "string" &&
        typeof action.title === "string",
    )
  );
}

/** Skips malformed entries, but fails when nothing in the response is usable. */
export function parseNotifications(output: string): Notification[] {
  const value: unknown = JSON.parse(output);
  const notifications = Array.isArray(value) ? value.filter(isNotification) : [];
  if (!Array.isArray(value) || (value.length > 0 && notifications.length === 0)) {
    throw new Error("Dux Shell returned invalid notification data");
  }
  return notifications;
}

export function bridgeSetupError(status: string): string | undefined {
  if (status.includes("PLUGIN_NOT_FOUND")) {
    return "The Dux Shell notifications bridge is not installed. See the extension README for setup.";
  }
  if (status === "disabled") {
    return "The Dux Shell notifications bridge is installed but disabled. Enable it in DMS Plugins, then refresh.";
  }
}

async function bridgeError(): Promise<Error> {
  let status = "";
  try {
    const { stdout } = await execFileAsync(
      "dms",
      ["ipc", "call", "plugins", "status", "vicinaeNotifications"],
      { timeout: 5000 },
    );
    status = stdout.trim();
  } catch (cause) {
    const error = cause as {
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    status = [error.stdout, error.stderr, error.message]
      .filter(Boolean)
      .join("\n");
  }
  return new Error(
    bridgeSetupError(status) ??
      "Cannot reach the Dux Shell notifications bridge. See the extension README for setup.",
  );
}

async function call(functionName: string, ...args: string[]): Promise<string> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      "dms",
      ["ipc", "call", "vicinaeNotifications", functionName, ...args],
      {
        timeout: 5000,
        maxBuffer: 4 * 1024 * 1024,
      },
    ));
  } catch {
    throw await bridgeError();
  }

  const output = stdout.trim();
  if (output === "Target not found.") {
    throw await bridgeError();
  }
  return output;
}

export async function listNotifications(): Promise<Notification[]> {
  return parseNotifications(await call("list"));
}

export function appLabel(notification: Notification): string {
  return notification.appName || "Unknown app";
}

export function newestFirst(notifications: Notification[]): Notification[] {
  return [...notifications].sort((a, b) => Number(b.timestamp) - Number(a.timestamp));
}

/**
 * Groups notifications per app the way the DMS notification center does:
 * newest first inside a group, groups ordered by highest urgency and then by
 * the most recent notification.
 */
export function groupNotifications(
  notifications: Notification[],
): NotificationGroup[] {
  const groups = new Map<string, Notification[]>();
  for (const notification of notifications) {
    const app = appLabel(notification);
    groups.set(app, [...(groups.get(app) ?? []), notification]);
  }

  return [...groups.entries()]
    .map(([appName, items]) => ({
      appName,
      notifications: newestFirst(items),
    }))
    .sort((a, b) => {
      const urgency = b.notifications[0].urgency - a.notifications[0].urgency;
      if (urgency !== 0) {
        return urgency;
      }
      return (
        Number(b.notifications[0].timestamp) -
        Number(a.notifications[0].timestamp)
      );
    });
}

export async function dismiss(notification: Notification): Promise<void> {
  await expectOk("dismiss", notification.id, notification.timestamp);
}

export async function invoke(
  notification: Notification,
  action: NotificationAction,
): Promise<void> {
  await expectOk(
    "invoke",
    notification.id,
    notification.timestamp,
    String(action.index),
    action.id,
  );
}

export async function clearApp(appName: string): Promise<void> {
  await expectOk("clearApp", appName);
}

export async function clearAll(): Promise<void> {
  await expectOk("clearAll");
}

async function expectOk(
  functionName: string,
  ...args: string[]
): Promise<void> {
  if ((await call(functionName, ...args)) !== "OK") {
    throw new Error(
      "Notification changed or is no longer available. Refresh the list.",
    );
  }
}
