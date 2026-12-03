import { state } from './state.js';
const duckdb = require('@duckdb/duckdb-wasm');

export const LONGEVITY_SCAN_BATCH_SIZE = 500;

export function sqlString(val) {
  return "'" + String(val ?? "").replace(/\x00/g, "").replace(/'/g, "''") + "'";
}

export function formatByteSize(bytes) {
  if (!bytes || bytes <= 0) return "0 B";
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

export function extractRowCount(res) {
  if (!res || typeof res.toArray !== 'function') return 0;
  const rows = res.toArray();
  if (!rows || rows.length === 0) return 0;
  const raw = rows[0] && rows[0].toJSON ? rows[0].toJSON() : rows[0];
  if (!raw) return 0;
  if (raw.c !== undefined) return Number(raw.c) || 0;
  if (raw.count !== undefined) return Number(raw.count) || 0;
  const vals = Object.values(raw);
  return vals.length > 0 ? Number(vals[0]) || 0 : 0;
}

export async function getTableBounds(conn = state.conn) {
  if (!conn) return { totalCount: 0, minRowId: null, maxRowId: null };
  const res = await conn.query("SELECT COUNT(*) AS c, MIN(rowid) AS min_rid, MAX(rowid) AS max_rid FROM trends");
  const rows = res.toArray();
  if (!rows || rows.length === 0) {
    return { totalCount: 0, minRowId: null, maxRowId: null };
  }
  const raw = rows[0] && rows[0].toJSON ? rows[0].toJSON() : rows[0];
  if (!raw) return { totalCount: 0, minRowId: null, maxRowId: null };
  let totalCount = 0;
  if (raw.c !== undefined) totalCount = Number(raw.c) || 0;
  else if (raw.count !== undefined) totalCount = Number(raw.count) || 0;
  else {
    const vals = Object.values(raw);
    if (vals.length > 0) totalCount = Number(vals[0]) || 0;
  }
  const minRowId = raw.min_rid !== undefined && raw.min_rid !== null ? Number(raw.min_rid) : null;
  const maxRowId = raw.max_rid !== undefined && raw.max_rid !== null ? Number(raw.max_rid) : null;
  return { totalCount, minRowId, maxRowId };
}

export async function getLatestCaptureEpochMs(conn = state.conn) {
  if (!conn || typeof conn.query !== 'function') return null;
  try {
    const res = await conn.query("SELECT MAX(captured_at) AS max_ts FROM trends");
    const rows = res.toArray();
    if (!rows || rows.length === 0) return null;
    const raw = rows[0] && rows[0].toJSON ? rows[0].toJSON() : rows[0];
    if (!raw || raw.max_ts === undefined || raw.max_ts === null) return null;
    const val = raw.max_ts;
    if (val instanceof Date) return val.getTime();
    if (typeof val === 'number') return val;
    if (typeof val === 'bigint') return Number(val);
    const parsed = new Date(val).getTime();
    return Number.isNaN(parsed) ? null : parsed;
  } catch (e) {
    return null;
  }
}

export async function initParquet() {
  if (!state.parquetWasmInitialized) {
    const initParquetWasm = require('parquet-wasm/esm/parquet_wasm.js').default;
    await initParquetWasm({
      module_or_path: browser.runtime.getURL('dist/parquet_wasm_bg.wasm')
    });
    state.parquetWasmInitialized = true;
  }
}

export async function persistLongevityBatch(entries, conn = state.conn) {
  if (!conn || !entries || entries.length === 0) return;
  if (typeof conn.query !== 'function') return;
  const CHUNK = 200;
  for (let i = 0; i < entries.length; i += CHUNK) {
    const slice = entries.slice(i, i + CHUNK);
    const valuesSql = slice.map(item => {
      const topicLit = sqlString(item.topic);
      const totalMs = Math.max(0, Math.round(Number(item.total_ms) || 0));
      const isActive = item.is_active ? "TRUE" : "FALSE";
      return `(${topicLit}, ${totalMs}, ${isActive})`;
    }).join(", ");
    await conn.query(
      `INSERT OR REPLACE INTO topic_longevity (topic, total_ms, is_active) VALUES ${valuesSql}`
    );
  }
}

function applyLongevityRows(rows) {
  for (const raw of rows) {
    const r = raw && raw.toJSON ? raw.toJSON() : raw;
    if (!r) continue;
    let arr = [];
    try {
      arr = typeof r.raw_json === 'string' ? JSON.parse(r.raw_json) : r.raw_json;
    } catch (e) {}
    const currentTopics = new Set();
    if (Array.isArray(arr)) {
      for (const t of arr) {
        if (t && t.topic) {
          currentTopics.add(t.topic);
          if (state.longevityState[t.topic] === undefined) {
            state.longevityState[t.topic] = 0;
          } else if (state.previousTopics.has(t.topic)) {
            state.longevityState[t.topic] += Number(r.gap_ms) || 0;
          }
        }
      }
    }
    state.previousTopics = currentTopics;
  }
}

export async function rebuildLongevityState(forceFullScan = false) {
  if (!state.conn) return;
  try {
    if (!forceFullScan) {
      try {
        const cachedRes = await state.conn.query("SELECT topic, total_ms, is_active FROM topic_longevity");
        const cachedRows = cachedRes.toArray().map(r => (r && r.toJSON ? r.toJSON() : r));
        if (cachedRows.length > 0 && cachedRows[0] && cachedRows[0].topic !== undefined) {
          state.longevityState = {};
          state.previousTopics = new Set();
          for (const row of cachedRows) {
            state.longevityState[row.topic] = Number(row.total_ms) || 0;
            if (row.is_active) state.previousTopics.add(row.topic);
          }
          console.log(`[${new Date().toISOString()}] Loaded longevity state for ${cachedRows.length} tracked topics.`);
          return;
        }
      } catch (e) {
        // Fallback to chunked scan if topic_longevity table does not exist yet
      }
    }

    state.longevityState = {};
    state.previousTopics = new Set();

    const { totalCount, minRowId, maxRowId } = await getTableBounds(state.conn);
    if (minRowId !== null && maxRowId !== null && totalCount > 0) {
      for (let cursor = minRowId; cursor <= maxRowId; cursor += LONGEVITY_SCAN_BATCH_SIZE) {
        const batchRes = await state.conn.query(
          `SELECT gap_ms, raw_json FROM trends WHERE rowid >= ${cursor} AND rowid < ${cursor + LONGEVITY_SCAN_BATCH_SIZE} ORDER BY rowid ASC`
        );
        applyLongevityRows(batchRes.toArray());
      }
    } else {
      let offset = 0;
      while (true) {
        const batchRes = await state.conn.query(
          `SELECT gap_ms, raw_json FROM trends ORDER BY rowid ASC LIMIT ${LONGEVITY_SCAN_BATCH_SIZE} OFFSET ${offset}`
        );
        const batchRows = batchRes.toArray();
        if (!batchRows || batchRows.length === 0) break;
        applyLongevityRows(batchRows);
        if (batchRows.length < LONGEVITY_SCAN_BATCH_SIZE) break;
        offset += LONGEVITY_SCAN_BATCH_SIZE;
      }
    }

    try {
      await state.conn.query("DELETE FROM topic_longevity");
      const allEntries = Object.entries(state.longevityState).map(([topic, total_ms]) => ({
        topic,
        total_ms,
        is_active: state.previousTopics.has(topic)
      }));
      await persistLongevityBatch(allEntries, state.conn);
      await state.conn.query("CHECKPOINT");
    } catch (e) {}

    console.log(`[${new Date().toISOString()}] Rebuilt longevity state for ${Object.keys(state.longevityState).length} unique trends.`);
  } catch (e) {
    console.error("Failed to rebuild longevity state", e);
  }
}

export async function getDatabaseSizeStr() {
  try {
    if (navigator.storage && typeof navigator.storage.getDirectory === 'function') {
      try {
        const root = await navigator.storage.getDirectory();
        if (root && typeof root.entries === 'function') {
          let totalBytes = 0;
          let sawFile = false;
          for await (const [, handle] of root.entries()) {
            if (handle && handle.kind === 'file' && typeof handle.getFile === 'function') {
              const f = await handle.getFile();
              totalBytes += f.size || 0;
              sawFile = true;
            }
          }
          if (sawFile) return formatByteSize(totalBytes);
        }
      } catch (opfsSizeErr) {
        // Fall back to navigator.storage.estimate() if SyncAccessHandle blocks getFile()
      }
    }
    if (navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      if (est && est.usage) {
        return formatByteSize(est.usage);
      }
    }
  } catch (e) {
    console.error("Storage estimate failed", e);
  }
  return "0 B";
}

async function removeEntryWithRetry(root, entryName, maxRetries = 10) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await root.removeEntry(entryName, { recursive: true });
      return true;
    } catch (err) {
      if (err && err.name === 'NotFoundError') return true;
      if (attempt === maxRetries) return false;
      await new Promise(r => setTimeout(r, 200));
    }
  }
  return false;
}

