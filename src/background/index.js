globalThis.__zod_globalConfig = {
  jitless: true
};

import { state } from './state.js';
import {
  sqlString,
  initParquet,
  extractRowCount,
  getTableBounds,
  persistLongevityBatch,
  rebuildLongevityState,
  getDatabaseSizeStr,
  wipeDatabaseFiles,
  isFatalDatabaseError,
  recoverDatabase,
  terminateDatabase,
  initDatabase
} from './db.js';
import { bootstrapAppPassword } from './auth.js';
import { analyzeTopActorThread } from './analysis.js';
import {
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
} from './monitor.js';

const {
  TrendPayloadSchema,
  DatabaseRowSchema
} = require('../schemas.js');

export const CHECKPOINT_INTERVAL = 25;
export const WORKER_RECYCLE_INTERVAL = 150;
export const STREAM_BATCH_SIZE = 500;
const BURST_DEDUP_MS = 5000;

async function sha1(str) {
  const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function toEpochMs(val) {
  if (val instanceof Date) return val.getTime();
  if (typeof val === 'number') return val;
  if (typeof val === 'bigint') return Number(val);
  return new Date(val).getTime();
}

function sendProgress(phase, current, total) {
  browser.runtime.sendMessage({
    command: "DB_PROGRESS",
    phase,
    current,
    total
  }).catch(() => {});
}

function buildArrowTableForRows(batchRows) {
  const arrow = require('apache-arrow');
  const capturedAtArr = Float64Array.from(batchRows.map(r => toEpochMs(r.captured_at)));
  const rawJsonArr = batchRows.map(r => typeof r.raw_json === 'string' ? r.raw_json : JSON.stringify(r.raw_json ?? []));
  const viewerDidArr = batchRows.map(r => String(r.viewer_did || 'anonymous'));
  const isFlutterArr = batchRows.map(r => Boolean(r.is_flutter));
  const gapMsArr = Int32Array.from(batchRows.map(r => Math.max(0, Math.round(Number(r.gap_ms) || 0))));
  const payloadHashArr = batchRows.map(r => String(r.payload_hash || ''));

  if (typeof arrow.tableFromArrays === 'function' && arrow.Utf8 && arrow.Bool) {
    return arrow.tableFromArrays({
      captured_at: capturedAtArr,
      raw_json: arrow.vectorFromArray(rawJsonArr, new arrow.Utf8()),
      viewer_did: arrow.vectorFromArray(viewerDidArr, new arrow.Utf8()),
      is_flutter: arrow.vectorFromArray(isFlutterArr, new arrow.Bool()),
      gap_ms: gapMsArr,
      payload_hash: arrow.vectorFromArray(payloadHashArr, new arrow.Utf8())
    });
  }

  return new arrow.Table({
    captured_at: arrow.vectorFromArray(Array.from(capturedAtArr)),
    raw_json: arrow.vectorFromArray(rawJsonArr),
    viewer_did: arrow.vectorFromArray(viewerDidArr),
    is_flutter: arrow.vectorFromArray(isFlutterArr),
    gap_ms: arrow.vectorFromArray(Array.from(gapMsArr)),
    payload_hash: arrow.vectorFromArray(payloadHashArr)
  });
}

async function streamTrendsToParquetChunks(dedupeTimestamps = false) {
  await initParquet();
  if (state.uncheckpointedCount > 0) {
    await state.conn.query("CHECKPOINT");
    state.uncheckpointedCount = 0;
  }

  const { tableToIPC } = require('apache-arrow');
  const {
    writeParquet,
    transformParquetStream,
    Table,
    WriterPropertiesBuilder,
    Compression
  } = require('parquet-wasm/esm/parquet_wasm.js');

  let builder = new WriterPropertiesBuilder().setCompression(Compression.ZSTD);
  if (typeof builder.setMaxRowGroupSize === 'function') {
    builder = builder.setMaxRowGroupSize(1000);
  }
  const writerProps = builder.build();

  const { totalCount, minRowId, maxRowId } = await getTableBounds(state.conn);
  const hasRowIdBounds = minRowId !== null && maxRowId !== null;
  const seenEpochSet = dedupeTimestamps ? new Set() : null;

  const filterDedup = rows => {
    if (!seenEpochSet) return rows;
    const out = [];
    for (const r of rows) {
      const ms = toEpochMs(r.captured_at);
      if (!seenEpochSet.has(ms)) {
        seenEpochSet.add(ms);
        out.push(r);
      }
    }
    return out;
  };

  if (totalCount === 0 || typeof transformParquetStream !== 'function' || typeof ReadableStream === 'undefined') {
    const queryStr = totalCount === 0
      ? null
      : "SELECT captured_at, raw_json, viewer_did, is_flutter, gap_ms, payload_hash FROM trends ORDER BY rowid ASC";
    const rawRows = queryStr
      ? (await state.conn.query(queryStr)).toArray().map(r => (r && r.toJSON ? r.toJSON() : r))
      : [];
    const rows = filterDedup(rawRows);
    const arrowTable = buildArrowTableForRows(rows);
    const ipcStream = tableToIPC(arrowTable, "stream");
    const wasmTable = Table.fromIPCStream(ipcStream);
    const parquetBytes = writeParquet(wasmTable, writerProps);
    sendProgress("process", rows.length, rows.length);
    return { chunks: [parquetBytes], exportedRows: rows.length, scannedRows: rawRows.length };
  }

  let cursor = hasRowIdBounds ? minRowId : 0;
  let exportedRows = 0;
  let scannedRows = 0;
  let pendingRecordBatches = [];
  let exhausted = false;

  const rbStream = new ReadableStream({
    async pull(controller) {
      try {
        while (pendingRecordBatches.length === 0 && !exhausted) {
          let fetchedRows = [];
          if (hasRowIdBounds) {
            if (cursor > maxRowId) {
              exhausted = true;
              break;
            }
            const res = await state.conn.query(
              `SELECT captured_at, raw_json, viewer_did, is_flutter, gap_ms, payload_hash FROM trends WHERE rowid >= ${cursor} AND rowid < ${cursor + STREAM_BATCH_SIZE} ORDER BY rowid ASC`
            );
            cursor += STREAM_BATCH_SIZE;
            fetchedRows = res.toArray().map(r => (r && r.toJSON ? r.toJSON() : r));
          } else {
            const res = await state.conn.query(
              `SELECT captured_at, raw_json, viewer_did, is_flutter, gap_ms, payload_hash FROM trends ORDER BY rowid ASC LIMIT ${STREAM_BATCH_SIZE} OFFSET ${cursor}`
            );
            fetchedRows = res.toArray().map(r => (r && r.toJSON ? r.toJSON() : r));
            cursor += STREAM_BATCH_SIZE;
            if (fetchedRows.length < STREAM_BATCH_SIZE) exhausted = true;
          }

          scannedRows += fetchedRows.length;
          const rawRows = filterDedup(fetchedRows);
          if (rawRows.length === 0) continue;

          const arrowTable = buildArrowTableForRows(rawRows);
          const ipcBytes = tableToIPC(arrowTable, "stream");
          const wasmTable = Table.fromIPCStream(ipcBytes);
          const batches = wasmTable.recordBatches();
          if (typeof wasmTable.free === 'function') wasmTable.free();

          exportedRows += rawRows.length;
          sendProgress("process", scannedRows, totalCount);
          for (const rb of batches) {
            pendingRecordBatches.push(rb);
          }
        }

        if (pendingRecordBatches.length > 0) {
          controller.enqueue(pendingRecordBatches.shift());
        } else {
          controller.close();
        }
      } catch (err) {
        controller.error(err);
      }
    }
  });

  const parquetByteStream = await transformParquetStream(rbStream, writerProps);
  const reader = parquetByteStream.getReader();
  const chunks = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      chunks.push(value);
    }
  }
  return { chunks, exportedRows, scannedRows };
}

