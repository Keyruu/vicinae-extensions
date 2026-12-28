import { useCallback, useEffect, useRef, useState } from "react";
import {
  Action,
  ActionPanel,
  Alert,
  Clipboard,
  Icon,
  Keyboard,
  List,
  closeMainWindow,
  confirmAlert,
  showToast,
  Toast,
} from "@vicinae/api";
import {
  clearAll,
  clearApp,
  defaultActionFirst,
  dismiss,
  formatReceived,
  groupNotifications,
  invoke,
  listNotifications,
  toMarkdown,
  toPlainText,
  urgencyLabel,
  type Notification,
} from "./backend";

// The detail toggle stays on shift+tab; the rest use the shared Vicinae
// shortcuts so they follow the user's own keybinding preferences.
const TOGGLE_DETAIL_SHORTCUT: Keyboard.Shortcut = {
  modifiers: ["shift"],
  key: "tab",
};
const CLEAR_APP_SHORTCUT: Keyboard.Shortcut = {
  modifiers: ["cmd", "alt"],
  key: "backspace",
};

const POLL_INTERVAL_MS = 3000;

export default function Notifications() {
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [isShowingDetail, setIsShowingDetail] = useState(false);

  // Only the newest request may update the list; a slower, older one would
  // bring back notifications that were just dismissed.
  const latestRequest = useRef(0);

  const load = useCallback(async () => {
    const request = ++latestRequest.current;
    try {
      const next = await listNotifications();
      if (request !== latestRequest.current) return;
      setNotifications((previous) =>
        JSON.stringify(previous) === JSON.stringify(next) ? previous : next,
      );
      setError("");
    } catch (cause) {
      if (request === latestRequest.current) throw cause;
    }
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      await load();
    } catch (cause) {
      setNotifications([]);
      setError(cause instanceof Error ? cause.message : "Unable to load notifications");
    } finally {
      setLoading(false);
    }
  }, [load]);

  // The bridge has no push events, so poll. A failed poll keeps the current list.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const schedule = () => {
      if (stopped) return;
      timer = setTimeout(() => void load().catch(() => {}).then(schedule), POLL_INTERVAL_MS);
    };
    void refresh().then(schedule);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [load, refresh]);

  async function perform(action: () => Promise<void>) {
    try {
      await action();
      await refresh();
    } catch (cause) {
      await showToast(Toast.Style.Failure, cause instanceof Error ? cause.message : "Notification action failed");
      await refresh();
    }
  }

  async function copyText(notification: Notification) {
    const text = [notification.summary, toPlainText(notification.body)]
      .filter(Boolean)
      .join("\n\n");
    await Clipboard.copy(text);
    await showToast(Toast.Style.Success, "Notification copied");
  }

  const groups = groupNotifications(notifications);

  return (
    <List
      isLoading={loading}
      isShowingDetail={isShowingDetail}
      searchBarPlaceholder="Search notifications..."
    >
      {groups.length === 0 && (
        <List.EmptyView
          title={error || (loading ? "Loading notifications..." : "No notifications")}
          description={error ? "Install and enable the Dux Shell bridge, then refresh." : loading ? undefined : "You're all caught up."}
          actions={<ActionPanel><Action title="Refresh" icon={Icon.ArrowClockwise} onAction={() => void refresh()} /></ActionPanel>}
        />
      )}
      {groups.map((group) => (
        <List.Section key={group.appName} title={group.appName} subtitle={`${group.notifications.length}`}>
          {group.notifications.map((notification) => (
            <List.Item
              key={`${notification.id}:${notification.timestamp}`}
              title={notification.summary || "Notification"}
              subtitle={toPlainText(notification.body).replace(/\s+/g, " ")}
              keywords={[group.appName]}
              icon={notification.icon || Icon.Bell}
              accessories={[{
                text: formatReceived(notification.timestamp),
                tooltip: new Date(Number(notification.timestamp)).toLocaleString(),
              }]}
              detail={
                <List.Item.Detail
                  markdown={
                    notification.body
                      ? toMarkdown(toPlainText(notification.body))
                      : undefined
                  }
                  metadata={
                    <List.Item.Detail.Metadata>
                      <List.Item.Detail.Metadata.Label
                        title="App"
                        text={group.appName}
                      />
                      <List.Item.Detail.Metadata.Label
                        title="Received"
                        text={new Date(
                          Number(notification.timestamp),
                        ).toLocaleString()}
                      />
                      <List.Item.Detail.Metadata.Label
                        title="Urgency"
                        text={urgencyLabel(notification.urgency)}
                      />
                      {notification.actions.length > 0 && (
                        <List.Item.Detail.Metadata.Label
                          title="Actions"
                          text={notification.actions
                            .map((action) => action.title)
                            .join(", ")}
                        />
                      )}
                    </List.Item.Detail.Metadata>
                  }
                />
              }
              actions={
                <ActionPanel>
                  {notification.actions.length > 0 && (
                    <ActionPanel.Section title="Actions">
                      {defaultActionFirst(notification.actions).map((action) => (
                        <Action key={`${action.index}:${action.id}`} title={action.title} onAction={() => void perform(async () => {
                          await invoke(notification, action);
                          await closeMainWindow();
                        })} />
                      ))}
                    </ActionPanel.Section>
                  )}
                  <ActionPanel.Section title="View">
                    <Action
                      title={isShowingDetail ? "Hide Details" : "Show Details"}
                      icon={Icon.Eye}
                      shortcut={TOGGLE_DETAIL_SHORTCUT}
                      onAction={() => setIsShowingDetail((shown) => !shown)}
                    />
                    <Action
                      title="Refresh"
                      icon={Icon.ArrowClockwise}
                      shortcut={Keyboard.Shortcut.Common.Refresh}
                      onAction={() => void refresh()}
                    />
                  </ActionPanel.Section>
                  <ActionPanel.Section title="Manage">
                    <Action
                      title="Copy Notification Text"
                      icon={Icon.CopyClipboard}
                      shortcut={Keyboard.Shortcut.Common.Copy}
                      onAction={() => void copyText(notification)}
                    />
                    <Action
                      title="Dismiss Notification"
                      icon={Icon.Trash}
                      style={Action.Style.Destructive}
                      shortcut={Keyboard.Shortcut.Common.Remove}
                      onAction={() => void perform(() => dismiss(notification))}
                    />
                    <Action
                      title={`Clear ${group.appName}`}
                      icon={Icon.Trash}
                      style={Action.Style.Destructive}
                      shortcut={CLEAR_APP_SHORTCUT}
                      onAction={() => void perform(() => clearApp(notification.appName))}
                    />
                    <Action
                      title="Clear All Notifications"
                      icon={Icon.Trash}
                      style={Action.Style.Destructive}
                      shortcut={Keyboard.Shortcut.Common.RemoveAll}
                      onAction={() => void perform(async () => {
                        if (await confirmAlert({
                          title: "Clear all notifications?",
                          message: "Every active notification is dismissed. This cannot be undone.",
                          primaryAction: { title: "Clear All", style: Alert.ActionStyle.Destructive },
                        })) {
                          await clearAll();
                        }
                      })}
                    />
                  </ActionPanel.Section>
                </ActionPanel>
              }
            />
          ))}
        </List.Section>
      ))}
    </List>
  );
}