export async function wipeDatabaseFiles(baseName = 'bluesky_trends.db', wipeAllOpfs = false) {
  try {
    if (navigator.storage && navigator.storage.getDirectory) {
      const root = await navigator.storage.getDirectory();
      if (!root) return;

      const targets = new Set([baseName, `${baseName}.wal`]);
      if (wipeAllOpfs) {
        targets.add('bluesky_trends_staging.db');
        targets.add('bluesky_trends_staging.db.wal');
        if (typeof root.entries === 'function') {
          try {
            for await (const [entryName] of root.entries()) {
              targets.add(entryName);
            }
          } catch (iterErr) {}
        }
      }

      for (const name of targets) {
        const ok = await removeEntryWithRetry(root, name, wipeAllOpfs ? 12 : 3);
        if (!ok && wipeAllOpfs && name === baseName) {
          throw new Error(`Failed to delete locked OPFS file ${baseName}`);
        }
      }
    }
  } catch (e) {
    console.error("Failed to remove OPFS database files", e);
    if (wipeAllOpfs) throw e;
  }
}

export function isFatalDatabaseError(err) {
  const msg = String((err && err.message) || err || "");
  return (
    msg.includes("database has been invalidated") ||
    msg.includes("FATAL Error") ||
    msg.includes("Failed to create checkpoint")
  );
}

