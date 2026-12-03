// Set up globals BEFORE importing anything
Object.defineProperty(global, 'crypto', {
  value: {
    subtle: {
      digest: jest.fn().mockImplementation(async () => {
        const res = new Uint8Array(20);
        res.fill(1);
        return res.buffer;
      })
    }
  }
});
global.TextEncoder = class {
  encode(str) { return Buffer.from(str); }
};
global.TextDecoder = class {
  decode(data) { return data.toString(); }
};

if (typeof global.ReadableStream === 'undefined') {
  const { ReadableStream } = require('stream/web');
  global.ReadableStream = ReadableStream;
}

const listeners = {};
global.browser = {
  storage: {
    local: {
      get: jest.fn().mockResolvedValue({ eventCount: 42 }),
      set: jest.fn().mockResolvedValue({}),
      remove: jest.fn().mockResolvedValue({})
    }
  },
  alarms: {
    onAlarm: { addListener: jest.fn(cb => (listeners.onAlarm = cb)) },
    create: jest.fn(),
    clear: jest.fn()
  },
  tabs: {
    onActivated: { addListener: jest.fn(cb => (listeners.onActivated = cb)) },
    onRemoved: { addListener: jest.fn(cb => (listeners.onRemoved = cb)) },
    onReplaced: { addListener: jest.fn(cb => (listeners.onReplaced = cb)) },
    get: jest.fn(),
    query: jest.fn().mockResolvedValue([]),
    update: jest.fn().mockResolvedValue({ windowId: 1 }),
    create: jest.fn()
  },
  webRequest: {
    onBeforeSendHeaders: { addListener: jest.fn(cb => (listeners.onBeforeSendHeaders = cb)) },
    onHeadersReceived: { addListener: jest.fn(cb => (listeners.onHeadersReceived = cb)) },
    onBeforeRequest: { addListener: jest.fn(cb => (listeners.onBeforeRequest = cb)) },
    filterResponseData: jest.fn()
  },
  runtime: {
    onConnect: { addListener: jest.fn(cb => (listeners.onConnect = cb)) },
    onMessage: { addListener: jest.fn(cb => (listeners.onMessage = cb)) },
    sendMessage: jest.fn().mockResolvedValue(),
    getURL: jest.fn(path => `moz-extension://id/${path}`),
    openOptionsPage: jest.fn()
  },
  windows: {
    update: jest.fn()
  },
  downloads: {
    download: jest.fn().mockResolvedValue(123),
    onChanged: {
      addListener: jest.fn(cb => (listeners.onDownloadChanged = cb)),
      removeListener: jest.fn()
    }
  }
};
global.URL.createObjectURL = jest.fn().mockReturnValue('blob:url');
global.URL.revokeObjectURL = jest.fn();
global.Blob = class Blob {
  constructor(content, options) {
    this.content = content;
    this.options = options;
  }
};

import { state } from '../src/background/state.js';
import * as db from '../src/background/db.js';
import * as monitor from '../src/background/monitor.js';
import * as parquetWasm from 'parquet-wasm/esm/parquet_wasm.js';
import * as apacheArrow from 'apache-arrow';

jest.mock('../src/background/state.js', () => ({
  state: {
    isActive: false,
    isPanelOpen: false,
    isInitializing: false,
    isBusy: false,
    sessionEventCount: 0,
    unreadEventCount: 0,
    uncheckpointedCount: 0,
    capturesSinceRecycle: 0,
    conn: null,
    eventCount: 0,
    activeBskyTabId: null,
    lastMigrationTime: 0,
    activeAuthHeaders: null,
    hasCheckedAuth: false,
    isLoggedIn: false,
    currentRateLimit: null,
    longevityState: {},
    previousTopics: new Set(),
    lastEventTime: 0,
    lastFlutterTime: 0,
    lastRawJsonString: null,
    lastPayloadHash: null,
    cachedDbSize: "0 B",
    lastDbSizeCheckTime: 0
  }
}));

