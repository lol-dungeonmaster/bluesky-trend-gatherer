import { state } from './state.js';
import { getDatabaseSizeStr, getLatestCaptureEpochMs, terminateDatabase, initDatabase } from './db.js';

export const MIN_DELAY = 75000;
export const MAX_DELAY = 105000;
export const INITIAL_CAPTURE_FALLBACK_MS = 1200;
const DB_SIZE_POLL_INTERVAL_MS = 30000;

export function formatBadgeCount(count) {
  const n = Number(count) || 0;
  if (n <= 0) return "";
  if (n < 1000) return n.toString();
  if (n < 100000) return `${Math.floor(n / 1000)}k`;
  return '99k+';
}

export function isPanelOpen() {
  if (state.isPanelOpen) return true;
  try {
    if (
      typeof browser !== "undefined" &&
      browser.extension &&
      typeof browser.extension.getViews === "function"
    ) {
      return browser.extension.getViews({ type: "popup" }).length > 0;
    }
  } catch (e) {}
  return false;
}

export function createIconImageData(isOn) {
  const canvas = document.createElement("canvas");
  canvas.width = 32;
  canvas.height = 32;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = isOn ? "#1185fe" : "#999999";
  ctx.beginPath();
  ctx.moveTo(6, 0);
  ctx.lineTo(26, 0);
  ctx.quadraticCurveTo(32, 0, 32, 6);
  ctx.lineTo(32, 26);
  ctx.quadraticCurveTo(32, 32, 26, 32);
  ctx.lineTo(6, 32);
  ctx.quadraticCurveTo(0, 32, 0, 26);
  ctx.lineTo(0, 6);
  ctx.quadraticCurveTo(0, 0, 6, 0);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = "white";
  ctx.lineWidth = 3;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(6, 25);
  ctx.lineTo(13, 17);
  ctx.lineTo(19, 21);
  ctx.lineTo(26, 11);
  ctx.stroke();
  ctx.fillStyle = "white";
  ctx.beginPath();
  ctx.moveTo(18, 10);
  ctx.lineTo(28, 10);
  ctx.lineTo(28, 20);
  ctx.closePath();
  ctx.fill();
  return ctx.getImageData(0, 0, 32, 32);
}

export async function updateIcon(forceSizeRefresh = false) {
  if (isPanelOpen()) {
    state.unreadEventCount = 0;
  }
  const unread = Number(state.unreadEventCount) || 0;
  const badgeText = formatBadgeCount(unread);
  browser.browserAction.setIcon({
    imageData: createIconImageData(Boolean(state.isActive))
  });
  browser.browserAction.setBadgeText({
    text: badgeText
  });
  if (badgeText) {
    browser.browserAction.setBadgeBackgroundColor({
      color: "#28a745"
    });
  }

  const now = Date.now();
  if (
    forceSizeRefresh ||
    !state.cachedDbSize ||
    state.cachedDbSize === "0 B" ||
    state.cachedDbSize === "0B" ||
    now - (state.lastDbSizeCheckTime || 0) >= DB_SIZE_POLL_INTERVAL_MS
  ) {
    state.cachedDbSize = await getDatabaseSizeStr();
    state.lastDbSizeCheckTime = now;
  }

  let avgStr = "∞";
  if (state.sessionEventCount >= 1 && state.sessionStartTime && state.lastEventTime) {
    const diffMs = state.lastEventTime - state.sessionStartTime;
    const avgSec = Math.round(diffMs / 1000 / state.sessionEventCount);
    avgStr = `${avgSec}s`;
  }
  let lastUpdateStr = "∞";
  if (state.lastUpdateDurationMs !== null) {
    lastUpdateStr = `${Math.round(state.lastUpdateDurationMs / 1000)}s`;
  }

  const dbCount = state.conn || state.eventCount > 0 ? state.eventCount : "Initializing...";

  let titleStr = `Bluesky Trend Gatherer (${state.isActive ? 'On' : 'Off'})\n`;
  titleStr += `Unread Events: ${unread}\n`;
  titleStr += `Session Events: ${state.sessionEventCount}\n`;
  titleStr += `Total DB Rows: ${dbCount}\n`;
  titleStr += `Database Size: ${state.cachedDbSize}\n`;
  titleStr += `Update Time (avg): ${avgStr}\n`;
  titleStr += `Last Update: ${lastUpdateStr}`;
  browser.browserAction.setTitle({
    title: titleStr
  });
}

export async function clearUnreadBadge() {
  state.unreadEventCount = 0;
  await updateIcon();
}

export async function incrementAndSaveCount() {
  state.eventCount++;
  state.sessionEventCount++;
  if (isPanelOpen()) {
    state.unreadEventCount = 0;
  } else {
    state.unreadEventCount = (state.unreadEventCount || 0) + 1;
  }
  const now = Date.now();
  if (!state.firstEventTime) state.firstEventTime = now;
  if (state.lastEventTime) {
    state.lastUpdateDurationMs = now - state.lastEventTime;
  } else {
    const diff = now - state.sessionStartTime;
    if (Math.round(diff / 1000) > 0) {
      state.lastUpdateDurationMs = diff;
    }
  }
  state.lastEventTime = now;
  await browser.storage.local.set({
    eventCount: state.eventCount
  });
  updateIcon();
}

export async function getBestBskyTab() {
  let tabs = await browser.tabs.query({
    url: "*://bsky.app/*"
  });
  tabs = tabs.filter(t => {
    try {
      return new URL(t.url).hostname === "bsky.app";
    } catch (e) {
      return false;
    }
  });
  if (tabs.length === 0) return null;
  tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  return tabs[0];
}