async function importFromParquetBytes(parquetBuffer, skipDedup = false, progressPhase = "import", expectedTotal = null) {
  await initParquet();
  const { readParquet } = require('parquet-wasm/esm/parquet_wasm.js');
  const { tableFromIPC } = require('apache-arrow');

  try {
    await state.conn.query("SET memory_limit = '2048MB'");
    await state.conn.query("SET max_vacuum_tasks = 0");
    await state.conn.query("SET preserve_insertion_order = false");
  } catch (pragmaErr) {}

  const existingSet = new Set();
  if (!skipDedup) {
    const existingRes = await state.conn.query("SELECT captured_at FROM trends");
    for (const r of existingRes.toArray()) {
      const raw = r && r.toJSON ? r.toJSON() : r;
      if (raw && raw.captured_at !== undefined) {
        existingSet.add(toEpochMs(raw.captured_at));
      }
    }
  }

  let readOffset = 0;
  let insertedCount = 0;
  let uncheckpointedImportRows = 0;
  let errorsLogged = 0;
  // Use heap-allocated SQL VALUES batches via conn.query() rather than conn.prepare()
  // so large raw_json payloads never overflow DuckDB-Wasm's 64 KB C stack in _duckdb_web_prepared_run,
  // and checkpoint every 2,000 rows so dirty blocks flush to OPFS and evict from RAM quickly.
  const INSERT_CHUNK = 200;
  const IMPORT_CHECKPOINT_ROWS = 2000;

  while (true) {
    const wasmTable = readParquet(parquetBuffer, { offset: readOffset, limit: STREAM_BATCH_SIZE });
    const ipcStream = wasmTable.intoIPCStream();
    const arrowTable = tableFromIPC(ipcStream);
    const incomingRows = arrowTable.toArray().map(r => (r && r.toJSON ? r.toJSON() : r));

    if (incomingRows.length === 0) break;

    const validInsertRows = [];
    for (let i = 0; i < incomingRows.length; i++) {
      const row = incomingRows[i];
      try {
        let tsVal = row.captured_at;
        if (!tsVal && tsVal !== 0) throw new Error("Missing captured_at timestamp");
        let tsTime;
        let tsStr;
        if (tsVal instanceof Date) {
          tsTime = tsVal.getTime();
          tsStr = tsVal.toISOString();
        } else if (typeof tsVal !== 'string') {
          tsTime = Number(tsVal);
          tsStr = new Date(tsTime).toISOString();
        } else {
          tsTime = new Date(tsVal).getTime();
          tsStr = tsVal;
        }
        if (Number.isNaN(tsTime)) throw new Error("Invalid captured_at timestamp");
        if (existingSet.has(tsTime)) continue;
        existingSet.add(tsTime);

        const dbRow = DatabaseRowSchema.parse({
          viewer_did: row.viewer_did || 'anonymous',
          is_flutter: Boolean(row.is_flutter),
          gap_ms: Math.max(0, Math.round(Number(row.gap_ms) || 0)),
          payload_hash: row.payload_hash || '',
          raw_json: typeof row.raw_json === 'string' ? row.raw_json : JSON.stringify(row.raw_json)
        });
        const payloadData = JSON.parse(dbRow.raw_json);
        TrendPayloadSchema.parse(payloadData);
        validInsertRows.push({
          tsTime,
          captured_at: tsStr,
          raw_json: dbRow.raw_json,
          viewer_did: dbRow.viewer_did,
          is_flutter: dbRow.is_flutter,
          gap_ms: dbRow.gap_ms,
          payload_hash: dbRow.payload_hash
        });
      } catch (e) {
        errorsLogged++;
        console.warn(`[Import] Skipping corrupt row at index ${readOffset + i}:`, e.message);
      }
    }

    validInsertRows.sort((a, b) => a.tsTime - b.tsTime);

    for (let i = 0; i < validInsertRows.length; i += INSERT_CHUNK) {
      const chunk = validInsertRows.slice(i, i + INSERT_CHUNK);
      const valuesSql = chunk.map(r =>
        `(${sqlString(r.captured_at)}::TIMESTAMP, ${sqlString(r.raw_json)}, ${sqlString(r.viewer_did)}, ${r.is_flutter ? "TRUE" : "FALSE"}, ${r.gap_ms}, ${sqlString(r.payload_hash)})`
      ).join(',\n');
      await state.conn.query(
        `INSERT INTO trends (captured_at, raw_json, viewer_did, is_flutter, gap_ms, payload_hash) VALUES ${valuesSql}`
      );
      insertedCount += chunk.length;
      uncheckpointedImportRows += chunk.length;
      if (uncheckpointedImportRows >= IMPORT_CHECKPOINT_ROWS) {
        await state.conn.query("CHECKPOINT");
        uncheckpointedImportRows = 0;
      }
    }

    readOffset += incomingRows.length;
    sendProgress(progressPhase, insertedCount, expectedTotal);
    if (incomingRows.length < STREAM_BATCH_SIZE) break;
  }

  await state.conn.query("CHECKPOINT");
  state.uncheckpointedCount = 0;
  return { insertedCount, errorsLogged };
}