jest.mock('../src/background/db.js', () => ({
  sqlString: jest.fn(s => "'" + String(s ?? "").replace(/\x00/g, "").replace(/'/g, "''") + "'"),
  initParquet: jest.fn().mockResolvedValue(),
  extractRowCount: jest.fn(res => {
    if (!res || !res.toArray) return 0;
    const rows = res.toArray();
    if (!rows.length) return 0;
    const r = rows[0].toJSON ? rows[0].toJSON() : rows[0];
    return Number(r.c ?? r.count ?? Object.values(r)[0] ?? 0) || 0;
  }),
  getTableBounds: jest.fn(),
  persistLongevityBatch: jest.fn().mockResolvedValue(),
  rebuildLongevityState: jest.fn().mockResolvedValue(),
  getDatabaseSizeStr: jest.fn().mockResolvedValue("18.4 MB"),
  wipeDatabaseFiles: jest.fn().mockResolvedValue(),
  replaceMainDatabaseFromStaging: jest.fn().mockResolvedValue(true),
  isFatalDatabaseError: jest.fn(err => {
    const msg = String((err && err.message) || err || "");
    return (
      msg.includes("database has been invalidated") ||
      msg.includes("FATAL Error") ||
      msg.includes("Failed to create checkpoint")
    );
  }),
  recoverDatabase: jest.fn().mockResolvedValue(false),
  terminateDatabase: jest.fn().mockResolvedValue(),
  initDatabase: jest.fn().mockResolvedValue()
}));

jest.mock('../src/background/auth.js', () => ({
  bootstrapAppPassword: jest.fn(),
  fetchWithAuth: jest.fn()
}));

jest.mock('../src/background/analysis.js', () => ({
  analyzeTopActorThread: jest.fn().mockResolvedValue(true)
}));

jest.mock('../src/background/monitor.js', () => ({
  updateIcon: jest.fn().mockResolvedValue(),
  clearUnreadBadge: jest.fn().mockResolvedValue(),
  incrementAndSaveCount: jest.fn(),
  getBestBskyTab: jest.fn().mockResolvedValue(null),
  triggerFlutter: jest.fn(),
  stopMonitor: jest.fn(),
  autoDisable: jest.fn(),
  startMonitor: jest.fn(),
  MIN_DELAY: 75000,
  MAX_DELAY: 105000
}));

jest.mock('parquet-wasm/esm/parquet_wasm.js', () => ({
  readParquet: jest.fn(),
  writeParquet: jest.fn().mockReturnValue(new Uint8Array([80, 65, 82, 49])),
  transformParquetStream: jest.fn(async rbStream => {
    const reader = rbStream.getReader();
    while (true) {
      const { done } = await reader.read();
      if (done) break;
    }
    return new global.ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([80, 65, 82, 49]));
        controller.close();
      }
    });
  }),
  Table: {
    fromIPCStream: jest.fn(() => ({
      recordBatches: () => [{ batch: 1 }],
      free: jest.fn()
    }))
  },
  WriterPropertiesBuilder: class {
    setCompression() { return this; }
    setMaxRowGroupSize() { return this; }
    build() { return {}; }
  },
  Compression: { ZSTD: 'ZSTD' }
}));

jest.mock('apache-arrow', () => ({
  tableFromIPC: jest.fn(),
  tableToIPC: jest.fn().mockReturnValue(new Uint8Array([1, 2, 3])),
  tableFromArrays: jest.fn(cols => cols),
  vectorFromArray: jest.fn(arr => arr),
  Utf8: class {},
  Bool: class {},
  Table: class { constructor(args) { Object.assign(this, args); } }
}));