export async function triggerFlutter() {
  if (!state.isActive || !state.activeBskyTabId) return;
  try {
    const timeSinceLastUpdate = state.lastEventTime ? Date.now() - state.lastEventTime : Infinity;
    const timeSinceLastMigration = state.lastMigrationTime ? Date.now() - state.lastMigrationTime : Infinity;
    let skipReason = null;
    let skipAgeMs = 0;
    if (timeSinceLastUpdate <= 15000) {
      skipReason = "latest update";
      skipAgeMs = timeSinceLastUpdate;
    } else if (timeSinceLastMigration <= 15000) {
      skipReason = "tab targeting was migrated";
      skipAgeMs = timeSinceLastMigration;
    }
    if (skipReason) {
      let nextDelay = Math.floor(Math.random() * (MAX_DELAY - MIN_DELAY + 1)) + MIN_DELAY;
      nextDelay = nextDelay - skipAgeMs;
      state.totalScheduledDelayMs += nextDelay;
      console.log(`[${new Date().toISOString()}] [Monitor] Skipped fluttering because ${skipReason} was ${Math.round(skipAgeMs / 1000)}s ago. Next event in ${Math.round(nextDelay / 1000)}s.`);
      browser.alarms.create("flutterAlarm", {
        when: Date.now() + nextDelay
      });
      return;
    }
    await browser.tabs.sendMessage(state.activeBskyTabId, {
      command: "FLUTTER"
    });
    state.lastFlutterTime = Date.now();
    const nextDelay = Math.floor(Math.random() * (MAX_DELAY - MIN_DELAY + 1)) + MIN_DELAY;
    state.totalScheduledDelayMs += nextDelay;
    const ts = new Date().toISOString();
    console.log(`[${ts}] [Monitor] Fluttering (${state.activeBskyTabId}), next event in ${Math.round(nextDelay / 1000)}s`);
    browser.alarms.create("flutterAlarm", {
      when: Date.now() + nextDelay
    });
  } catch (e) {
    console.log(`[${new Date().toISOString()}] [Monitor] Target tab unresponsive. Auto-disabling.`);
    autoDisable();
  }
}

export async function stopMonitor() {
  browser.alarms.clear("flutterAlarm");
  if (state.initialFetchTimeoutId) {
    clearTimeout(state.initialFetchTimeoutId);
    state.initialFetchTimeoutId = null;
  }
  if (state.activeBskyTabId !== null) {
    state.activeBskyTabId = null;
    console.log(`[${new Date().toISOString()}] [Monitor] Stopped.`);
  }
  await terminateDatabase();
}

export async function autoDisable() {
  if (state.isActive) {
    state.isActive = false;
    updateIcon();
    await stopMonitor();
    console.log(`[${new Date().toISOString()}] [Monitor] Auto-disabled due to tab loss or crash.`);
  } else {
    await terminateDatabase();
  }
}

export async function startMonitor() {
  browser.alarms.clear("flutterAlarm");
  if (state.initialFetchTimeoutId) {
    clearTimeout(state.initialFetchTimeoutId);
    state.initialFetchTimeoutId = null;
  }
  state.activeBskyTabId = null;
  if (!state.conn) {
    await initDatabase();
  }
  await updateIcon(true);
  if (navigator.storage && navigator.storage.estimate) {
    try {
      const est = await navigator.storage.estimate();
      const usageMB = (est.usage / (1024 * 1024)).toFixed(2);
      const quotaMB = (est.quota / (1024 * 1024)).toFixed(2);
      const percent = (est.usage / est.quota * 100).toFixed(1);
      console.log(`[${new Date().toISOString()}] [Monitor] Started. Storage: ${usageMB}MB / ${quotaMB}MB (${percent}%)`);
    } catch (e) {
      console.log(`[${new Date().toISOString()}] [Monitor] Started.`);
    }
  } else {
    console.log(`[${new Date().toISOString()}] [Monitor] Started.`);
  }
  const bestTab = await getBestBskyTab();
  if (bestTab) {
    const latestDbMs = await getLatestCaptureEpochMs();
    const ageSinceLastDbEntry = latestDbMs ? Date.now() - latestDbMs : Infinity;
    const countBeforeFlutter = state.sessionEventCount;

    state.activeBskyTabId = bestTab.id;
    console.log(`[${new Date().toISOString()}] [Monitor] Targeted tab ${state.activeBskyTabId}`);
    await triggerFlutter();

    // If it has been > 15s since the last logged DB entry and the Bluesky tab was recently loaded
    // (so React Query's staleTime suppresses refetching on FLUTTER), fetch the tab's current trends immediately.
    if (ageSinceLastDbEntry > 15000 && state.isActive && state.activeBskyTabId === bestTab.id) {
      const targetTabId = bestTab.id;
      state.initialFetchTimeoutId = setTimeout(() => {
        state.initialFetchTimeoutId = null;
        if (state.isActive && state.activeBskyTabId === targetTabId && state.sessionEventCount === countBeforeFlutter) {
          console.log(`[${new Date().toISOString()}] [Monitor] Capturing currently displayed trends from tab ${targetTabId}.`);
          browser.tabs.sendMessage(targetTabId, {
            command: "FETCH_CURRENT_TRENDS"
          }).catch(() => {});
        }
      }, INITIAL_CAPTURE_FALLBACK_MS);
    }
  } else {
    autoDisable();
  }
}