// --- 1. PERSISTENT COUNT & TOGGLE STATE ---
browser.storage.local.get(["eventCount"]).then(res => {
  state.eventCount = (res && res.eventCount) || 0;
  updateIcon();
});
browser.storage.local.remove("isActive");

browser.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === "flutterAlarm") triggerFlutter();
});

bootstrapAppPassword();

browser.tabs.onActivated.addListener(async activeInfo => {
  if (!state.isActive) return;
  const tab = await browser.tabs.get(activeInfo.tabId).catch(() => {});
  if (tab && tab.url) {
    let isBskyApp = false;
    try {
      isBskyApp = new URL(tab.url).hostname === "bsky.app";
    } catch (e) {}
    if (isBskyApp) {
      if (state.activeBskyTabId !== tab.id) {
        state.activeBskyTabId = tab.id;
        state.lastMigrationTime = Date.now();
        console.log(`[${new Date().toISOString()}] [Monitor] Migrated targeting to tab ${state.activeBskyTabId}.`);
      }
    }
  }
});

browser.tabs.onRemoved.addListener(async tabId => {
  if (state.isActive && tabId === state.activeBskyTabId) {
    const bestTab = await getBestBskyTab();
    if (bestTab) {
      state.activeBskyTabId = bestTab.id;
      state.lastMigrationTime = Date.now();
      console.log(`[${new Date().toISOString()}] [Monitor] Monitored tab closed. Rescued by migrating to tab ${state.activeBskyTabId}.`);
    } else {
      console.log(`[${new Date().toISOString()}] [Monitor] Monitored tab closed. No alternative tabs found. Auto-disabling.`);
      autoDisable();
    }
  }
});

