import {
  formatBadgeCount,
  isPanelOpen,
  createIconImageData,
  updateIcon,
  clearUnreadBadge,
  incrementAndSaveCount,
  getBestBskyTab,
  triggerFlutter,
  stopMonitor,
  autoDisable,
  startMonitor,
  MIN_DELAY,
  MAX_DELAY
} from '../src/background/monitor.js';

import { state } from '../src/background/state.js';
import { getDatabaseSizeStr, getLatestCaptureEpochMs, terminateDatabase, initDatabase } from '../src/background/db.js';

jest.mock('../src/background/state.js', () => ({
  state: {
    isActive: false,
    isPanelOpen: false,
    sessionEventCount: 0,
    unreadEventCount: 0,
    eventCount: 0,
    sessionStartTime: 0,
    lastEventTime: 0,
    lastDbSizeCheckTime: 0,
    lastUpdateDurationMs: null,
    conn: null,
    activeBskyTabId: null,
    initialFetchTimeoutId: null,
    totalScheduledDelayMs: 0,
    lastFlutterTime: 0,
    lastMigrationTime: 0,
    firstEventTime: 0,
    cachedDbSize: "0 B"
  }
}));

jest.mock('../src/background/db.js', () => ({
  getDatabaseSizeStr: jest.fn().mockResolvedValue("18.4 MB"),
  getLatestCaptureEpochMs: jest.fn().mockResolvedValue(null),
  terminateDatabase: jest.fn().mockResolvedValue(),
  initDatabase: jest.fn().mockResolvedValue()
}));

