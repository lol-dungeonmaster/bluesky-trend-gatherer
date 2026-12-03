import {
  sqlString,
  extractRowCount,
  getTableBounds,
  getLatestCaptureEpochMs,
  initParquet,
  persistLongevityBatch,
  rebuildLongevityState,
  getDatabaseSizeStr,
  wipeDatabaseFiles,
  isFatalDatabaseError,
  recoverDatabase,
  terminateDatabase,
  initDatabase,
  LONGEVITY_SCAN_BATCH_SIZE
} from '../src/background/db.js';
import { state } from '../src/background/state.js';
import * as duckdb from '@duckdb/duckdb-wasm';

jest.mock('@duckdb/duckdb-wasm', () => {
  const AsyncDuckDB = jest.fn();
  AsyncDuckDB.prototype.instantiate = jest.fn();
  AsyncDuckDB.prototype.open = jest.fn();
  AsyncDuckDB.prototype.connect = jest.fn();
  AsyncDuckDB.prototype.terminate = jest.fn();
  AsyncDuckDB.prototype.reset = jest.fn();
  AsyncDuckDB.prototype.flushFiles = jest.fn();
  AsyncDuckDB.prototype.dropFiles = jest.fn();
  AsyncDuckDB.prototype.registerFileHandle = jest.fn();

  return {
    selectBundle: jest.fn().mockResolvedValue({ mainWorker: 'worker.js', mainModule: 'module.wasm', pthreadWorker: 'pthread.js' }),
    VoidLogger: jest.fn(),
    AsyncDuckDB: AsyncDuckDB
  };
});

jest.mock('parquet-wasm/esm/parquet_wasm.js', () => ({
  default: jest.fn().mockResolvedValue()
}));