browser.tabs.onReplaced.addListener(async (addedTabId, removedTabId) => {
  if (state.isActive && removedTabId === state.activeBskyTabId) {
    state.activeBskyTabId = addedTabId;
    state.lastMigrationTime = Date.now();
    console.log(`[${new Date().toISOString()}] [Monitor] Monitored tab replaced (awoken from sleep). Migrated to tab ${state.activeBskyTabId}.`);
  }
});

browser.webRequest.onBeforeSendHeaders.addListener(details => {
  if (state.activeAuthHeaders && !details.url.includes("getTrendingTopics")) {
    return {
      requestHeaders: details.requestHeaders
    };
  }
  let authVal, clientVal, uaVal;
  for (let i = 0; i < details.requestHeaders.length; i++) {
    const name = details.requestHeaders[i].name.toLowerCase();
    if (name === 'authorization') authVal = details.requestHeaders[i].value;
    else if (name === 'x-bsky-client') clientVal = details.requestHeaders[i].value;
    else if (name === 'user-agent') uaVal = details.requestHeaders[i].value;
  }
  if (authVal && authVal.startsWith('Bearer')) {
    state.activeAuthHeaders = {
      'Authorization': authVal,
      'Accept': 'application/json'
    };
    if (clientVal) state.activeAuthHeaders['x-bsky-client'] = clientVal;
    if (uaVal) state.activeAuthHeaders['User-Agent'] = uaVal;
  }
  return {
    requestHeaders: details.requestHeaders
  };
}, {
  urls: ["*://*.bsky.app/xrpc/*", "*://*.bsky.network/xrpc/*"]
}, ["requestHeaders"]);

browser.webRequest.onHeadersReceived.addListener(details => {
  if (!state.isActive || !details.url.includes("app.bsky.unspecced.getTrends") || details.method === "OPTIONS") {
    return {};
  }
  let remaining = null;
  let limit = null;
  let reset = null;
  let policy = null;
  for (const header of details.responseHeaders) {
    const name = header.name.toLowerCase();
    if (name === 'ratelimit-remaining') remaining = header.value;
    if (name === 'ratelimit-limit') limit = header.value;
    if (name === 'ratelimit-reset') reset = header.value;
    if (name === 'ratelimit-policy') {
      const m = header.value.match(/w=(\d+)/);
      if (m) policy = parseInt(m[1]);
    }
  }
  state.hasCheckedAuth = true;
  if (remaining !== null && limit !== null) {
    state.isLoggedIn = true;
    state.currentRateLimit = {
      remaining,
      limit,
      reset,
      policy
    };
  } else {
    state.isLoggedIn = false;
    state.currentRateLimit = null;
  }
  browser.runtime.sendMessage({
    command: "AUTH_STATUS",
    isLoggedIn: state.isLoggedIn,
    rateLimit: state.currentRateLimit
  }).catch(() => {});
}, {
  urls: ["*://*.bsky.network/xrpc/*", "*://*.bsky.app/xrpc/*"]
}, ["responseHeaders"]);