describe('monitor.js', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    global.browser = {
      browserAction: {
        setIcon: jest.fn(),
        setBadgeText: jest.fn(),
        setBadgeBackgroundColor: jest.fn(),
        setTitle: jest.fn()
      },
      storage: {
        local: {
          set: jest.fn().mockResolvedValue()
        }
      },
      tabs: {
        query: jest.fn().mockResolvedValue([]),
        sendMessage: jest.fn().mockResolvedValue()
      },
      alarms: {
        create: jest.fn(),
        clear: jest.fn()
      }
    };

    Object.defineProperty(global, 'navigator', {
      value: {
        storage: {
          estimate: jest.fn().mockResolvedValue({ usage: 1024 * 1024, quota: 1024 * 1024 * 10 })
        }
      },
      writable: true,
      configurable: true
    });

    Object.assign(state, {
      isActive: false,
      isPanelOpen: false,
      sessionEventCount: 0,
      unreadEventCount: 0,
      eventCount: 0,
      sessionStartTime: 0,
      lastEventTime: 0,
      lastDbSizeCheckTime: 0,
      lastUpdateDurationMs: null,
      conn: null,
      activeBskyTabId: null,
      totalScheduledDelayMs: 0,
      lastFlutterTime: 0,
      lastMigrationTime: 0,
      firstEventTime: 0,
      cachedDbSize: "0 B"
    });

    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      fillStyle: '',
      beginPath: jest.fn(),
      moveTo: jest.fn(),
      lineTo: jest.fn(),
      quadraticCurveTo: jest.fn(),
      closePath: jest.fn(),
      fill: jest.fn(),
      stroke: jest.fn(),
      getImageData: jest.fn().mockReturnValue('imagedata')
    });

    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  describe('formatBadgeCount', () => {
    it('clears badge at 0 and formats unread counts compactly as 1..999, 1k..99k, and 99k+', () => {
      expect(formatBadgeCount(0)).toBe('');
      expect(formatBadgeCount(null)).toBe('');
      expect(formatBadgeCount(-1)).toBe('');
      expect(formatBadgeCount(67)).toBe('67');
      expect(formatBadgeCount(999)).toBe('999');
      expect(formatBadgeCount(1000)).toBe('1k');
      expect(formatBadgeCount(1245)).toBe('1k');
      expect(formatBadgeCount(15999)).toBe('15k');
      expect(formatBadgeCount(99999)).toBe('99k');
      expect(formatBadgeCount(100000)).toBe('99k+');
    });
  });

  describe('createIconImageData', () => {
    it('creates icon when isOn is true or false', () => {
      expect(createIconImageData(true)).toBe('imagedata');
      expect(createIconImageData(false)).toBe('imagedata');
    });
  });

  describe('updateIcon', () => {
    it('handles inactive state and Initializing label when disconnected with 0 rows', async () => {
      state.isActive = false;
      state.conn = null;
      state.eventCount = 0;
      await updateIcon();
      expect(browser.browserAction.setIcon).toHaveBeenCalled();
      expect(browser.browserAction.setBadgeText).toHaveBeenCalledWith({ text: "" });
      expect(browser.browserAction.setTitle).toHaveBeenCalledWith(expect.objectContaining({
        title: expect.stringContaining('Total DB Rows: Initializing...')
      }));
    });

    it('displays unread count when > 0 and clears badge via clearUnreadBadge while preserving sessionEventCount', async () => {
      state.isActive = true;
      state.sessionEventCount = 500;
      state.unreadEventCount = 67;
      await updateIcon();
      expect(browser.browserAction.setBadgeText).toHaveBeenCalledWith({ text: "67" });
      expect(browser.browserAction.setBadgeBackgroundColor).toHaveBeenCalledWith({ color: "#28a745" });

      state.unreadEventCount = 1250;
      await updateIcon();
      expect(browser.browserAction.setBadgeText).toHaveBeenCalledWith({ text: "1k" });

      await clearUnreadBadge();
      expect(state.unreadEventCount).toBe(0);
      expect(state.sessionEventCount).toBe(500);
      expect(browser.browserAction.setBadgeText).toHaveBeenLastCalledWith({ text: "" });

      // Suppresses badge if panel is currently open
      state.unreadEventCount = 12;
      state.isPanelOpen = true;
      await updateIcon();
      expect(state.unreadEventCount).toBe(0);
      expect(browser.browserAction.setBadgeText).toHaveBeenLastCalledWith({ text: "" });
    });

    it('detects open popup via state.isPanelOpen or browser.extension.getViews fallback', () => {
      expect(isPanelOpen()).toBe(false);
      browser.extension = { getViews: jest.fn().mockReturnValue([{}]) };
      expect(isPanelOpen()).toBe(true);
      expect(browser.extension.getViews).toHaveBeenCalledWith({ type: "popup" });

      browser.extension = { getViews: jest.fn(() => { throw new Error("unsupported"); }) };
      expect(isPanelOpen()).toBe(false);

      state.isPanelOpen = true;
      expect(isPanelOpen()).toBe(true);
    });

    it('throttles getDatabaseSizeStr polling unless forced or stale', async () => {
      state.cachedDbSize = "18.4 MB";
      state.lastDbSizeCheckTime = Date.now();
      state.conn = {};
      state.eventCount = 4200;

      await updateIcon(false);
      expect(getDatabaseSizeStr).not.toHaveBeenCalled();
      expect(browser.browserAction.setTitle).toHaveBeenCalledWith(expect.objectContaining({
        title: expect.stringContaining('Total DB Rows: 4200')
      }));

      await updateIcon(true);
      expect(getDatabaseSizeStr).toHaveBeenCalledTimes(1);
    });

    it('calculates average and last update durations', async () => {
      state.sessionEventCount = 2;
      state.sessionStartTime = 1000;
      state.lastEventTime = 3000;
      state.lastUpdateDurationMs = 5000;
      state.eventCount = 10;
      await updateIcon();
      expect(browser.browserAction.setTitle).toHaveBeenCalledWith(expect.objectContaining({
        title: expect.stringContaining('Update Time (avg): 1s')
      }));
      expect(browser.browserAction.setTitle).toHaveBeenCalledWith(expect.objectContaining({
        title: expect.stringContaining('Last Update: 5s')
      }));
    });
  });

  describe('incrementAndSaveCount', () => {
    it('handles first event with diff > 0, diff <= 0, and subsequent events', async () => {
      const now = Date.now();
      state.firstEventTime = 0;
      state.lastEventTime = 0;
      state.sessionStartTime = now - 2000;
      await incrementAndSaveCount();
      expect(state.firstEventTime).toBeGreaterThan(0);
      expect(state.lastUpdateDurationMs).toBeGreaterThanOrEqual(2000);

      state.firstEventTime = 0;
      state.lastEventTime = 0;
      state.sessionStartTime = Date.now();
      await incrementAndSaveCount();

      state.firstEventTime = now - 5000;
      state.lastEventTime = now - 3000;
      await incrementAndSaveCount();
      expect(state.lastUpdateDurationMs).toBeGreaterThanOrEqual(3000);
      expect(state.unreadEventCount).toBe(3);

      // Events arriving while panel is open increment session/DB counts but keep unread badge empty
      state.isPanelOpen = true;
      browser.browserAction.setBadgeText.mockClear();
      await incrementAndSaveCount();
      expect(state.sessionEventCount).toBe(4);
      expect(state.unreadEventCount).toBe(0);
      expect(browser.browserAction.setBadgeText).toHaveBeenCalledWith({ text: "" });
    });
  });

  describe('getBestBskyTab', () => {
    it('filters non-bsky hostnames, handles empty list, and sorts by lastAccessed', async () => {
      browser.tabs.query.mockResolvedValue([
        { url: 'https://bsky.app/home', lastAccessed: 100 },
        { url: 'invalid-url', lastAccessed: 200 },
        { url: 'https://other.com/bsky.app', lastAccessed: 300 }
      ]);
      expect((await getBestBskyTab()).url).toBe('https://bsky.app/home');

      browser.tabs.query.mockResolvedValue([]);
      expect(await getBestBskyTab()).toBeNull();

      browser.tabs.query.mockResolvedValue([
        { url: 'https://bsky.app/old', lastAccessed: 100 },
        { url: 'https://bsky.app/none' },
        { url: 'https://bsky.app/new', lastAccessed: 300 }
      ]);
      expect((await getBestBskyTab()).url).toBe('https://bsky.app/new');
    });
  });

  describe('triggerFlutter', () => {
    beforeEach(() => {
      state.isActive = true;
      state.activeBskyTabId = 123;
    });

    it('handles early exits, skip conditions, normal flutter, and unresponsive tab', async () => {
      state.isActive = false;
      await triggerFlutter();
      expect(browser.alarms.create).not.toHaveBeenCalled();

      state.isActive = true;
      state.activeBskyTabId = null;
      await triggerFlutter();
      expect(browser.alarms.create).not.toHaveBeenCalled();

      state.activeBskyTabId = 123;
      state.lastEventTime = Date.now() - 5000;
      await triggerFlutter();
      expect(browser.tabs.sendMessage).not.toHaveBeenCalled();

      state.lastEventTime = 0;
      state.lastMigrationTime = Date.now() - 5000;
      await triggerFlutter();
      expect(browser.tabs.sendMessage).not.toHaveBeenCalled();

      state.lastEventTime = 0;
      state.lastMigrationTime = 0;
      await triggerFlutter();
      expect(browser.tabs.sendMessage).toHaveBeenCalledWith(123, { command: "FLUTTER" });

      state.lastEventTime = Date.now() - 20000;
      state.lastMigrationTime = Date.now() - 20000;
      await triggerFlutter();
      expect(browser.tabs.sendMessage).toHaveBeenCalledWith(123, { command: "FLUTTER" });

      browser.tabs.sendMessage.mockRejectedValue(new Error('tab closed'));
      await triggerFlutter();
      expect(state.isActive).toBe(false);
    });
  });

  describe('stopMonitor, autoDisable & startMonitor', () => {
    it('stops monitor and autoDisables cleanly', async () => {
      state.activeBskyTabId = 123;
      await stopMonitor();
      expect(browser.alarms.clear).toHaveBeenCalledWith("flutterAlarm");
      expect(state.activeBskyTabId).toBeNull();
      expect(terminateDatabase).toHaveBeenCalled();

      state.isActive = true;
      state.activeBskyTabId = 123;
      await autoDisable();
      expect(state.isActive).toBe(false);

      await autoDisable();
    });

    it('starts monitor across storage estimate branches, triggers FETCH_CURRENT_TRENDS when stale, and handles missing tab', async () => {
      jest.useFakeTimers();
      state.isActive = true;
      getLatestCaptureEpochMs.mockResolvedValue(null);
      browser.tabs.query.mockResolvedValue([{ id: 123, url: 'https://bsky.app/home' }]);
      await startMonitor();
      expect(initDatabase).toHaveBeenCalled();
      expect(state.activeBskyTabId).toBe(123);

      // Advance past INITIAL_CAPTURE_FALLBACK_MS -> triggers FETCH_CURRENT_TRENDS since sessionEventCount didn't change
      jest.advanceTimersByTime(1500);
      expect(browser.tabs.sendMessage).toHaveBeenCalledWith(123, { command: "FETCH_CURRENT_TRENDS" });

      // Skips FETCH_CURRENT_TRENDS when latest DB capture was < 15s ago and reuses open state.conn
      browser.tabs.sendMessage.mockClear();
      state.conn = {};
      getLatestCaptureEpochMs.mockResolvedValueOnce(Date.now() - 3000);
      await startMonitor();
      jest.advanceTimersByTime(1500);
      expect(browser.tabs.sendMessage).not.toHaveBeenCalledWith(123, { command: "FETCH_CURRENT_TRENDS" });

      // Clears pending initialFetchTimeoutId on stopMonitor
      getLatestCaptureEpochMs.mockResolvedValueOnce(null);
      await startMonitor();
      await stopMonitor();
      jest.useRealTimers();

      state.conn = null;
      navigator.storage.estimate.mockRejectedValue(new Error('storage error'));
      await startMonitor();

      delete global.navigator.storage;
      await startMonitor();

      browser.tabs.query.mockResolvedValue([]);
      await startMonitor();
      expect(state.isActive).toBe(false);
    });
  });
});