export async function terminateDatabase() {
  if (state.conn) {
    if (state.uncheckpointedCount > 0) {
      try {
        await state.conn.query("CHECKPOINT");
      } catch (e) {}
      state.uncheckpointedCount = 0;
    }
    try {
      await state.conn.close();
    } catch (e) {}
    state.conn = null;
  }
  if (state.db) {
    const dbPath = state.activeDbPath || 'opfs://bluesky_trends.db';
    if (typeof state.db.flushFiles === 'function') {
      try {
        await state.db.flushFiles();
      } catch (e) {}
    }
    // Crucial: call reset() BEFORE dropFiles() so DuckDB C++ closes SingleFileBlockManager
    // handles first; otherwise dropFiles() logs "Error: file is in use" and leaves OPFS handles locked.
    if (typeof state.db.reset === 'function') {
      try {
        await state.db.reset();
      } catch (e) {}
    }
    if (typeof state.db.dropFiles === 'function') {
      try {
        await state.db.dropFiles([dbPath, `${dbPath}.wal`]);
      } catch (e) {}
    }
    try {
      await state.db.terminate();
    } catch (e) {}
    state.db = null;
  }
  console.log(`[${new Date().toISOString()}] [Monitor] DuckDB terminated. Memory released.`);
}

export async function recoverDatabase(skipLongevity = true) {
  if (state.isInitializing) return false;
  console.warn(`[${new Date().toISOString()}] [Monitor] Recovering invalidated DuckDB instance...`);
  state.uncheckpointedCount = 0;
  await terminateDatabase();
  await initDatabase(skipLongevity);
  return Boolean(state.conn);
}