browser.webRequest.onBeforeRequest.addListener(details => {
  if (!state.isActive || !details.url.includes("app.bsky.unspecced.getTrends") || details.method === "OPTIONS") {
    return {};
  }
  const filter = browser.webRequest.filterResponseData(details.requestId);
  const decoder = new TextDecoder("utf-8");
  let responseBody = "";
  filter.ondata = event => {
    responseBody += decoder.decode(event.data, {
      stream: true
    });
    filter.write(event.data);
  };
  filter.onstop = async () => {
    filter.disconnect();
    try {
      if (!responseBody || !responseBody.trim()) return;
      const rawData = JSON.parse(responseBody);
      const trendsArray = rawData.topics || rawData.trends || (Array.isArray(rawData) ? rawData : []);
      const validTrendsArray = TrendPayloadSchema.parse(trendsArray);
      const baseTrendsString = JSON.stringify(validTrendsArray);
      const urlObj = new URL(details.url);
      const rawViewerDid = urlObj.searchParams.get("viewer") || 'anonymous';
      const timeSinceFlutterMs = state.lastFlutterTime ? Date.now() - state.lastFlutterTime : 0;
      const rawIsFlutter = timeSinceFlutterMs < 5000;
      const rawPayloadHash = await sha1(baseTrendsString);
      const rawGapMs = state.lastEventTime ? Math.max(0, Math.round(Date.now() - state.lastEventTime)) : 0;

      // Suppress accidental back-to-back duplicate XRPC bursts within 5s
      if (state.lastPayloadHash === rawPayloadHash && rawGapMs > 0 && rawGapMs < BURST_DEDUP_MS) {
        console.log(`[${new Date().toISOString()}] Deduplication check: Skipping duplicate burst (${rawGapMs}ms).`);
        return;
      }

      const prevTopicsSnapshot = state.previousTopics || new Set();
      const currentTopics = new Set();
      const changedLongevityEntries = [];
      for (const t of validTrendsArray) {
        currentTopics.add(t.topic);
        if (state.longevityState[t.topic] === undefined) {
          state.longevityState[t.topic] = 0;
        } else if (prevTopicsSnapshot.has(t.topic)) {
          state.longevityState[t.topic] = Math.round(state.longevityState[t.topic] + rawGapMs);
        }
        t.timeInTop20Ms = state.longevityState[t.topic];
        changedLongevityEntries.push({
          topic: t.topic,
          total_ms: t.timeInTop20Ms,
          is_active: true
        });
      }
      for (const oldTopic of prevTopicsSnapshot) {
        if (!currentTopics.has(oldTopic)) {
          changedLongevityEntries.push({
            topic: oldTopic,
            total_ms: state.longevityState[oldTopic] || 0,
            is_active: false
          });
        }
      }
      state.previousTopics = currentTopics;

      const currentTrendsString = JSON.stringify(validTrendsArray);
      const dbRow = DatabaseRowSchema.parse({
        viewer_did: rawViewerDid,
        is_flutter: rawIsFlutter,
        gap_ms: rawGapMs,
        payload_hash: rawPayloadHash,
        raw_json: currentTrendsString
      });

      state.lastPayloadHash = rawPayloadHash;
      state.lastRawJsonString = currentTrendsString;
      const captureTime = new Date().toISOString();

      if (!state.conn && !state.isInitializing && !state.isBusy) {
        await initDatabase(true);
      }

      if (state.conn) {
        const insertSql = `INSERT INTO trends (captured_at, raw_json, viewer_did, is_flutter, gap_ms, payload_hash) VALUES (CURRENT_TIMESTAMP, ${sqlString(dbRow.raw_json)}, ${sqlString(dbRow.viewer_did)}, ${dbRow.is_flutter ? "TRUE" : "FALSE"}, ${dbRow.gap_ms}, ${sqlString(dbRow.payload_hash)})`;
        try {
          await state.conn.query(insertSql);
        } catch (insertErr) {
          if (isFatalDatabaseError(insertErr) && !state.isBusy && (await recoverDatabase(true))) {
            await state.conn.query(insertSql);
          } else {
            throw insertErr;
          }
        }

        await persistLongevityBatch(changedLongevityEntries, state.conn);

        state.uncheckpointedCount = (state.uncheckpointedCount || 0) + 1;
        state.capturesSinceRecycle = (state.capturesSinceRecycle || 0) + 1;

        if (state.uncheckpointedCount >= CHECKPOINT_INTERVAL) {
          try {
            await state.conn.query("CHECKPOINT");
            state.uncheckpointedCount = 0;
          } catch (ckptErr) {
            if (isFatalDatabaseError(ckptErr) && !state.isBusy) {
              await recoverDatabase(true);
            } else {
              throw ckptErr;
            }
          }
        }

        browser.runtime.sendMessage({
          command: "TREND_ADDED"
        }).catch(() => {});
        incrementAndSaveCount();
        console.log(`[${captureTime}] Successfully saved trend update #${state.eventCount}!`);

        if (timeSinceFlutterMs > 5000) {
          browser.alarms.clear("flutterAlarm");
          const nextDelay = Math.floor(Math.random() * (MAX_DELAY - MIN_DELAY + 1)) + MIN_DELAY;
          state.totalScheduledDelayMs = nextDelay;
          console.log(`[${new Date().toISOString()}] [Monitor] Updated fluttering interval. Next event in ${Math.round(nextDelay / 1000)}s.`);
          browser.alarms.create("flutterAlarm", {
            when: Date.now() + nextDelay
          });
        }

        // Periodically recycle the DuckDB Worker while idle so WebAssembly linear memory cannot ratchet up
        if (state.capturesSinceRecycle >= WORKER_RECYCLE_INTERVAL && !state.isBusy) {
          state.capturesSinceRecycle = 0;
          await terminateDatabase();
          await initDatabase(true);
        }
      } else {
        console.error(`[${new Date().toISOString()}] DuckDB not connected yet!`);
      }
    } catch (e) {
      console.error(`[${new Date().toISOString()}] Failed to process trend data`, e);
    }
  };
}, {
  urls: ["*://*.bsky.network/xrpc/*", "*://*.bsky.app/xrpc/*"]
}, ["blocking"]);

