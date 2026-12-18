import {
  Action,
  ActionPanel,
  BrowserExtension,
  closeMainWindow,
  Icon,
  List,
  open,
  type ImageLike,
} from "@vicinae/api";
import { useEffect, useState } from "react";

import { getFavicons } from "./favicons";
import { loadBookmarks, loadFolders, loadHistory, type Bookmark, type HistoryItem } from "./places";
import {
  getFirefoxProfiles,
  getStoredFirefoxProfile,
  initDatabase,
  Profile,
  setStoredFirefoxProfile,
} from "./utils";

const SEARCH_URL = "https://duckduckgo.com/?q=";

// The runtime supplies the bridge; the published SDK doesn't declare these fields yet.
type Tab = BrowserExtension.Tab & { browserLabel?: string };
type OmniBookmark = Omit<Bookmark, "domain"> & { browserId?: string; browserLabel?: string };
type BrowserBookmark = Omit<OmniBookmark, "folder"> & {
  browserId: string;
  browserLabel: string;
  folder: string[];
};
const { getBookmarks } = BrowserExtension as typeof BrowserExtension & {
  getBookmarks?: () => Promise<BrowserBookmark[]>;
};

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

function OpenUrlActions({ url, query }: { url: string; query: string }) {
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
      <Action.CopyToClipboard title="Copy URL" content={url} />
    </ActionPanel>
  );
}

export default function Command() {
  const [query, setQuery] = useState("");
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [currentProfile, setCurrentProfile] = useState("");
  const [source, setSource] = useState("all");
  const [bookmarks, setBookmarks] = useState<OmniBookmark[]>([]);
  const [loadingBookmarks, setLoadingBookmarks] = useState(!!getBookmarks);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [favicons, setFavicons] = useState<Map<string, string>>(new Map());
  const [loadingHistory, setLoadingHistory] = useState(false);

  // Tabs come from the browser bridge, independent of the selected profile.
  // There is no push event for tab changes, so poll; skip state updates when
  // nothing changed to avoid re-render churn.
  useEffect(() => {
    const load = async () => {
      try {
        const next: Tab[] = await BrowserExtension.getTabs();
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
              t.audible === next[i].audible,
          )
            ? prev
            : next
        );
      } catch {
        // bridge unavailable; keep the last known tabs
      }
    };
    void load();
    const id = setInterval(() => void load(), 2000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    if (!getBookmarks) return;
    void getBookmarks()
      .then((items) => {
        const sorted = items.sort((a, b) => b.dateAdded - a.dateAdded);
        setBookmarks(sorted.map((b) => ({ ...b, folder: b.folder.join(" / ") })));
      })
      .catch(() => setBookmarks([]))
      .finally(() => setLoadingBookmarks(false));
  }, []);

  useEffect(() => {
    void (async () => {
      const { profiles, defaultProfile } = await getFirefoxProfiles();
      const stored = await getStoredFirefoxProfile();
      setProfiles(profiles);
      setCurrentProfile(profiles.find((p) => p.path === stored)?.path ?? defaultProfile);
    })().catch(() => {
      // Firefox history is optional; the bridge works without a local profile.
    });
  }, []);

  useEffect(() => {
    if (!currentProfile) return;
    let cancelled = false;
    setLoadingHistory(true);
    setHistory([]);
    if (!getBookmarks) setBookmarks([]);
    void initDatabase(currentProfile)
      .then((db) => {
        try {
          if (cancelled) return;
          if (!getBookmarks) setBookmarks(loadBookmarks(db, loadFolders(db)));
          setHistory(loadHistory(db));
        } finally {
          db.close();
        }
      })
      .catch(() => {
        // A locked or missing places database must not hide bridge results.
      })
      .finally(() => {
        if (!cancelled) setLoadingHistory(false);
      });
    return () => {
      cancelled = true;
    };
  }, [currentProfile]);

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
  for (const { browserId, browserLabel } of [...bookmarks, ...tabs]) {
    if (browserId && browserLabel) browsers.set(browserId, browserLabel);
  }
  const localOnly = source.startsWith("profile:");
  const browserId = browsers.has(source) ? source : undefined;
  const showLabels = !browserId && browsers.size > 1;
  const matchesSource = (item: { browserId?: string }) =>
    localOnly ? !item.browserId : !browserId || item.browserId === browserId;
  const visibleTabs = tabs.filter(matchesSource);
  const visibleBookmarks = bookmarks.filter(matchesSource);
  const visibleHistory = browserId ? [] : history;

  const trimmed = query.trim();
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
      isLoading={loadingBookmarks || loadingHistory}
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
            <List.Dropdown.Section title={getBookmarks ? "Firefox History" : "Local Firefox Profiles"}>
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
              <Action.CopyToClipboard title="Copy URL" content={normalizeURL(trimmed)} />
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
              ...(tab.audible ? [{ icon: Icon.Speaker, tooltip: "Playing audio" }] : []),
              ...(showLabels && tab.browserLabel ? [{ tag: tab.browserLabel }] : []),
            ]}
            actions={
              <ActionPanel>
                <Action
                  title="Switch to Tab"
                  icon={Icon.ArrowRight}
                  onAction={async () => {
                    await closeMainWindow();
                    tab.focus();
                  }}
                />
                <Action
                  title="Close Tab"
                  icon={Icon.MinusCircle}
                  onAction={() => {
                    tab.close();
                  }}
                />
                {trimmed ? <SearchAction query={trimmed} /> : null}
                <Action.CopyToClipboard title="Copy URL" content={tab.url} />
              </ActionPanel>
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
              ...(showLabels && b.browserId ? [{ tag: browsers.get(b.browserId) }] : []),
            ]}
            actions={<OpenUrlActions url={b.url} query={trimmed} />}
          />
        ))}
      </List.Section>

      <List.Section title={`Firefox History (${visibleHistory.length})`}>
        {visibleHistory.map((item) => (
          <List.Item
            key={`history-${item.id}`}
            icon={iconFor(item.url, Icon.Globe01)}
            title={item.title}
            subtitle={item.url}
            actions={<OpenUrlActions url={item.url} query={trimmed} />}
          />
        ))}
      </List.Section>

      <List.EmptyView
        title="Nothing to search yet"
        description="Connect a browser to Vicinae and grant bookmark access, or select a Firefox profile."
        icon={Icon.MagnifyingGlass}
      />
    </List>
  );
}
