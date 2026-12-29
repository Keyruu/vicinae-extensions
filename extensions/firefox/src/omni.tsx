import {
  Action,
  ActionPanel,
  BrowserExtension,
  closeMainWindow,
  Icon,
  Keyboard,
  List,
  open,
  type ImageLike,
} from "@vicinae/api";
import { useCallback, useEffect, useRef, useState } from "react";

import { getFavicons } from "./favicons";
import { loadBookmarks, loadFolders, loadHistory } from "./places";
import {
  getFirefoxProfiles,
  getStoredFirefoxProfile,
  initDatabase,
  Profile,
  setStoredFirefoxProfile,
  showErrorToast,
} from "./utils";

const SEARCH_URL = "https://duckduckgo.com/?q=";
const HISTORY_DEBOUNCE_MS = 150;
// Browsers report tab changes back to Vicinae shortly after an action completes.
const TAB_SETTLE_MS = 300;

type Tab = BrowserExtension.Tab;
// Items without a browserId were read from the local Firefox profile.
type PageItem = {
  id: string;
  title: string;
  url: string;
  browserId?: string;
  browserLabel?: string;
};
type BookmarkItem = PageItem & { folder: string };

const NO_BOOKMARKS: BookmarkItem[] = [];

function isURL(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes(" ")) return false;
  return /^(?:https?|ftp):\/\/\S+$/i.test(trimmed) || /^(?:\w+\.)+\w{2,}(?:[/?#]\S*)?$/.test(trimmed);
}

function normalizeURL(url: string): string {
  const trimmed = url.trim();
  return /^\S+?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

function searchTarget(query: string): string {
  return isURL(query) ? normalizeURL(query) : `${SEARCH_URL}${encodeURIComponent(query)}`;
}

function SearchAction({ query }: { query: string }) {
  return (
    <Action
      title={`Search for "${query}"`}
      icon={Icon.MagnifyingGlass}
      shortcut={{ key: "enter", modifiers: ["shift"] }}
      onAction={async () => {
        await closeMainWindow();
        await open(searchTarget(query));
      }}
    />
  );
}

/**
 * Fallback panel used when no list item matches the current query,
 * so Enter searches the web instead of doing nothing.
 */
function SearchFallbackPanel({ query }: { query: string }) {
  return (
    <ActionPanel>
      <SearchAction query={query} />
    </ActionPanel>
  );
}

function CopyActions({ url, title }: { url: string; title?: string }) {
  return (
    <>
      <Action.CopyToClipboard
        title="Copy URL"
        content={url}
        shortcut={Keyboard.Shortcut.Common.Copy}
      />
      {title ? (
        <Action.CopyToClipboard
          title="Copy Title"
          content={title}
          shortcut={Keyboard.Shortcut.Common.CopyName}
        />
      ) : null}
    </>
  );
}

function RefreshAction({ onRefresh }: { onRefresh: () => void }) {
  return (
    <Action
      title="Refresh"
      icon={Icon.ArrowClockwise}
      shortcut={Keyboard.Shortcut.Common.Refresh}
      onAction={onRefresh}
    />
  );
}

function OpenUrlActions({
  url,
  title,
  query,
  onRefresh,
}: {
  url: string;
  title: string;
  query: string;
  onRefresh: () => void;
}) {
  return (
    <ActionPanel>
      <Action
        title="Open in Browser"
        icon={Icon.Globe01}
        onAction={async () => {
          await closeMainWindow();
          await open(url);
        }}
      />
      {query ? <SearchAction query={query} /> : null}
      <CopyActions url={url} title={title} />
      <RefreshAction onRefresh={onRefresh} />
    </ActionPanel>
  );
}

/** Shows the expected result right away; `null` removes the tab from the list. */
type RunTabAction = (
  failure: string,
  action: () => Promise<void>,
  expected?: Partial<Tab> | null,
) => Promise<void>;

function TabActions({
  tab,
  query,
  run,
  onRefresh,
}: {
  tab: Tab;
  query: string;
  run: RunTabAction;
  onRefresh: () => void;
}) {
  // The second action is bound to Shift+Enter, so it must never be a destructive one.
  return (
    <ActionPanel>
      <Action
        title="Switch to Tab"
        icon={Icon.ArrowRight}
        onAction={async () => {
          await closeMainWindow();
          tab.focus();
        }}
      />
      {query ? <SearchAction query={query} /> : null}
      <CopyActions url={tab.url} title={tab.title} />
      <Action
        title={tab.pinned ? "Unpin Tab" : "Pin Tab"}
        icon={tab.pinned ? Icon.PinDisabled : Icon.Pin}
        shortcut={Keyboard.Shortcut.Common.Pin}
        onAction={() =>
          run("Could not change pin", () => tab.setPinned(!tab.pinned), { pinned: !tab.pinned })
        }
      />
      <Action
        title={tab.muted ? "Unmute Tab" : "Mute Tab"}
        icon={tab.muted ? Icon.SpeakerOn : Icon.SpeakerOff}
        shortcut={{ modifiers: ["cmd"], key: "m" }}
        onAction={() =>
          run("Could not change mute", () => tab.setMuted(!tab.muted), { muted: !tab.muted })
        }
      />
      <Action
        title="Bookmark Tab"
        icon={Icon.Bookmark}
        shortcut={Keyboard.Shortcut.Common.Save}
        onAction={() => run("Could not bookmark tab", () => tab.bookmark())}
      />
      <Action
        title="Duplicate Tab"
        icon={Icon.Duplicate}
        shortcut={Keyboard.Shortcut.Common.Duplicate}
        onAction={() => run("Could not duplicate tab", () => tab.duplicate())}
      />
      <RefreshAction onRefresh={onRefresh} />
      <Action
        title="Close Tab"
        icon={Icon.Trash}
        style={Action.Style.Destructive}
        shortcut={Keyboard.Shortcut.Common.Remove}
        onAction={() =>
          run(
            "Could not close tab",
            () => BrowserExtension.closeTab(tab.browserId, tab.id),
            null,
          )
        }
      />
    </ActionPanel>
  );
}

export default function Command() {
  const [query, setQuery] = useState("");
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [currentProfile, setCurrentProfile] = useState("");
  const [source, setSource] = useState("all");
  // undefined until the bridge answers; empty when it has nothing to offer (older
  // Vicinae, no connected browser, no permission), which enables the local fallback.
  const [bridgeBookmarks, setBridgeBookmarks] = useState<BookmarkItem[]>();
  const [bridgeHistory, setBridgeHistory] = useState<PageItem[]>([]);
  const [hasBridgeHistory, setHasBridgeHistory] = useState<boolean>();
  const [searchingHistory, setSearchingHistory] = useState(false);
  const [localBookmarks, setLocalBookmarks] = useState<BookmarkItem[]>([]);
  const [localHistory, setLocalHistory] = useState<PageItem[]>([]);
  const [favicons, setFavicons] = useState<Map<string, string>>(new Map());
  const [loadingLocal, setLoadingLocal] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  const trimmed = query.trim();
  const localOnly = source.startsWith("profile:");
  const useLocalBookmarks = localOnly || bridgeBookmarks?.length === 0;
  const useLocalHistory = localOnly || hasBridgeHistory === false;
  const needsLocal = useLocalBookmarks || useLocalHistory;
  const bookmarks = useLocalBookmarks ? localBookmarks : (bridgeBookmarks ?? NO_BOOKMARKS);
  const history = useLocalHistory ? localHistory : bridgeHistory;

  // Tabs come from the browser bridge, independent of the selected profile.
  // There is no push event for tab changes, so poll; skip state updates when
  // nothing changed to avoid re-render churn.
  // Only the newest request counts: an older one could bring back a closed tab.
  const latestTabRequest = useRef(0);
  const loadTabs = useCallback(async () => {
    const request = ++latestTabRequest.current;
    try {
      const next = await BrowserExtension.getTabs();
      if (request !== latestTabRequest.current) return;
      setTabs((prev) =>
        prev.length === next.length &&
        prev.every(
          (t, i) =>
            t.id === next[i].id &&
            t.browserId === next[i].browserId &&
            t.browserLabel === next[i].browserLabel &&
            t.url === next[i].url &&
            t.title === next[i].title &&
            t.active === next[i].active &&
            t.pinned === next[i].pinned &&
            t.audible === next[i].audible &&
            t.muted === next[i].muted,
        )
          ? prev
          : next
      );
    } catch {
      // bridge unavailable; keep the last known tabs
    }
  }, []);

  useEffect(() => {
    void loadTabs();
    const id = setInterval(() => void loadTabs(), 2000);
    return () => clearInterval(id);
  }, [loadTabs]);

  const loadBridgeBookmarks = useCallback(async () => {
    try {
      const items = await BrowserExtension.getBookmarks();
      items.sort((a, b) => b.dateAdded - a.dateAdded);
      setBridgeBookmarks(items.map((b) => ({ ...b, folder: b.folder.join(" / ") })));
    } catch {
      setBridgeBookmarks((prev) => prev ?? []);
    }
  }, []);

  useEffect(() => void loadBridgeBookmarks(), [loadBridgeBookmarks, reloadKey]);

  const refresh = () => {
    void loadTabs();
    setReloadKey((key) => key + 1);
  };

  const runTabAction = async (
    tab: Tab,
    ...[failure, action, expected]: Parameters<RunTabAction>
  ) => {
    if (expected !== undefined) {
      latestTabRequest.current++;
      setTabs((prev) =>
        prev.flatMap((t) => {
          if (t.id !== tab.id || t.browserId !== tab.browserId) return [t];
          return expected ? [{ ...t, ...expected }] : [];
        }),
      );
    }
    try {
      await action();
    } catch (error) {
      // Older Vicinae versions, outdated browser extensions and missing permissions end up here.
      await loadTabs();
      await showErrorToast(failure, error instanceof Error ? error.message : String(error));
      return;
    }
    setTimeout(() => {
      void loadTabs();
      void loadBridgeBookmarks();
    }, TAB_SETTLE_MS);
  };

  // Recent pages decide whether the bridge offers history at all; an empty
  // search result alone must not trigger the local fallback.
  useEffect(() => {
    void (async () => {
      try {
        const recent = await BrowserExtension.searchHistory();
        setHasBridgeHistory(recent.length > 0);
      } catch {
        setHasBridgeHistory(false);
      }
    })();
  }, [reloadKey]);

  // The bridge caps results per browser, so let the browsers search their full history.
  useEffect(() => {
    if (!hasBridgeHistory) return;
    let cancelled = false;
    setSearchingHistory(true);
    const timer = setTimeout(
      async () => {
        try {
          const items = await BrowserExtension.searchHistory(trimmed);
          if (!cancelled) setBridgeHistory(items);
        } catch {
          // keep the last results
        } finally {
          if (!cancelled) setSearchingHistory(false);
        }
      },
      trimmed ? HISTORY_DEBOUNCE_MS : 0,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [hasBridgeHistory, trimmed, reloadKey]);

  useEffect(() => {
    void (async () => {
      const { profiles, defaultProfile } = await getFirefoxProfiles();
      const stored = await getStoredFirefoxProfile();
      setProfiles(profiles);
      setCurrentProfile(profiles.find((p) => p.path === stored)?.path ?? defaultProfile);
    })().catch(() => {
      // The local fallback is optional; the bridge works without a local profile.
    });
  }, []);

  useEffect(() => {
    if (!currentProfile || !needsLocal) return;
    let cancelled = false;
    setLoadingLocal(true);
    setLocalHistory([]);
    setLocalBookmarks([]);
    void initDatabase(currentProfile)
      .then((db) => {
        try {
          if (cancelled) return;
          setLocalBookmarks(loadBookmarks(db, loadFolders(db)));
          setLocalHistory(loadHistory(db));
        } finally {
          db.close();
        }
      })
      .catch(() => {
        // A locked or missing places database must not hide bridge results.
      })
      .finally(() => {
        if (!cancelled) setLoadingLocal(false);
      });
    return () => {
      cancelled = true;
    };
  }, [currentProfile, needsLocal, reloadKey]);

  useEffect(() => {
    if (!currentProfile) return;
    let cancelled = false;
    const hosts = bookmarks.map(({ url }) => (URL.canParse(url) ? new URL(url).hostname : ""));
    void getFavicons(currentProfile, hosts)
      .catch(() => new Map<string, string>())
      .then((icons) => {
        if (!cancelled) setFavicons(icons);
      });
    return () => {
      cancelled = true;
    };
  }, [currentProfile, bookmarks]);

  const browsers = new Map<string, string>();
  for (const { browserId, browserLabel } of [...tabs, ...(bridgeBookmarks ?? []), ...bridgeHistory]) {
    if (browserId && browserLabel) browsers.set(browserId, browserLabel);
  }
  const browserId = browsers.has(source) ? source : undefined;
  const showLabels = !browserId && browsers.size > 1;
  const matchesSource = (item: { browserId?: string }) =>
    localOnly ? !item.browserId : !browserId || item.browserId === browserId;
  const visibleTabs = tabs.filter(matchesSource);
  const visibleBookmarks = bookmarks.filter(matchesSource);
  const visibleHistory = history.filter(matchesSource);

  const iconFor = (url: string, fallback: ImageLike) => {
    try {
      return favicons.get(new URL(url).hostname) ?? fallback;
    } catch {
      return fallback;
    }
  };

  return (
    <List
      // Explicitly keep builtin fuzzy filtering while tracking the query
      // for the search fallback.
      filtering={true}
      isLoading={!bridgeBookmarks || hasBridgeHistory === undefined || searchingHistory || loadingLocal}
      onSearchTextChange={setQuery}
      searchBarPlaceholder="Search tabs, bookmarks, history, or the web"
      searchBarAccessory={
        <List.Dropdown
          tooltip="Browser or Firefox profile"
          value={localOnly || browserId ? source : "all"}
          onChange={(value) => {
            setSource(value);
            if (value.startsWith("profile:")) {
              const profile = value.slice("profile:".length);
              setCurrentProfile(profile);
              void setStoredFirefoxProfile(profile);
            }
          }}
        >
          <List.Dropdown.Item title="All Browsers" value="all" />
          {[...browsers].map(([id, label]) => (
            <List.Dropdown.Item key={id} title={label} value={id} />
          ))}
          {profiles.length > 0 && (
            <List.Dropdown.Section title="Local Firefox Profiles">
              {profiles.map((profile) => (
                <List.Dropdown.Item
                  key={profile.path}
                  icon={Icon.Person}
                  title={profile.name || profile.path}
                  value={`profile:${profile.path}`}
                />
              ))}
            </List.Dropdown.Section>
          )}
        </List.Dropdown>
      }
      actions={trimmed ? <SearchFallbackPanel query={trimmed} /> : undefined}
    >
      {trimmed && isURL(trimmed) ? (
        <List.Item
          key="open-url"
          icon={Icon.Link}
          title={`Open ${normalizeURL(trimmed)}`}
          subtitle="URL"
          actions={
            <ActionPanel>
              <Action
                title="Open URL"
                icon={Icon.Link}
                onAction={async () => {
                  await closeMainWindow();
                  await open(normalizeURL(trimmed));
                }}
              />
              <CopyActions url={normalizeURL(trimmed)} />
            </ActionPanel>
          }
        />
      ) : null}

      <List.Section title={`Open Tabs (${visibleTabs.length})`}>
        {visibleTabs.map((tab) => (
          <List.Item
            key={`tab-${tab.browserId}-${tab.id}`}
            icon={iconFor(tab.url, Icon.AppWindow)}
            active={tab.active}
            title={tab.title ?? tab.url}
            subtitle={tab.url}
            accessories={[
              ...(tab.pinned ? [{ icon: Icon.Pin, tooltip: "Pinned tab" }] : []),
              ...(tab.muted ? [{ icon: Icon.SpeakerOff, tooltip: "Muted" }] : []),
              ...(tab.audible && !tab.muted ? [{ icon: Icon.Speaker, tooltip: "Playing audio" }] : []),
              ...(showLabels && tab.browserLabel ? [{ tag: tab.browserLabel }] : []),
            ]}
            actions={
              <TabActions
                tab={tab}
                query={trimmed}
                run={(...args) => runTabAction(tab, ...args)}
                onRefresh={refresh}
              />
            }
          />
        ))}
      </List.Section>

      <List.Section title={`Bookmarks (${visibleBookmarks.length})`}>
        {visibleBookmarks.map((b) => (
          <List.Item
            key={`bookmark-${b.browserId ?? "local"}-${b.id}`}
            icon={iconFor(b.url, Icon.Bookmark)}
            title={b.title || b.url}
            subtitle={b.url}
            accessories={[
              ...(b.folder ? [{ icon: Icon.Folder, tag: b.folder }] : []),
              ...(showLabels && b.browserLabel ? [{ tag: b.browserLabel }] : []),
            ]}
            actions={
              <OpenUrlActions url={b.url} title={b.title} query={trimmed} onRefresh={refresh} />
            }
          />
        ))}
      </List.Section>

      <List.Section title={`History (${visibleHistory.length})`}>
        {visibleHistory.map((item) => (
          <List.Item
            key={`history-${item.browserId ?? "local"}-${item.id}`}
            icon={iconFor(item.url, Icon.Globe01)}
            title={item.title || item.url}
            subtitle={item.url}
            accessories={showLabels && item.browserLabel ? [{ tag: item.browserLabel }] : []}
            actions={
              <OpenUrlActions
                url={item.url}
                title={item.title}
                query={trimmed}
                onRefresh={refresh}
              />
            }
          />
        ))}
      </List.Section>

      <List.EmptyView
        title="Nothing to search yet"
        description="Connect a browser to Vicinae and grant bookmark and history access, or select a Firefox profile."
        icon={Icon.MagnifyingGlass}
      />
    </List>
  );
}
