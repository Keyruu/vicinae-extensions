import {
  BrowserExtension,
  LaunchType,
  LocalStorage,
  getPreferenceValues,
  showHUD,
  type LaunchProps,
} from "@vicinae/api";

const DEFAULT_MAX_AGE_MINUTES = 60;
const LAST_AUDIBLE_KEY = "lastAudible";

const tabKey = (tab: BrowserExtension.Tab) => `${tab.browserId}:${tab.id}`;

/**
 * Browsers only report whether a tab is audible right now, so remember when each
 * tab was last seen playing. Entries older than the cutoff no longer matter.
 */
async function trackLastAudible(
  tabs: BrowserExtension.Tab[],
  now: number,
  cutoff: number,
): Promise<Map<string, number>> {
  const stored = await LocalStorage.getItem<string>(LAST_AUDIBLE_KEY);
  const previous: [string, number][] = stored ? JSON.parse(stored) : [];
  const lastAudible = new Map(previous.filter(([, seen]) => seen >= cutoff));
  for (const tab of tabs) {
    if (tab.audible) lastAudible.set(tabKey(tab), now);
  }
  await LocalStorage.setItem(LAST_AUDIBLE_KEY, JSON.stringify([...lastAudible]));
  return lastAudible;
}

export default async function ReapStaleTabs(props: LaunchProps) {
  const prefs = getPreferenceValues<{ maxAgeMinutes?: string }>();
  const maxAgeMinutes =
    Number.parseInt(prefs.maxAgeMinutes ?? "", 10) || DEFAULT_MAX_AGE_MINUTES;
  const now = Date.now();
  const cutoff = now - maxAgeMinutes * 60_000;
  const tabs = await BrowserExtension.getTabs();
  const lastAudible = await trackLastAudible(tabs, now, cutoff);

  let closed = 0;
  for (const tab of tabs) {
    // 0 = the browser didn't report a last access time; never reap those.
    if (tab.active || tab.pinned || tab.audible || !tab.lastAccessed || tab.lastAccessed >= cutoff) {
      continue;
    }
    // Played sound within the max age, e.g. music that was just paused.
    if (lastAudible.has(tabKey(tab))) {
      continue;
    }
    tab.close();
    closed++;
  }

  if (props.launchType !== LaunchType.Background && closed > 0) {
    await showHUD(`Closed ${closed} stale tab${closed === 1 ? "" : "s"}`);
  }
}