const activePanelPorts = new Set();
if (browser.runtime && browser.runtime.onConnect) {
  browser.runtime.onConnect.addListener(port => {
    if (!port || port.name !== "popup-panel") return;
    activePanelPorts.add(port);
    state.isPanelOpen = true;
    clearUnreadBadge();
    if (port.onDisconnect && typeof port.onDisconnect.addListener === "function") {
      port.onDisconnect.addListener(() => {
        activePanelPorts.delete(port);
        state.isPanelOpen = activePanelPorts.size > 0;
      });
    }
  });
}

browser.runtime.onMessage.addListener(async message => {
  if (message.command === "AUTH_CREDENTIALS_UPDATED") {
    bootstrapAppPassword();
    return {
      status: "updating"
    };
  }
  if (message.command === "ANALYZE_THREAD") {
    console.log(`[${new Date().toISOString()}] [Analysis] Received command from popup UI.`);
    return analyzeTopActorThread(message.topic, message.actorDid).then(res => ({
      status: "complete",
      success: !!res
    }));
  }
  if (message.command === "OPEN_OPTIONS_PAGE") {
    (async () => {
      try {
        const optionsUrl = browser.runtime.getURL("src/options.html");
        const existingTabs = await browser.tabs.query({
          url: optionsUrl
        });
        if (existingTabs.length > 0) {
          await browser.tabs.update(existingTabs[0].id, {
            active: true
          });
          await browser.windows.update(existingTabs[0].windowId, {
            focused: true
          });
          return;
        }
        if (state.activeBskyTabId) {
          const tab = await browser.tabs.get(state.activeBskyTabId);
          if (tab && tab.windowId !== undefined) {
            await browser.tabs.create({
              url: optionsUrl,
              windowId: tab.windowId,
              index: tab.index + 1
            });
            return;
          }
        }
      } catch (e) {}
      browser.runtime.openOptionsPage();
    })();
    return Promise.resolve({
      success: true
    });
  }
  if (message.command === "PANEL_OPENED") {
    await clearUnreadBadge();
    return {
      success: true
    };
  }
  if (message.command === "GET_STATE") {
    return Promise.resolve({
      isActive: state.isActive
    });
  } else if (message.command === "SET_STATE") {
    state.isActive = message.isActive;
    updateIcon();
    if (state.isActive) {
      startMonitor();
    } else {
      stopMonitor();
    }
    return Promise.resolve({
      success: true
    });
  } else if (message.command === "NAVIGATE") {
    if (state.activeBskyTabId) {
      browser.tabs.update(state.activeBskyTabId, {
        url: message.url,
        active: true
      }).then(tab => browser.windows.update(tab.windowId, {
        focused: true
      })).catch(() => {});
    } else {
      browser.tabs.create({
        url: message.url,
        active: true
      });
    }
    return Promise.resolve(true);
  }

  if (["GET_TREND_MOMENT", "EXPORT", "CLEAR", "IMPORT", "COMPACT"].includes(message.command)) {
    const skipLongevityOnOpen = ["EXPORT", "CLEAR", "COMPACT"].includes(message.command);
    if (!state.conn) {
      await initDatabase(skipLongevityOnOpen);
    } else if (["EXPORT", "IMPORT", "COMPACT"].includes(message.command) && !state.isBusy) {
      try {
        await state.conn.query("SELECT 1");
      } catch (probeErr) {
        if (isFatalDatabaseError(probeErr)) {
          await recoverDatabase(skipLongevityOnOpen);
        }
      }
    }
  }

  if (message.command === "GET_AUTH_STATUS") {
    return Promise.resolve({
      hasCheckedAuth: state.hasCheckedAuth,
      isLoggedIn: state.isLoggedIn,
      rateLimit: state.currentRateLimit
    });
  }

  if (message.command === "GET_TREND_MOMENT") {
    if (!state.conn) {
      return Promise.resolve({
        error: "DB not initialized"
      });
    }
    const queryTrendMoment = async () => {
      let offset = Number(message.offset) || 0;
      if (message.target_ts) {
        const safeTs = String(message.target_ts).replace(/'/g, "''");
        const offRes = await state.conn.query(`SELECT COUNT(*) AS c FROM trends WHERE captured_at > '${safeTs}'`);
        offset = extractRowCount(offRes);
      }

      const { totalCount, minRowId, maxRowId } = await getTableBounds(state.conn);
      if (totalCount === 0) {
        return {
          total: 0,
          moment: null
        };
      }
      if (offset >= totalCount) offset = Math.max(0, totalCount - 1);

      let momentResult;
      if (minRowId !== null && maxRowId !== null && (maxRowId - minRowId + 1) === totalCount) {
        const anchorRid = maxRowId - offset;
        const windowStart = Math.max(minRowId, anchorRid - 99);
        momentResult = await state.conn.query(
          `SELECT CAST(captured_at AS VARCHAR) as captured_at_str, raw_json FROM trends WHERE rowid >= ${windowStart} AND rowid <= ${anchorRid} ORDER BY rowid DESC`
        );
      } else if (minRowId !== null && maxRowId !== null) {
        const ridRes = await state.conn.query(`SELECT rowid AS rid FROM trends ORDER BY rowid DESC LIMIT 100 OFFSET ${offset}`);
        const ridRows = ridRes.toArray().map(r => (r && r.toJSON ? r.toJSON() : r));
        if (ridRows.length === 0) {
          return { total: totalCount, moment: null };
        }
        const hiRid = Number(ridRows[0].rid);
        const loRid = Number(ridRows[ridRows.length - 1].rid);
        momentResult = await state.conn.query(
          `SELECT CAST(captured_at AS VARCHAR) as captured_at_str, raw_json FROM trends WHERE rowid >= ${loRid} AND rowid <= ${hiRid} ORDER BY rowid DESC`
        );
      } else {
        momentResult = await state.conn.query(
          `SELECT CAST(captured_at AS VARCHAR) as captured_at_str, raw_json FROM trends ORDER BY rowid DESC LIMIT 100 OFFSET ${offset}`
        );
      }

      const historyRows = momentResult.toArray().map(r => (r && r.toJSON ? r.toJSON() : r));
      if (historyRows.length === 0) {
        return {
          total: totalCount,
          moment: null
        };
      }
      return {
        total: totalCount,
        offset: offset,
        moment: {
          captured_at: historyRows[0].captured_at_str,
          raw_json: typeof historyRows[0].raw_json === 'string' ? historyRows[0].raw_json : JSON.stringify(historyRows[0].raw_json)
        },
        history: historyRows.slice(1).map(r => ({
          ts: r.captured_at_str,
          raw: typeof r.raw_json === 'string' ? r.raw_json : JSON.stringify(r.raw_json)
        }))
      };
    };

    try {
      return await queryTrendMoment();
    } catch (e) {
      if (isFatalDatabaseError(e) && !state.isBusy && (await recoverDatabase(false))) {
        try {
          return await queryTrendMoment();
        } catch (retryErr) {
          console.error("GET_TREND_MOMENT Error:", retryErr);
          return {
            error: retryErr.toString()
          };
        }
      }
      console.error("GET_TREND_MOMENT Error:", e);
      return {
        error: e.toString()
      };
    }
  } else if (message.command === "IMPORT") {
    if (!state.conn) throw new Error("DB not initialized");
    console.log(`[${new Date().toISOString()}] Importing database...`);
    state.isBusy = true;
    try {
      const parquetBuffer = new Uint8Array(await message.file.arrayBuffer());
      const { insertedCount, errorsLogged } = await importFromParquetBytes(parquetBuffer, false, "import", null);
      console.log(`[${new Date().toISOString()}] [Import] Finished. Inserted ${insertedCount} valid rows. Skipped ${errorsLogged} invalid/corrupt rows.`);

      const countRes = await state.conn.query("SELECT COUNT(*) as c FROM trends");
      state.eventCount = extractRowCount(countRes);
      await browser.storage.local.set({
        eventCount: state.eventCount
      });
      await rebuildLongevityState(true);
      // Recycle DuckDB worker after bulk import to release temporary Wasm linear memory back to Firefox
      await terminateDatabase();
      await initDatabase(false);
      await updateIcon(true);
      return true;
    } catch (e) {
      console.error("Import error:", e);
      throw e;
    } finally {
      state.isBusy = false;
    }
  } else if (message.command === "EXPORT") {
    if (!state.conn) {
      return Promise.resolve({
        success: false,
        error: "DB not initialized"
      });
    }
    console.log(`[${new Date().toISOString()}] Exporting database (processing ZSTD Parquet)...`);
    state.isBusy = true;
    try {
      const { chunks, exportedRows } = await streamTrendsToParquetChunks();
      const blob = new Blob(chunks, {
        type: 'application/vnd.apache.parquet'
      });
      const url = URL.createObjectURL(blob);
      const downloadId = await browser.downloads.download({
        url: url,
        filename: `bluesky_trends_${new Date().getTime()}.parquet`,
        saveAs: false
      });
      const listener = delta => {
        if (delta.id === downloadId && delta.state && delta.state.current !== 'in_progress') {
          URL.revokeObjectURL(url);
          browser.downloads.onChanged.removeListener(listener);
          console.log(`[${new Date().toISOString()}] Parquet export ${downloadId} (${exportedRows} rows) completed, revoked ObjectURL from memory.`);
        }
      };
      browser.downloads.onChanged.addListener(listener);
      return {
        success: true,
        rows: exportedRows
      };
    } catch (e) {
      console.error(`[${new Date().toISOString()}] Export failed`, e);
      return {
        success: false,
        error: e && e.message ? e.message : String(e)
      };
    } finally {
      state.isBusy = false;
    }
  } else if (message.command === "COMPACT") {
    if (!state.conn) {
      return Promise.resolve({
        success: false,
        error: "DB not initialized"
      });
    }
    console.log(`[${new Date().toISOString()}] Starting OPFS database compaction...`);
    state.isBusy = true;
    try {
      const beforeSize = await getDatabaseSizeStr();
      const { totalCount: expectedRows } = await getTableBounds(state.conn);
      const { chunks, exportedRows, scannedRows } = await streamTrendsToParquetChunks(true);

      if (scannedRows !== expectedRows) {
        throw new Error(`Compaction safety check aborted: processed ${scannedRows} rows, expected ${expectedRows}.`);
      }

      const totalByteLen = chunks.reduce((acc, c) => acc + c.byteLength, 0);
      const fullArchive = new Uint8Array(totalByteLen);
      let pos = 0;
      for (const c of chunks) {
        fullArchive.set(c, pos);
        pos += c.byteLength;
      }

      // Verify in-memory Parquet archive decodes cleanly BEFORE touching OPFS files
      if (exportedRows > 0) {
        const { readParquet } = require('parquet-wasm/esm/parquet_wasm.js');
        const { tableFromIPC } = require('apache-arrow');
        const tailTable = readParquet(fullArchive, { offset: exportedRows - 1, limit: 1 });
        const tailRows = tableFromIPC(tailTable.intoIPCStream()).toArray();
        if (!tailRows || tailRows.length !== 1) {
          throw new Error("Compaction archive verification failed in memory; database left untouched.");
        }
      }

      // Reset & drop handles cleanly, physically remove ALL fragmented/orphaned OPFS files, and recreate cleanly
      await terminateDatabase();
      await wipeDatabaseFiles('bluesky_trends.db', true);
      await initDatabase(true);

      if (!state.conn) {
        throw new Error("Failed to re-open clean OPFS database during compaction.");
      }

      if (exportedRows > 0) {
        const { insertedCount } = await importFromParquetBytes(fullArchive, true, "process", exportedRows);
        if (insertedCount !== exportedRows) {
          throw new Error(`Compaction row count mismatch: inserted ${insertedCount} of ${exportedRows} rows.`);
        }
      }

      state.eventCount = exportedRows;
      await browser.storage.local.set({ eventCount: exportedRows });
      await rebuildLongevityState(true);
      // Recycle DuckDB worker, measure unlocked OPFS byte size accurately, then re-open idle baseline
      await terminateDatabase();
      const afterSize = await getDatabaseSizeStr();
      await initDatabase(false);
      state.cachedDbSize = afterSize;
      state.lastDbSizeCheckTime = Date.now();
      await updateIcon(false);

      console.log(`[${new Date().toISOString()}] Compaction complete: ${exportedRows} rows (${beforeSize} -> ${afterSize}).`);
      return {
        success: true,
        rows: exportedRows,
        beforeSize,
        afterSize
      };
    } catch (e) {
      console.error(`[${new Date().toISOString()}] Compaction failed`, e);
      return {
        success: false,
        error: e && e.message ? e.message : String(e)
      };
    } finally {
      state.isBusy = false;
    }
  } else if (message.command === "CLEAR") {
    state.isBusy = true;
    try {
      await terminateDatabase();
      await wipeDatabaseFiles('bluesky_trends.db', true);
      await initDatabase(true);
      state.eventCount = 0;
      state.unreadEventCount = 0;
      state.uncheckpointedCount = 0;
      state.longevityState = {};
      state.previousTopics = new Set();
      state.lastRawJsonString = null;
      state.lastPayloadHash = null;
      await browser.storage.local.set({
        eventCount: 0
      });
      await updateIcon(true);
      console.log(`[${new Date().toISOString()}] Cleared and physically reclaimed OPFS database.`);
      return {
        success: true
      };
    } catch (e) {
      console.error(`[${new Date().toISOString()}] Clear failed`, e);
      return {
        success: false,
        error: e && e.message ? e.message : String(e)
      };
    } finally {
      state.isBusy = false;
    }
  }
});