describe('index.js full coverage', () => {
  let indexExports;

  beforeAll(() => {
    indexExports = require('../src/background/index.js');
  });

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    state.isBusy = false;
    state.isInitializing = false;
    state.uncheckpointedCount = 0;
    state.capturesSinceRecycle = 0;
    state.lastPayloadHash = null;
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('handles alarms, tabs, and header listeners', async () => {
    await new Promise(process.nextTick);
    listeners.onAlarm({ name: "flutterAlarm" });
    expect(monitor.triggerFlutter).toHaveBeenCalled();
    listeners.onAlarm({ name: "other" });

    state.isActive = false;
    await listeners.onActivated({ tabId: 100 });

    state.isActive = true;
    global.browser.tabs.get.mockRejectedValueOnce(new Error("No tab"));
    await listeners.onActivated({ tabId: 101 });

    global.browser.tabs.get.mockResolvedValueOnce({ id: 102, url: "https://bsky.app/home" });
    await listeners.onActivated({ tabId: 102 });
    expect(state.activeBskyTabId).toBe(102);

    global.browser.tabs.get.mockResolvedValueOnce({ id: 102, url: "https://bsky.app/home" });
    await listeners.onActivated({ tabId: 102 });

    global.browser.tabs.get.mockResolvedValueOnce({ id: 103, url: "invalid-url" });
    await listeners.onActivated({ tabId: 103 });

    global.browser.tabs.get.mockResolvedValueOnce(null);
    await listeners.onActivated({ tabId: 104 });

    global.browser.tabs.get.mockResolvedValueOnce({ id: 105 });
    await listeners.onActivated({ tabId: 105 });

    state.activeBskyTabId = 200;
    monitor.getBestBskyTab.mockResolvedValueOnce(null);
    await listeners.onRemoved(200);
    expect(monitor.autoDisable).toHaveBeenCalled();

    monitor.getBestBskyTab.mockResolvedValueOnce({ id: 201 });
    await listeners.onRemoved(200);
    expect(state.activeBskyTabId).toBe(201);
    await listeners.onRemoved(999);
    state.isActive = false;
    await listeners.onRemoved(201);

    state.isActive = true;
    state.activeBskyTabId = 300;
    listeners.onReplaced(301, 300);
    expect(state.activeBskyTabId).toBe(301);
    listeners.onReplaced(302, 999);
    state.isActive = false;
    listeners.onReplaced(303, 301);

    state.activeAuthHeaders = true;
    expect(listeners.onBeforeSendHeaders({ url: "https://example.com/xrpc/other", requestHeaders: [] }).requestHeaders).toEqual([]);

    state.activeAuthHeaders = false;
    listeners.onBeforeSendHeaders({
      url: "https://example.com/xrpc/getTrendingTopics",
      requestHeaders: [
        { name: "Authorization", value: "Bearer token" },
        { name: "x-bsky-client", value: "client1" },
        { name: "User-Agent", value: "ua1" }
      ]
    });
    expect(state.activeAuthHeaders.Authorization).toBe("Bearer token");

    listeners.onBeforeSendHeaders({
      url: "https://example.com/xrpc/getTrendingTopics",
      requestHeaders: [{ name: "Authorization", value: "Basic token" }]
    });

    state.isActive = false;
    expect(listeners.onHeadersReceived({ url: "", method: "GET", responseHeaders: [] })).toEqual({});
    state.isActive = true;
    expect(listeners.onHeadersReceived({ url: "app.bsky.unspecced.getTrends", method: "OPTIONS", responseHeaders: [] })).toEqual({});

    listeners.onHeadersReceived({
      url: "app.bsky.unspecced.getTrends",
      method: "GET",
      responseHeaders: [
        { name: "RateLimit-Remaining", value: "100" },
        { name: "RateLimit-Limit", value: "1000" },
        { name: "RateLimit-Reset", value: "0" },
        { name: "RateLimit-Policy", value: "something;w=60" }
      ]
    });
    expect(state.isLoggedIn).toBe(true);

    listeners.onHeadersReceived({
      url: "app.bsky.unspecced.getTrends",
      method: "GET",
      responseHeaders: [{ name: "RateLimit-Policy", value: "invalid" }]
    });
    expect(state.isLoggedIn).toBe(false);
  });

  it('onBeforeRequest handles batched checkpointing, burst dedup, self-heal, and periodic worker recycle', async () => {
    state.isActive = false;
    expect(listeners.onBeforeRequest({ url: "", method: "GET" })).toEqual({});
    state.isActive = true;
    expect(listeners.onBeforeRequest({ url: "app.bsky.unspecced.getTrends", method: "OPTIONS" })).toEqual({});

    const mockFilter = {
      ondata: null,
      onstop: null,
      write: jest.fn(),
      disconnect: jest.fn()
    };
    global.browser.webRequest.filterResponseData.mockReturnValue(mockFilter);

    state.conn = {
      query: jest.fn().mockResolvedValue()
    };
    state.lastFlutterTime = Date.now() - 6000;
    state.lastEventTime = Date.now() - 90000;
    state.previousTopics = new Set(["t1", "dropped_topic"]);
    state.longevityState = { t1: 500, dropped_topic: 250 };
    state.uncheckpointedCount = indexExports.CHECKPOINT_INTERVAL - 1;
    state.capturesSinceRecycle = indexExports.WORKER_RECYCLE_INTERVAL - 1;

    listeners.onBeforeRequest({ url: "https://bsky.network/xrpc/app.bsky.unspecced.getTrends?viewer=did:plc:1", requestId: "req1" });
    mockFilter.ondata({ data: Buffer.from(JSON.stringify([{ topic: "t1", link: "/a" }, { topic: "t2", link: "/b" }])) });
    await mockFilter.onstop();

    expect(db.persistLongevityBatch).toHaveBeenCalled();
    expect(state.conn.query).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO trends"));
    expect(state.conn.query).toHaveBeenCalledWith("CHECKPOINT");
    expect(db.terminateDatabase).toHaveBeenCalled();
    expect(db.initDatabase).toHaveBeenCalledWith(true);

    // Burst deduplication (< 5000ms with identical hash skips DB write)
    state.lastEventTime = Date.now() - 1000;
    state.conn.query.mockClear();
    listeners.onBeforeRequest({ url: "https://bsky.app/xrpc/app.bsky.unspecced.getTrends", requestId: "req_dup" });
    mockFilter.ondata({ data: Buffer.from(JSON.stringify([{ topic: "t1", link: "/a" }])) });
    await mockFilter.onstop();
    expect(state.conn.query).not.toHaveBeenCalled();

    // Self-heal when conn is null
    state.lastPayloadHash = null;
    state.conn = null;
    state.lastFlutterTime = 0;
    state.lastEventTime = 0;
    listeners.onBeforeRequest({ url: "https://bsky.app/xrpc/app.bsky.unspecced.getTrends", requestId: "req_noconn" });
    mockFilter.ondata({ data: Buffer.from(JSON.stringify({ topics: [{ topic: "t3", link: "/c" }] })) });
    await mockFilter.onstop();
    expect(db.initDatabase).toHaveBeenCalled();

    // Empty & invalid bodies
    listeners.onBeforeRequest({ url: "https://bsky.network/xrpc/app.bsky.unspecced.getTrends", requestId: "req_empty" });
    await mockFilter.onstop();

    listeners.onBeforeRequest({ url: "https://bsky.network/xrpc/app.bsky.unspecced.getTrends", requestId: "req_ws" });
    mockFilter.ondata({ data: Buffer.from("   ") });
    await mockFilter.onstop();

    listeners.onBeforeRequest({ url: "https://bsky.network/xrpc/app.bsky.unspecced.getTrends", requestId: "req_bad" });
    mockFilter.ondata({ data: Buffer.from("invalid json") });
    await mockFilter.onstop();

    listeners.onBeforeRequest({ url: "https://bsky.network/xrpc/app.bsky.unspecced.getTrends", requestId: "req_obj" });
    mockFilter.ondata({ data: Buffer.from(JSON.stringify({ trends: [{ topic: "t4", link: "/d" }] })) });
    state.conn = { query: jest.fn().mockResolvedValue() };
    state.lastFlutterTime = Date.now() - 1000;
    await mockFilter.onstop();

    listeners.onBeforeRequest({ url: "https://bsky.network/xrpc/app.bsky.unspecced.getTrends", requestId: "req_nonarr" });
    mockFilter.ondata({ data: Buffer.from(JSON.stringify({ other: true })) });
    await mockFilter.onstop();

    // Fatal invalidation during INSERT self-heals and retries once
    const healedConn = { query: jest.fn().mockResolvedValue() };
    state.conn = {
      query: jest.fn().mockRejectedValueOnce(new Error("FATAL Error: Failed: database has been invalidated"))
    };
    state.lastPayloadHash = null;
    state.lastEventTime = 0;
    db.recoverDatabase.mockImplementationOnce(async () => {
      state.conn = healedConn;
      return true;
    });
    listeners.onBeforeRequest({ url: "https://bsky.network/xrpc/app.bsky.unspecced.getTrends", requestId: "req_heal_ins" });
    mockFilter.ondata({ data: Buffer.from(JSON.stringify([{ topic: "t5", link: "/e" }])) });
    await mockFilter.onstop();
    expect(db.recoverDatabase).toHaveBeenCalledWith(true);
    expect(healedConn.query).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO trends"));

    // Non-fatal INSERT error rethrows cleanly without recovery
    state.conn = { query: jest.fn().mockRejectedValueOnce(new Error("syntax err")) };
    state.lastPayloadHash = null;
    state.lastEventTime = 0;
    listeners.onBeforeRequest({ url: "https://bsky.network/xrpc/app.bsky.unspecced.getTrends", requestId: "req_nonfatal_ins" });
    mockFilter.ondata({ data: Buffer.from(JSON.stringify([{ topic: "t6", link: "/f" }])) });
    await mockFilter.onstop();

    // Fatal CHECKPOINT OOM self-heals after WAL commit without dropping capture
    state.conn = {
      query: jest.fn()
        .mockResolvedValueOnce() // INSERT
        .mockRejectedValueOnce(new Error("FATAL Error: Failed to create checkpoint"))
    };
    state.uncheckpointedCount = indexExports.CHECKPOINT_INTERVAL - 1;
    state.lastPayloadHash = null;
    state.lastEventTime = 0;
    db.recoverDatabase.mockResolvedValueOnce(true);
    listeners.onBeforeRequest({ url: "https://bsky.network/xrpc/app.bsky.unspecced.getTrends", requestId: "req_heal_ckpt" });
    mockFilter.ondata({ data: Buffer.from(JSON.stringify([{ topic: "t7", link: "/g" }])) });
    await mockFilter.onstop();
    expect(db.recoverDatabase).toHaveBeenCalledWith(true);

    // Non-fatal CHECKPOINT error rethrows cleanly
    state.conn = {
      query: jest.fn()
        .mockResolvedValueOnce() // INSERT
        .mockRejectedValueOnce(new Error("transient io err"))
    };
    state.uncheckpointedCount = indexExports.CHECKPOINT_INTERVAL - 1;
    state.lastPayloadHash = null;
    state.lastEventTime = 0;
    listeners.onBeforeRequest({ url: "https://bsky.network/xrpc/app.bsky.unspecced.getTrends", requestId: "req_err_ckpt" });
    mockFilter.ondata({ data: Buffer.from(JSON.stringify([{ topic: "t8", link: "/h" }])) });
    await mockFilter.onstop();
  });

  it('handles UI & state messages (AUTH, ANALYZE, OPTIONS, STATE, NAVIGATE)', async () => {
    expect((await listeners.onMessage({ command: "AUTH_CREDENTIALS_UPDATED" })).status).toBe("updating");
    expect((await listeners.onMessage({ command: "ANALYZE_THREAD", topic: "t1", actorDid: "d1" })).success).toBe(true);

    global.browser.tabs.query.mockResolvedValueOnce([]);
    state.activeBskyTabId = null;
    await listeners.onMessage({ command: "OPEN_OPTIONS_PAGE" });

    global.browser.tabs.query.mockResolvedValueOnce([{ id: 1, windowId: 2 }]);
    await listeners.onMessage({ command: "OPEN_OPTIONS_PAGE" });

    global.browser.tabs.query.mockResolvedValueOnce([]);
    state.activeBskyTabId = 10;
    global.browser.tabs.get.mockResolvedValueOnce({ windowId: 3, index: 0 });
    await listeners.onMessage({ command: "OPEN_OPTIONS_PAGE" });

    global.browser.tabs.query.mockResolvedValueOnce([]);
    state.activeBskyTabId = 10;
    global.browser.tabs.get.mockResolvedValueOnce({ windowId: undefined, index: 0 });
    await listeners.onMessage({ command: "OPEN_OPTIONS_PAGE" });

    global.browser.tabs.query.mockRejectedValueOnce(new Error("err"));
    await listeners.onMessage({ command: "OPEN_OPTIONS_PAGE" });

    let disconnectCb = null;
    listeners.onConnect({ name: "other-port" });
    expect(state.isPanelOpen).toBe(false);
    listeners.onConnect({
      name: "popup-panel",
      onDisconnect: { addListener: cb => { disconnectCb = cb; } }
    });
    expect(state.isPanelOpen).toBe(true);
    expect(monitor.clearUnreadBadge).toHaveBeenCalledTimes(1);
    disconnectCb();
    expect(state.isPanelOpen).toBe(false);

    expect(await listeners.onMessage({ command: "PANEL_OPENED" })).toEqual({ success: true });
    expect(monitor.clearUnreadBadge).toHaveBeenCalledTimes(2);
    await listeners.onMessage({ command: "GET_STATE" });
    await listeners.onMessage({ command: "SET_STATE", isActive: true });
    await listeners.onMessage({ command: "SET_STATE", isActive: false });

    state.activeBskyTabId = 10;
    await listeners.onMessage({ command: "NAVIGATE", url: "https://bsky.app" });
    state.activeBskyTabId = null;
    await listeners.onMessage({ command: "NAVIGATE", url: "https://bsky.app" });

    expect(await listeners.onMessage({ command: "GET_AUTH_STATUS" })).toBeDefined();
    expect(await listeners.onMessage({ command: "UNKNOWN_CMD" })).toBeUndefined();
  });

  it('handles GET_TREND_MOMENT across contiguous rowid, sparse rowid, and fallback paths', async () => {
    state.conn = null;
    let res = await listeners.onMessage({ command: "GET_TREND_MOMENT" });
    expect(db.initDatabase).toHaveBeenCalledWith(false);
    expect(res.error).toBe("DB not initialized");

    state.conn = { query: jest.fn() };

    db.getTableBounds.mockResolvedValueOnce({ totalCount: 0, minRowId: null, maxRowId: null });
    res = await listeners.onMessage({ command: "GET_TREND_MOMENT", offset: 0 });
    expect(res.total).toBe(0);

    state.conn.query.mockResolvedValueOnce({ toArray: () => [{ c: 1 }] });
    db.getTableBounds.mockResolvedValueOnce({ totalCount: 10, minRowId: 0, maxRowId: 9 });
    state.conn.query.mockResolvedValueOnce({
      toArray: () => [
        { toJSON: () => ({ captured_at_str: "ts1", raw_json: "[]" }) },
        { captured_at_str: "ts2", raw_json: { obj: 1 } },
        { toJSON: () => ({ captured_at_str: "ts3", raw_json: "[]" }) }
      ]
    });
    res = await listeners.onMessage({ command: "GET_TREND_MOMENT", target_ts: "2026-11-27'00" });
    expect(res.total).toBe(10);
    expect(res.history.length).toBe(2);

    db.getTableBounds.mockResolvedValueOnce({ totalCount: 2, minRowId: 10, maxRowId: 25 });
    state.conn.query
      .mockResolvedValueOnce({ toArray: () => [{ toJSON: () => ({ rid: 25 }) }, { rid: 10 }] })
      .mockResolvedValueOnce({ toArray: () => [{ captured_at_str: "tsA", raw_json: { a: 1 } }] });
    res = await listeners.onMessage({ command: "GET_TREND_MOMENT", offset: 99 });
    expect(res.offset).toBe(1);

    db.getTableBounds.mockResolvedValueOnce({ totalCount: 2, minRowId: 10, maxRowId: 25 });
    state.conn.query.mockResolvedValueOnce({ toArray: () => [] });
    res = await listeners.onMessage({ command: "GET_TREND_MOMENT", offset: 0 });
    expect(res.moment).toBeNull();

    db.getTableBounds.mockResolvedValueOnce({ totalCount: 3, minRowId: null, maxRowId: null });
    state.conn.query.mockResolvedValueOnce({ toArray: () => [] });
    res = await listeners.onMessage({ command: "GET_TREND_MOMENT", offset: 0 });
    expect(res.moment).toBeNull();

    db.getTableBounds.mockRejectedValueOnce(new Error("bounds error"));
    res = await listeners.onMessage({ command: "GET_TREND_MOMENT" });
    expect(res.error).toContain("bounds error");

    // Auto-heals invalidated DB on GET_TREND_MOMENT and retries cleanly
    db.getTableBounds
      .mockRejectedValueOnce(new Error("FATAL Error: Failed: database has been invalidated"))
      .mockResolvedValueOnce({ totalCount: 0, minRowId: null, maxRowId: null });
    db.recoverDatabase.mockResolvedValueOnce(true);
    res = await listeners.onMessage({ command: "GET_TREND_MOMENT" });
    expect(db.recoverDatabase).toHaveBeenCalledWith(false);
    expect(res.total).toBe(0);

    // Returns error if retry after recovery also throws
    db.getTableBounds
      .mockRejectedValueOnce(new Error("FATAL Error: Failed: database has been invalidated"))
      .mockRejectedValueOnce(new Error("retry bounds error"));
    db.recoverDatabase.mockResolvedValueOnce(true);
    res = await listeners.onMessage({ command: "GET_TREND_MOMENT" });
    expect(res.error).toContain("retry bounds error");
  });

  it('handles processing EXPORT across rowid bounds, fallback offset, 0-row DB, and errors', async () => {
    state.conn = null;
    expect((await listeners.onMessage({ command: "EXPORT" })).success).toBe(false);

    state.uncheckpointedCount = 3;
    state.conn = { query: jest.fn() };

    db.getTableBounds.mockResolvedValueOnce({ totalCount: 3, minRowId: 0, maxRowId: 600 });
    state.conn.query
      .mockResolvedValueOnce({}) // SELECT 1 probe
      .mockResolvedValueOnce({}) // CHECKPOINT
      .mockResolvedValueOnce({ toArray: () => [] })
      .mockResolvedValueOnce({
        toArray: () => [
          { captured_at: new Date(), raw_json: "[]", viewer_did: "did:1", is_flutter: true, gap_ms: 90000, payload_hash: "h1" },
          { captured_at: BigInt(1700000000000), raw_json: [{ a: 1 }], viewer_did: "", is_flutter: false, gap_ms: 0, payload_hash: "" },
          { toJSON: () => ({ captured_at: "2026-01-01T00:00:00Z", raw_json: null }) }
        ]
      });

    const prom = listeners.onMessage({ command: "EXPORT" });
    await new Promise(r => setTimeout(r, 20));
    listeners.onDownloadChanged({ id: 123, state: { current: 'in_progress' } });
    listeners.onDownloadChanged({ id: 999, state: { current: 'complete' } });
    listeners.onDownloadChanged({ id: 123, state: { current: 'complete' } });
    let res = await prom;
    expect(res.success).toBe(true);
    expect(res.rows).toBe(3);

    const origTableFromArrays = apacheArrow.tableFromArrays;
    apacheArrow.tableFromArrays = undefined;
    db.getTableBounds.mockResolvedValueOnce({ totalCount: 1, minRowId: null, maxRowId: null });
    state.conn.query
      .mockResolvedValueOnce({}) // SELECT 1 probe
      .mockResolvedValueOnce({
        toArray: () => [{ captured_at: 12345, raw_json: "[]" }]
      });
    res = await listeners.onMessage({ command: "EXPORT" });
    expect(res.success).toBe(true);
    apacheArrow.tableFromArrays = origTableFromArrays;

    // SELECT 1 probe recovers invalidated DB before EXPORT
    db.getTableBounds.mockResolvedValueOnce({ totalCount: 0, minRowId: null, maxRowId: null });
    state.conn.query.mockRejectedValueOnce(new Error("FATAL Error: database has been invalidated"));
    db.recoverDatabase.mockResolvedValueOnce(true);
    res = await listeners.onMessage({ command: "EXPORT" });
    expect(db.recoverDatabase).toHaveBeenCalledWith(true);
    expect(res.success).toBe(true);
    expect(res.rows).toBe(0);

    const origTransform = parquetWasm.transformParquetStream;
    parquetWasm.transformParquetStream = undefined;
    db.getTableBounds.mockResolvedValueOnce({ totalCount: 1, minRowId: 0, maxRowId: 0 });
    state.conn.query
      .mockResolvedValueOnce({}) // SELECT 1 probe
      .mockResolvedValueOnce({
        toArray: () => [{ toJSON: () => ({ captured_at: 1000, raw_json: "[]" }) }]
      });
    res = await listeners.onMessage({ command: "EXPORT" });
    expect(res.success).toBe(true);
    parquetWasm.transformParquetStream = origTransform;

    db.getTableBounds.mockResolvedValueOnce({ totalCount: 1, minRowId: 0, maxRowId: 0 });
    state.conn.query
      .mockResolvedValueOnce({}) // SELECT 1 non-fatal probe ok
      .mockRejectedValueOnce("stream query failed");
    res = await listeners.onMessage({ command: "EXPORT" });
    expect(res.success).toBe(false);
    expect(res.error).toBe("stream query failed");

    // Non-fatal probe error falls through gracefully
    db.getTableBounds.mockResolvedValueOnce({ totalCount: 0, minRowId: null, maxRowId: null });
    state.conn.query.mockRejectedValueOnce(new Error("minor probe warning"));
    res = await listeners.onMessage({ command: "EXPORT" });
    expect(res.success).toBe(true);
  });

  it('handles chunked IMPORT via heap-allocated SQL across multi-batch reads, deduplication, and corrupt rows', async () => {
    state.conn = null;
    await expect(listeners.onMessage({ command: "IMPORT", file: {} })).rejects.toThrow("DB not initialized");

    state.conn = {
      query: jest.fn().mockImplementation(q => {
        if (q.includes("SELECT captured_at FROM trends")) {
          return Promise.resolve({
            toArray: () => [
              { captured_at: 500 },
              { toJSON: () => ({ captured_at: new Date(600) }) },
              {}
            ]
          });
        }
        if (q.includes("SELECT COUNT(*)")) {
          return Promise.resolve({ toArray: () => [{ c: 10 }] });
        }
        return Promise.resolve({ toArray: () => [] });
      })
    };

    const mockFile = { arrayBuffer: () => Promise.resolve(new ArrayBuffer(10)) };
    parquetWasm.readParquet.mockReturnValue({ intoIPCStream: () => ({}) });

    const bigBatch = Array.from({ length: indexExports.STREAM_BATCH_SIZE }, (_, idx) => ({
      captured_at: 10000 + idx,
      raw_json: "[]",
      viewer_did: "did:1",
      is_flutter: idx % 2 === 0,
      gap_ms: 10,
      payload_hash: "abc"
    }));
    const bigBatch2 = Array.from({ length: indexExports.STREAM_BATCH_SIZE }, (_, idx) => ({
      captured_at: 20000 + idx,
      raw_json: "[]",
      viewer_did: "did:1",
      is_flutter: true,
      gap_ms: 10,
      payload_hash: "abc"
    }));
    apacheArrow.tableFromIPC
      .mockReturnValueOnce({ toArray: () => bigBatch })
      .mockReturnValueOnce({ toArray: () => bigBatch2 })
      .mockReturnValueOnce({
        toArray: () => [
          { captured_at: 500, raw_json: "[]" },
          { captured_at: 0, raw_json: [] },
          { toJSON: () => ({ captured_at: new Date(900), raw_json: "[]" }) },
          { captured_at: "2026-02-02T00:00:00Z", raw_json: "[]" },
          { captured_at: "not-a-date", raw_json: "[]" },
          { raw_json: "[]" }
        ]
      });

    const res = await listeners.onMessage({ command: "IMPORT", file: mockFile });
    expect(res).toBe(true);
    expect(db.rebuildLongevityState).toHaveBeenCalledWith(true);
    expect(db.terminateDatabase).toHaveBeenCalled();

    // Empty Parquet file + pragma error tolerance
    state.conn = {
      query: jest.fn().mockImplementation(q => {
        if (q.includes("memory_limit")) return Promise.reject(new Error("pragma ignored"));
        if (q.includes("SELECT COUNT(*)")) return Promise.resolve({ toArray: () => [{ c: 0 }] });
        return Promise.resolve({ toArray: () => [] });
      })
    };
    apacheArrow.tableFromIPC.mockReturnValueOnce({ toArray: () => [] });
    await listeners.onMessage({ command: "IMPORT", file: mockFile });

    // Import failure
    state.conn = { query: jest.fn().mockResolvedValue({ toArray: () => [] }) };
    parquetWasm.readParquet.mockImplementationOnce(() => { throw new Error("parquet err"); });
    await expect(listeners.onMessage({ command: "IMPORT", file: mockFile })).rejects.toThrow("parquet err");
  });

  it('handles fast single-pass COMPACT (with in-memory Parquet verification) and physical CLEAR', async () => {
    state.conn = null;
    expect((await listeners.onMessage({ command: "COMPACT" })).success).toBe(false);

    const freshConn = {
      query: jest.fn().mockResolvedValue({ toArray: () => [{ captured_at: 1000, raw_json: "[]" }] })
    };
    state.conn = freshConn;

    // 1. Successful non-empty compaction (with duplicate timestamp collapsing + tail check + re-import)
    db.getTableBounds
      .mockResolvedValueOnce({ totalCount: 2, minRowId: 0, maxRowId: 1 })
      .mockResolvedValueOnce({ totalCount: 2, minRowId: 0, maxRowId: 1 });
    db.initDatabase.mockImplementation(async () => { state.conn = freshConn; });
    freshConn.query
      .mockResolvedValueOnce({}) // SELECT 1 probe
      .mockResolvedValueOnce({
        toArray: () => [
          { captured_at: 1000, raw_json: "[]" },
          { captured_at: 1000, raw_json: "[]" } // duplicate timestamp collapsed to 1
        ]
      });
    parquetWasm.readParquet.mockReturnValue({ intoIPCStream: () => ({}) });
    apacheArrow.tableFromIPC
      .mockReturnValueOnce({ toArray: () => [{ captured_at: 1000, raw_json: "[]" }] }) // in-memory tail verification
      .mockReturnValueOnce({
        toArray: () => [{ captured_at: 1000, raw_json: "[]", viewer_did: "a", is_flutter: true, gap_ms: 5, payload_hash: "h" }]
      });

    let res = await listeners.onMessage({ command: "COMPACT" });
    expect(res.success).toBe(true);
    expect(res.rows).toBe(1);
    expect(db.wipeDatabaseFiles).toHaveBeenCalledWith('bluesky_trends.db', true);

    // 2. Empty 0-row compaction
    db.getTableBounds
      .mockResolvedValueOnce({ totalCount: 0, minRowId: null, maxRowId: null })
      .mockResolvedValueOnce({ totalCount: 0, minRowId: null, maxRowId: null });
    res = await listeners.onMessage({ command: "COMPACT" });
    expect(res.success).toBe(true);
    expect(res.rows).toBe(0);

    // 3. In-memory Parquet tail verification failure aborts BEFORE wiping bluesky_trends.db
    db.wipeDatabaseFiles.mockClear();
    db.getTableBounds
      .mockResolvedValueOnce({ totalCount: 1, minRowId: 0, maxRowId: 0 })
      .mockResolvedValueOnce({ totalCount: 1, minRowId: 0, maxRowId: 0 });
    apacheArrow.tableFromIPC.mockReturnValueOnce({ toArray: () => [] }); // tail verification fails
    res = await listeners.onMessage({ command: "COMPACT" });
    expect(res.success).toBe(false);
    expect(res.error).toContain("archive verification failed");
    expect(db.wipeDatabaseFiles).not.toHaveBeenCalled();

    // 4. Re-open failure after wipe
    db.getTableBounds
      .mockResolvedValueOnce({ totalCount: 0, minRowId: null, maxRowId: null })
      .mockResolvedValueOnce({ totalCount: 0, minRowId: null, maxRowId: null });
    db.initDatabase.mockImplementationOnce(async () => { state.conn = null; }); // post-wipe reopen fails
    res = await listeners.onMessage({ command: "COMPACT" });
    expect(res.success).toBe(false);

    // 5. Inserted count mismatch check
    db.initDatabase.mockImplementation(async () => { state.conn = freshConn; });
    state.conn = freshConn;
    db.getTableBounds
      .mockResolvedValueOnce({ totalCount: 1, minRowId: 0, maxRowId: 0 })
      .mockResolvedValueOnce({ totalCount: 1, minRowId: 0, maxRowId: 0 });
    freshConn.query
      .mockResolvedValueOnce({}) // SELECT 1 probe
      .mockResolvedValueOnce({ toArray: () => [{ captured_at: 1000, raw_json: "[]" }] });
    apacheArrow.tableFromIPC
      .mockReturnValueOnce({ toArray: () => [{ captured_at: 1000, raw_json: "[]" }] }) // tail verification ok
      .mockReturnValueOnce({ toArray: () => [] }); // 0 inserted != 1 expected
    res = await listeners.onMessage({ command: "COMPACT" });
    expect(res.success).toBe(false);
    expect(res.error).toContain("Compaction row count mismatch");

    // 6. Export parity mismatch safety check aborts early
    state.conn = freshConn;
    db.getTableBounds
      .mockResolvedValueOnce({ totalCount: 5, minRowId: 0, maxRowId: 4 })
      .mockResolvedValueOnce({ totalCount: 0, minRowId: null, maxRowId: null });
    res = await listeners.onMessage({ command: "COMPACT" });
    expect(res.success).toBe(false);
    expect(res.error).toContain("Compaction safety check aborted");

    // 7. CLEAR physically reclaims OPFS files, resets unread badge count, and handles errors
    db.initDatabase.mockImplementation(async () => { state.conn = freshConn; });
    state.conn = freshConn;
    state.unreadEventCount = 67;
    res = await listeners.onMessage({ command: "CLEAR" });
    expect(res.success).toBe(true);
    expect(state.unreadEventCount).toBe(0);

    db.terminateDatabase.mockRejectedValueOnce("clear err");
    res = await listeners.onMessage({ command: "CLEAR" });
    expect(res.success).toBe(false);
  });
});