describe('db.js', () => {
  let originalStorage;

  beforeEach(() => {
    state.parquetWasmInitialized = false;
    state.conn = null;
    state.db = null;
    state.activeDbPath = 'opfs://bluesky_trends.db';
    state.isInitializing = false;
    state.eventCount = 0;
    state.uncheckpointedCount = 0;
    state.longevityState = {};
    state.previousTopics = new Set();

    global.browser = {
      runtime: {
        getURL: jest.fn().mockReturnValue('url')
      },
      storage: {
        local: {
          set: jest.fn().mockResolvedValue()
        }
      }
    };

    originalStorage = global.navigator.storage;
    Object.defineProperty(global.navigator, 'storage', {
      value: {
        estimate: jest.fn(),
        getDirectory: jest.fn()
      },
      configurable: true
    });

    global.Worker = jest.fn();

    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    Object.defineProperty(global.navigator, 'storage', {
      value: originalStorage,
      configurable: true
    });
    jest.restoreAllMocks();
  });

  describe('sqlString, extractRowCount & getTableBounds', () => {
    it('escapes SQL strings safely', () => {
      expect(sqlString(null)).toBe("''");
      expect(sqlString("a'b\x00c")).toBe("'a''bc'");
    });

    it('extracts row counts across formats and edge cases', () => {
      expect(extractRowCount(null)).toBe(0);
      expect(extractRowCount({ toArray: () => [] })).toBe(0);
      expect(extractRowCount({ toArray: () => [null] })).toBe(0);
      expect(extractRowCount({ toArray: () => [{}] })).toBe(0);
      expect(extractRowCount({ toArray: () => [{ c: 12 }] })).toBe(12);
      expect(extractRowCount({ toArray: () => [{ count: 34 }] })).toBe(34);
      expect(extractRowCount({ toArray: () => [{ toJSON: () => ({ other: 56 }) }] })).toBe(56);
      expect(extractRowCount({ toArray: () => [{ c: 'bad' }] })).toBe(0);
      expect(extractRowCount({ toArray: () => [{ count: 'bad' }] })).toBe(0);
      expect(extractRowCount({ toArray: () => [{ other: 'bad' }] })).toBe(0);
    });

    it('computes table bounds across formats', async () => {
      expect(await getTableBounds(null)).toEqual({ totalCount: 0, minRowId: null, maxRowId: null });

      const connEmpty = { query: jest.fn().mockResolvedValue({ toArray: () => [] }) };
      expect(await getTableBounds(connEmpty)).toEqual({ totalCount: 0, minRowId: null, maxRowId: null });

      const connNullRow = { query: jest.fn().mockResolvedValue({ toArray: () => [null] }) };
      expect(await getTableBounds(connNullRow)).toEqual({ totalCount: 0, minRowId: null, maxRowId: null });

      const connWithBounds = {
        query: jest.fn().mockResolvedValue({
          toArray: () => [{ toJSON: () => ({ c: 10, min_rid: 0, max_rid: 9 }) }]
        })
      };
      expect(await getTableBounds(connWithBounds)).toEqual({ totalCount: 10, minRowId: 0, maxRowId: 9 });

      const connCountField = {
        query: jest.fn().mockResolvedValue({
          toArray: () => [{ count: 5 }]
        })
      };
      expect(await getTableBounds(connCountField)).toEqual({ totalCount: 5, minRowId: null, maxRowId: null });

      const connFallbackField = {
        query: jest.fn().mockResolvedValue({
          toArray: () => [{ total: 7 }]
        })
      };
      expect(await getTableBounds(connFallbackField)).toEqual({ totalCount: 7, minRowId: null, maxRowId: null });

      const connEmptyObj = {
        query: jest.fn().mockResolvedValue({
          toArray: () => [{}]
        })
      };
      expect(await getTableBounds(connEmptyObj)).toEqual({ totalCount: 0, minRowId: null, maxRowId: null });
    });

    it('reads latest capture epoch ms across Date, number, bigint, string, null, and error', async () => {
      expect(await getLatestCaptureEpochMs(null)).toBeNull();
      expect(await getLatestCaptureEpochMs({ query: jest.fn().mockResolvedValue({ toArray: () => [] }) })).toBeNull();
      expect(await getLatestCaptureEpochMs({ query: jest.fn().mockResolvedValue({ toArray: () => [{ max_ts: null }] }) })).toBeNull();
      expect(await getLatestCaptureEpochMs({ query: jest.fn().mockResolvedValue({ toArray: () => [{ toJSON: () => ({ max_ts: new Date(5000) }) }] }) })).toBe(5000);
      expect(await getLatestCaptureEpochMs({ query: jest.fn().mockResolvedValue({ toArray: () => [{ max_ts: 6000 }] }) })).toBe(6000);
      expect(await getLatestCaptureEpochMs({ query: jest.fn().mockResolvedValue({ toArray: () => [{ max_ts: BigInt(7000) }] }) })).toBe(7000);
      expect(await getLatestCaptureEpochMs({ query: jest.fn().mockResolvedValue({ toArray: () => [{ max_ts: '2026-01-01T00:00:00Z' }] }) })).toBe(new Date('2026-01-01T00:00:00Z').getTime());
      expect(await getLatestCaptureEpochMs({ query: jest.fn().mockResolvedValue({ toArray: () => [{ max_ts: 'bad-date' }] }) })).toBeNull();
      expect(await getLatestCaptureEpochMs({ query: jest.fn().mockRejectedValue(new Error('err')) })).toBeNull();
    });
  });

  describe('initParquet', () => {
    it('initializes parquet wasm once', async () => {
      await initParquet();
      expect(state.parquetWasmInitialized).toBe(true);
      await initParquet();
    });
  });

  describe('persistLongevityBatch', () => {
    it('bails safely on missing conn, empty entries, or missing query', async () => {
      await persistLongevityBatch([{ topic: 'a', total_ms: 1, is_active: true }], null);
      await persistLongevityBatch([], { query: jest.fn() });
      await persistLongevityBatch([{ topic: 'a', total_ms: 1, is_active: true }], {});
    });

    it('persists entries via heap-allocated SQL batches of 200', async () => {
      const conn = { query: jest.fn().mockResolvedValue() };
      const entries = Array.from({ length: 220 }, (_, i) => ({
        topic: `t'_${i}`,
        total_ms: i === 0 ? undefined : i * 10,
        is_active: i % 2 === 0
      }));
      await persistLongevityBatch(entries, conn);
      expect(conn.query).toHaveBeenCalledTimes(2);
    });
  });

  describe('rebuildLongevityState', () => {
    it('bails if no connection', async () => {
      await rebuildLongevityState();
      expect(state.longevityState).toEqual({});
    });

    it('loads cached longevity from topic_longevity when available', async () => {
      state.conn = {
        query: jest.fn().mockResolvedValueOnce({
          toArray: () => [
            { toJSON: () => ({ topic: 'alpha', total_ms: 4500, is_active: true }) },
            { topic: 'beta', total_ms: 0, is_active: false }
          ]
        })
      };
      await rebuildLongevityState(false);
      expect(state.longevityState).toEqual({ alpha: 4500, beta: 0 });
      expect(state.previousTopics.has('alpha')).toBe(true);
      expect(state.previousTopics.has('beta')).toBe(false);
      expect(state.conn.query).toHaveBeenCalledTimes(1);
    });

    it('rebuilds longevity via rowid window batches when topic_longevity is empty', async () => {
      const mockQuery = jest.fn()
        .mockResolvedValueOnce({ toArray: () => [] })
        .mockResolvedValueOnce({ toArray: () => [{ c: 6, min_rid: 0, max_rid: 5 }] })
        .mockResolvedValueOnce({
          toArray: () => [
            null,
            { gap_ms: 100, raw_json: JSON.stringify([{ topic: 'a' }, { topic: 'b' }]), toJSON: () => ({ gap_ms: 100, raw_json: JSON.stringify([{ topic: 'a' }, { topic: 'b' }]) }) },
            { gap_ms: 200, raw_json: [{ topic: 'a' }, { topic: 'c' }, { topic: '' }, null, {}] },
            { gap_ms: 300, raw_json: 'invalid json' },
            { gap_ms: 50, raw_json: JSON.stringify([{ topic: 'c' }]) },
            { gap_ms: undefined, raw_json: [{ topic: 'c' }] },
            { gap_ms: 10, raw_json: { not: 'an array' } }
          ]
        })
        .mockResolvedValueOnce({ toArray: () => [] }) // DELETE
        .mockResolvedValueOnce({ toArray: () => [] }) // INSERT
        .mockResolvedValueOnce({ toArray: () => [] }); // CHECKPOINT

      state.conn = { query: mockQuery };
      await rebuildLongevityState(false);

      expect(state.longevityState).toEqual({
        a: 200,
        b: 0,
        c: 0
      });
    });

    it('falls back to LIMIT/OFFSET loop when bounds lack min_rid/max_rid or forceFullScan is true', async () => {
      const fullBatch = Array.from({ length: LONGEVITY_SCAN_BATCH_SIZE }, () => ({
        gap_ms: 10,
        raw_json: JSON.stringify([{ topic: 'loop' }])
      }));
      const mockQuery = jest.fn()
        .mockResolvedValueOnce({ toArray: () => [{ c: LONGEVITY_SCAN_BATCH_SIZE }] })
        .mockResolvedValueOnce({ toArray: () => fullBatch })
        .mockResolvedValueOnce({ toArray: () => [] })
        .mockResolvedValueOnce({ toArray: () => [] })
        .mockResolvedValueOnce({ toArray: () => [] })
        .mockResolvedValueOnce({ toArray: () => [] });

      state.conn = { query: mockQuery };
      await rebuildLongevityState(true);
      expect(state.longevityState.loop).toBe((LONGEVITY_SCAN_BATCH_SIZE - 1) * 10);
    });

    it('falls back gracefully if topic_longevity query throws and stops on partial batch', async () => {
      const mockQuery = jest.fn()
        .mockRejectedValueOnce(new Error('no topic_longevity table'))
        .mockResolvedValueOnce({ toArray: () => [{ c: 1 }] })
        .mockResolvedValueOnce({ toArray: () => [{ gap_ms: 10, raw_json: '[]' }] })
        .mockRejectedValueOnce(new Error('persist error ignored'));

      state.conn = { query: mockQuery };
      await rebuildLongevityState(false);
      expect(state.longevityState).toEqual({});
    });

    it('catches and logs outer error', async () => {
      state.conn = {
        query: jest.fn().mockRejectedValue(new Error('db error'))
      };
      await rebuildLongevityState(true);
      expect(console.error).toHaveBeenCalled();
    });
  });

  describe('getDatabaseSizeStr', () => {
    it('reads exact OPFS file sizes via root.entries() when unlocked and falls back to estimate()', async () => {
      global.navigator.storage.getDirectory.mockResolvedValueOnce({
        entries: async function* () {
          yield ['bluesky_trends.db', { kind: 'file', getFile: async () => ({ size: 1024 * 1024 * 24 }) }];
          yield ['bluesky_trends.db.wal', { kind: 'file', getFile: async () => ({ size: 0 }) }];
          yield ['subdir', { kind: 'directory' }];
        }
      });
      expect(await getDatabaseSizeStr()).toBe('24.0 MB');

      // Falls back to estimate() when getFile() throws due to open SyncAccessHandle
      global.navigator.storage.getDirectory.mockResolvedValueOnce({
        entries: async function* () {
          yield ['bluesky_trends.db', { kind: 'file', getFile: async () => { throw new Error('locked'); } }];
        }
      });
      global.navigator.storage.estimate.mockResolvedValue({ usage: 500 });
      expect(await getDatabaseSizeStr()).toBe('500 B');
    });

    it('returns size in B, KB, MB and handles edge cases', async () => {
      global.navigator.storage.estimate.mockResolvedValue({ usage: 500 });
      expect(await getDatabaseSizeStr()).toBe('500 B');

      global.navigator.storage.estimate.mockResolvedValue(null);
      expect(await getDatabaseSizeStr()).toBe('0 B');

      global.navigator.storage.estimate.mockResolvedValue({ quota: 100 });
      expect(await getDatabaseSizeStr()).toBe('0 B');

      global.navigator.storage.estimate.mockResolvedValue({ usage: 1024 * 500 });
      expect(await getDatabaseSizeStr()).toBe('500.0 KB');

      global.navigator.storage.estimate.mockResolvedValue({ usage: 1024 * 1024 * 5 });
      expect(await getDatabaseSizeStr()).toBe('5.0 MB');

      global.navigator.storage.estimate.mockRejectedValue(new Error('err'));
      expect(await getDatabaseSizeStr()).toBe('0 B');

      Object.defineProperty(global.navigator, 'storage', { value: undefined, configurable: true });
      expect(await getDatabaseSizeStr()).toBe('0 B');
    });
  });

  describe('wipeDatabaseFiles', () => {
    it('removes OPFS db, wal, and orphaned entries with retry-on-lock support', async () => {
      let calls = 0;
      const mockRemoveEntry = jest.fn().mockImplementation(name => {
        calls++;
        if (calls === 1) return Promise.reject(Object.assign(new Error('busy'), { name: 'NoModificationAllowedError' }));
        if (name.endsWith('.wal')) return Promise.reject(Object.assign(new Error('gone'), { name: 'NotFoundError' }));
        return Promise.resolve();
      });
      global.navigator.storage.getDirectory.mockResolvedValue({
        entries: async function* () {
          yield ['orphan_swap.tmp', { kind: 'file' }];
        },
        removeEntry: mockRemoveEntry
      });
      await wipeDatabaseFiles('bluesky_trends.db', true);
      expect(mockRemoveEntry).toHaveBeenCalledWith('orphan_swap.tmp', { recursive: true });
    });

    it('throws in strict wipeAllOpfs mode if main db remains locked after retries', async () => {
      jest.useFakeTimers();
      const mockRemoveEntry = jest.fn().mockRejectedValue(new Error('still locked'));
      global.navigator.storage.getDirectory.mockResolvedValue({ removeEntry: mockRemoveEntry });
      const p = expect(wipeDatabaseFiles('bluesky_trends.db', true)).rejects.toThrow('Failed to delete locked OPFS file');
      await jest.runAllTimersAsync();
      await p;
      jest.useRealTimers();
    });

    it('handles missing files, getDirectory errors, and missing navigator.storage in non-strict mode', async () => {
      jest.useFakeTimers();
      const mockRemoveEntry = jest.fn().mockRejectedValue(new Error('missing'));
      global.navigator.storage.getDirectory.mockResolvedValue({ removeEntry: mockRemoveEntry });
      const p = wipeDatabaseFiles('bluesky_trends_staging.db', false);
      await jest.runAllTimersAsync();
      await p;
      jest.useRealTimers();

      global.navigator.storage.getDirectory.mockRejectedValue(new Error('denied'));
      await wipeDatabaseFiles();
      expect(console.error).toHaveBeenCalled();

      Object.defineProperty(global.navigator, 'storage', { value: undefined, configurable: true });
      await wipeDatabaseFiles();
    });
  });

  describe('terminateDatabase', () => {
    it('checkpoints pending rows, flushes, resets DB before dropFiles, closes connection, and terminates db', async () => {
      const query = jest.fn().mockResolvedValue();
      const flushFiles = jest.fn().mockResolvedValue();
      const reset = jest.fn().mockResolvedValue();
      const dropFiles = jest.fn().mockResolvedValue();
      state.uncheckpointedCount = 5;
      state.activeDbPath = null;
      state.conn = { query, close: jest.fn().mockResolvedValue() };
      state.db = { flushFiles, reset, dropFiles, terminate: jest.fn().mockResolvedValue() };

      await terminateDatabase();

      expect(query).toHaveBeenCalledWith('CHECKPOINT');
      expect(flushFiles).toHaveBeenCalled();
      expect(reset).toHaveBeenCalled();
      expect(dropFiles).toHaveBeenCalledWith(['opfs://bluesky_trends.db', 'opfs://bluesky_trends.db.wal']);
      expect(state.uncheckpointedCount).toBe(0);
      expect(state.conn).toBeNull();
      expect(state.db).toBeNull();
    });

    it('catches checkpoint/flush/reset/drop/close/terminate errors silently', async () => {
      state.uncheckpointedCount = 2;
      state.conn = {
        query: jest.fn().mockRejectedValue(new Error('ckpt err')),
        close: jest.fn().mockRejectedValue(new Error('err'))
      };
      state.db = {
        flushFiles: jest.fn().mockRejectedValue(new Error('flush err')),
        reset: jest.fn().mockRejectedValue(new Error('reset err')),
        dropFiles: jest.fn().mockRejectedValue(new Error('drop err')),
        terminate: jest.fn().mockRejectedValue(new Error('err'))
      };

      await terminateDatabase();

      expect(state.conn).toBeNull();
      expect(state.db).toBeNull();
      expect(state.uncheckpointedCount).toBe(0);
    });
  });

  describe('isFatalDatabaseError & recoverDatabase', () => {
    it('detects fatal/invalidated DuckDB errors across Error objects, strings, and nullish values', () => {
      expect(isFatalDatabaseError(new Error('FATAL Error: Failed: database has been invalidated'))).toBe(true);
      expect(isFatalDatabaseError('Failed to create checkpoint because of error')).toBe(true);
      expect(isFatalDatabaseError(new Error('Syntax error'))).toBe(false);
      expect(isFatalDatabaseError(null)).toBe(false);
    });

    it('bails if already initializing and restarts DuckDB cleanly when invalidated', async () => {
      state.isInitializing = true;
      expect(await recoverDatabase(true)).toBe(false);

      state.isInitializing = false;
      state.uncheckpointedCount = 12;
      const mockRecoveredConn = {
        query: jest.fn().mockResolvedValue({ toArray: () => [] }),
        close: jest.fn()
      };
      duckdb.AsyncDuckDB.mockImplementation(() => ({
        instantiate: jest.fn(),
        open: jest.fn(),
        connect: jest.fn().mockResolvedValue(mockRecoveredConn),
        terminate: jest.fn(),
        reset: jest.fn(),
        flushFiles: jest.fn(),
        dropFiles: jest.fn(),
        registerFileHandle: jest.fn().mockResolvedValue()
      }));

      expect(await recoverDatabase()).toBe(true);
      expect(state.uncheckpointedCount).toBe(0);
      expect(state.conn).toBe(mockRecoveredConn);
      duckdb.selectBundle.mockClear();
    });
  });

  describe('initDatabase', () => {
    let mockConn;
    let mockDbInstance;

    beforeEach(() => {
      mockConn = {
        query: jest.fn().mockResolvedValue({ toArray: () => [] }),
        close: jest.fn()
      };

      mockDbInstance = {
        instantiate: jest.fn(),
        open: jest.fn(),
        connect: jest.fn().mockResolvedValue(mockConn),
        terminate: jest.fn(),
        flushFiles: jest.fn(),
        dropFiles: jest.fn(),
        registerFileHandle: jest.fn().mockResolvedValue()
      };

      duckdb.AsyncDuckDB.mockImplementation(() => mockDbInstance);
    });

    it('bails if already initializing or db exists', async () => {
      state.db = {};
      await initDatabase();
      expect(duckdb.selectBundle).not.toHaveBeenCalled();

      state.db = null;
      state.isInitializing = true;
      await initDatabase();
      expect(duckdb.selectBundle).not.toHaveBeenCalled();
    });

    it('registers both .db and .wal OPFS handles, drops legacy index, sets memory_limit, and syncs count', async () => {
      const mockGetFileHandle = jest.fn().mockResolvedValue({ kind: 'file' });
      global.navigator.storage.getDirectory.mockResolvedValue({
        getFileHandle: mockGetFileHandle,
        removeEntry: jest.fn().mockResolvedValue()
      });

      mockConn.query.mockImplementation(q => {
        if (q.includes('information_schema.columns')) {
          return Promise.resolve({ toArray: () => [{ toJSON: () => ({ column_name: 'test' }) }] });
        }
        if (q.includes('SELECT COUNT(*) AS c FROM trends')) {
          return Promise.resolve({ toArray: () => [{ c: 77 }] });
        }
        return Promise.resolve({ toArray: () => [] });
      });

      await initDatabase(true);

      expect(state.db).toBeDefined();
      expect(state.conn).toBeDefined();
      expect(state.eventCount).toBe(77);
      expect(mockDbInstance.registerFileHandle).toHaveBeenCalledWith('opfs://bluesky_trends.db', { kind: 'file' }, 3, true);
      expect(mockDbInstance.registerFileHandle).toHaveBeenCalledWith('opfs://bluesky_trends.db.wal', { kind: 'file' }, 3, true);
      expect(mockDbInstance.open).toHaveBeenCalledWith({ path: 'opfs://bluesky_trends.db', accessMode: 3 });
      expect(mockConn.query).toHaveBeenCalledWith("SET memory_limit = '2048MB'");
      expect(mockConn.query).toHaveBeenCalledWith("SET max_vacuum_tasks = 0");
      expect(mockConn.query).toHaveBeenCalledWith("SET storage_compatibility_version = 'v1.2.0'");
      expect(mockConn.query).toHaveBeenCalledWith("SET preserve_insertion_order = false");
      expect(mockConn.query).toHaveBeenCalledWith("DROP INDEX IF EXISTS idx_captured_at");
      expect(state.isInitializing).toBe(false);
    });

    it('supports custom dbPath without overwriting main eventCount', async () => {
      state.eventCount = 999;
      await initDatabase(true, 'opfs://custom.db');
      expect(mockDbInstance.open).toHaveBeenCalledWith({ path: 'opfs://custom.db', accessMode: 3 });
      expect(state.eventCount).toBe(999);
    });

    it('handles pragma errors, plain column objects, and count errors gracefully', async () => {
      delete global.browser.storage;
      mockConn.query.mockImplementation(q => {
        if (q.includes('memory_limit')) return Promise.reject(new Error('unsupported pragma'));
        if (q.includes('information_schema.columns')) {
          return Promise.resolve({
            toArray: () => [
              { column_name: 'viewer_did' },
              { column_name: 'is_flutter' },
              { column_name: 'gap_ms' },
              { column_name: 'payload_hash' }
            ]
          });
        }
        if (q.includes('SELECT COUNT(*) AS c FROM trends')) {
          return Promise.reject(new Error('count failed'));
        }
        return Promise.resolve({ toArray: () => [] });
      });

      await initDatabase(false);
      expect(state.db).toBeDefined();
    });

    it('handles opfs quota > 95% using rowid culling', async () => {
      global.navigator.storage.estimate.mockResolvedValue({ usage: 96, quota: 100 });
      await initDatabase(true);
      expect(mockConn.query).toHaveBeenCalledWith(expect.stringContaining('DELETE FROM trends WHERE rowid <='));
      expect(mockConn.query).toHaveBeenCalledWith('VACUUM');
      expect(mockConn.query).toHaveBeenCalledWith('CHECKPOINT');
    });

    it('does not vacuum if opfs quota <= 95% or missing storage', async () => {
      global.navigator.storage.estimate.mockResolvedValue({ usage: 95, quota: 100 });
      await initDatabase(true);
      expect(mockConn.query).not.toHaveBeenCalledWith('VACUUM');
      state.db = null;

      Object.defineProperty(global.navigator, 'storage', { value: undefined, configurable: true });
      await initDatabase(true);
      expect(mockConn.query).not.toHaveBeenCalledWith('VACUUM');
    });

    it('NEVER wipes OPFS when all 5 lock retries fail (preserves user data)', async () => {
      const mockRemoveEntry = jest.fn();
      global.navigator.storage.getDirectory.mockResolvedValue({ removeEntry: mockRemoveEntry });
      mockDbInstance.open.mockRejectedValue(new Error('locked'));
      mockDbInstance.dropFiles.mockRejectedValueOnce(new Error('drop err'));
      mockDbInstance.terminate.mockRejectedValueOnce(new Error('term err'));

      jest.useFakeTimers();
      const initPromise = initDatabase(true);
      await jest.runAllTimersAsync();
      await initPromise;
      jest.useRealTimers();

      expect(mockRemoveEntry).not.toHaveBeenCalled();
      expect(mockDbInstance.terminate).toHaveBeenCalledTimes(5);
      expect(state.db).toBeNull();
      expect(state.conn).toBeNull();
      expect(state.isInitializing).toBe(false);
    });

    it('recovers when lock clears on retry with fresh Worker and ignores conn.close error', async () => {
      mockConn.close.mockRejectedValue(new Error('close err'));
      let attempt = 0;
      mockConn.query.mockImplementation(q => {
        if (q.includes('_lock_test')) {
          attempt++;
          if (attempt === 1) return Promise.reject(new Error('lock test failed'));
        }
        return Promise.resolve({ toArray: () => [] });
      });

      jest.useFakeTimers();
      const initPromise = initDatabase(true);
      await jest.runAllTimersAsync();
      await initPromise;
      jest.useRealTimers();

      expect(mockConn.close).toHaveBeenCalled();
      expect(state.db).toBeDefined();
    });

    it('handles bundle error and resets isInitializing', async () => {
      duckdb.selectBundle.mockRejectedValueOnce(new Error('bundle error'));
      await initDatabase();
      expect(state.isInitializing).toBe(false);
      expect(console.error).toHaveBeenCalled();
    });
  });
});