export async function initDatabase(skipLongevity = false, dbPath = 'opfs://bluesky_trends.db') {
  if (state.db || state.isInitializing) return;
  state.isInitializing = true;
  let localDb = null;
  let localConn = null;
  try {
    console.log(`[${new Date().toISOString()}] Initializing DuckDB-Wasm...`);
    const MANUAL_BUNDLES = {
      eh: {
        mainModule: '../lib/duckdb-eh.wasm',
        mainWorker: '../lib/duckdb-browser-eh.worker.js'
      }
    };
    const bundle = await duckdb.selectBundle(MANUAL_BUNDLES);
    const logger = new duckdb.VoidLogger();

    let retries = 5;
    let connected = false;
    while (retries > 0 && !connected) {
      const worker = new Worker(bundle.mainWorker);
      localDb = new duckdb.AsyncDuckDB(logger, worker);
      try {
        await localDb.instantiate(bundle.mainModule, bundle.pthreadWorker);

        // Explicitly register both .db and .wal handles as OPFS (protocol 3) before open().
        if (
          dbPath.startsWith('opfs://') &&
          typeof localDb.registerFileHandle === 'function' &&
          typeof navigator !== 'undefined' &&
          navigator.storage &&
          typeof navigator.storage.getDirectory === 'function'
        ) {
          const root = await navigator.storage.getDirectory();
          if (root && typeof root.getFileHandle === 'function') {
            const bareName = dbPath.slice('opfs://'.length);
            const dbHandle = await root.getFileHandle(bareName, { create: true });
            const walHandle = await root.getFileHandle(`${bareName}.wal`, { create: true });
            await localDb.registerFileHandle(dbPath, dbHandle, 3, true);
            await localDb.registerFileHandle(`${dbPath}.wal`, walHandle, 3, true);
          }
        }

        await localDb.open({
          path: dbPath,
          accessMode: 3 /* READ_WRITE */
        });
        localConn = await localDb.connect();
        await localConn.query("SET max_expression_depth TO 10000");
        try {
          await localConn.query("SET memory_limit = '2048MB'");
          await localConn.query("SET max_vacuum_tasks = 0");
          await localConn.query("SET storage_compatibility_version = 'v1.2.0'");
          await localConn.query("SET preserve_insertion_order = false");
          await localConn.query("SET threads = 1");
        } catch (pragmaErr) {}
        await localConn.query("CREATE TABLE IF NOT EXISTS _lock_test (id INT); DROP TABLE _lock_test;");
        connected = true;
      } catch (e) {
        console.error("DuckDB locked or failed. Retries left: " + retries, e);
        if (localConn) {
          try {
            await localConn.close();
          } catch (e2) {}
          localConn = null;
        }
        if (localDb) {
          if (typeof localDb.reset === 'function') {
            try {
              await localDb.reset();
            } catch (rstErr) {}
          }
          if (typeof localDb.dropFiles === 'function') {
            try {
              await localDb.dropFiles([dbPath, `${dbPath}.wal`]);
            } catch (dropErr) {}
          }
          try {
            await localDb.terminate();
          } catch (termErr) {}
          localDb = null;
        }
        retries--;
        if (retries === 0) {
          throw new Error("OPFS lock acquisition failed after 5 retries; existing database preserved without wiping.");
        }
        console.log("Waiting 3 seconds for Firefox to release the OPFS lock...");
        await new Promise(r => setTimeout(r, 3000));
      }
    }

    // Clean up any leftover staging file from older builds
    if (dbPath === 'opfs://bluesky_trends.db') {
      await wipeDatabaseFiles('bluesky_trends_staging.db', false);
    }

    await localConn.query(`
      CREATE TABLE IF NOT EXISTS trends (
        captured_at TIMESTAMP,
        raw_json VARCHAR
      );
    `);
    await localConn.query(`
      CREATE TABLE IF NOT EXISTS topic_longevity (
        topic VARCHAR PRIMARY KEY,
        total_ms BIGINT,
        is_active BOOLEAN
      );
    `);
    // Drop legacy ART index that bloated OPFS blocks and slowed checkpoints
    await localConn.query("DROP INDEX IF EXISTS idx_captured_at");

    const colRes = await localConn.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'trends'");
    const columns = colRes.toArray().map(r => (r && r.toJSON ? r.toJSON().column_name : r.column_name));
    if (!columns.includes('viewer_did')) await localConn.query("ALTER TABLE trends ADD COLUMN viewer_did VARCHAR");
    if (!columns.includes('is_flutter')) await localConn.query("ALTER TABLE trends ADD COLUMN is_flutter BOOLEAN");
    if (!columns.includes('gap_ms')) await localConn.query("ALTER TABLE trends ADD COLUMN gap_ms INTEGER");
    if (!columns.includes('payload_hash')) await localConn.query("ALTER TABLE trends ADD COLUMN payload_hash VARCHAR");

    if (dbPath === 'opfs://bluesky_trends.db' && navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      if (est && est.usage && est.quota && est.usage / est.quota > 0.95) {
        console.log(`[${new Date().toISOString()}] OPFS Quota > 95%. Culling oldest 10% of trends.`);
        await localConn.query(`
          DELETE FROM trends WHERE rowid <= (
            SELECT MIN(rowid) + CAST(COUNT(*) * 0.1 AS BIGINT) FROM trends
          )
        `);
        await localConn.query("VACUUM");
        await localConn.query("CHECKPOINT");
        console.log(`[${new Date().toISOString()}] OPFS database vacuumed and checkpointed.`);
      }
    }

    if (dbPath === 'opfs://bluesky_trends.db') {
      try {
        const countRes = await localConn.query("SELECT COUNT(*) AS c FROM trends");
        const dbCount = extractRowCount(countRes);
        state.eventCount = dbCount;
        if (typeof browser !== 'undefined' && browser.storage && browser.storage.local && browser.storage.local.set) {
          await browser.storage.local.set({ eventCount: dbCount });
        }
      } catch (countErr) {}
    }

    state.db = localDb;
    state.conn = localConn;
    state.activeDbPath = dbPath;
    state.uncheckpointedCount = 0;
    console.log(`[${new Date().toISOString()}] DuckDB successfully initialized on OPFS!`);
    if (!skipLongevity) await rebuildLongevityState(false);
  } catch (e) {
    console.error(`[${new Date().toISOString()}] Failed to initialize DuckDB`, e);
  } finally {
    state.isInitializing = false;
  }
}
