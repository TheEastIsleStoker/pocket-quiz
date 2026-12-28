import { IDB_NAMES, STORAGE_KEYS } from '../types';
import type { Bank, MigrationState, StorageBackupV2 } from '../types';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type Data = Pick<StorageBackupV2, 'stats' | 'prefs' | 'attemptLog' | 'activeSession' | 'sequentialCursors' | 'extraBanks'> & {
  migration: MigrationState | null;
  receipts: string[];
  lastSavedAt: number;
  lastBackupAt: number;
};
export type Key = keyof Data;
export const fields: Key[] = ['stats', 'prefs', 'attemptLog', 'activeSession', 'sequentialCursors', 'extraBanks'];
export const allKeys: Key[] = [...fields, 'migration', 'receipts', 'lastSavedAt', 'lastBackupAt'];
export type RawData = Partial<Record<Key, unknown>>;
export interface Change<T> { result: T; set?: Partial<Data>; putBanks?: Bank[] }
export interface Backend {
  transaction<T>(keys: Key[], write: boolean, change: (raw: RawData) => Change<T>): Promise<T>;
  dump(): Promise<unknown>;
}

export class PayloadError extends Error {
  constructor(readonly reason: 'CORRUPT' | 'UNSUPPORTED_VERSION', key: string) {
    super(`${key}：${reason === 'CORRUPT' ? '存档损坏' : '版本不受支持'}，已停止写入，请导出原始数据检查。`);
  }
}

// Missing values are absence, not JSON null. Invalid values never reach a default decoder.
export function parseStored(key: string, value: unknown): unknown {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new PayloadError('CORRUPT', key);
  try { return JSON.parse(value); }
  catch { throw new PayloadError('CORRUPT', key); }
}

export function localBackend(ls: StorageLike | null): Backend {
  let memory: string | null = null;
  const read = () => ls ? ls.getItem(STORAGE_KEYS.snapshot) : memory;
  function legacy() {
    const raw: RawData = {};
    if (ls) for (const key of allKeys) raw[key] = ls.getItem(STORAGE_KEYS[key]);
    return raw;
  }
  function load(): RawData {
    const snapshot = read();
    if (snapshot === null) {
      const raw = legacy();
      for (const key of allKeys) raw[key] = parseStored(key, raw[key]);
      return raw;
    }
    const value = parseStored(STORAGE_KEYS.snapshot, snapshot);
    if (!value || typeof value !== 'object' || !('version' in value)) throw new PayloadError('CORRUPT', STORAGE_KEYS.snapshot);
    if (value.version !== 2) throw new PayloadError('UNSUPPORTED_VERSION', STORAGE_KEYS.snapshot);
    if (!('data' in value) || !value.data || typeof value.data !== 'object' || Array.isArray(value.data)) {
      throw new PayloadError('CORRUPT', STORAGE_KEYS.snapshot);
    }
    return value.data;
  }
  return {
    async dump() { return { snapshot: read(), legacy: legacy() }; },
    async transaction(keys, write, change) {
      const run = () => {
        const data = load();
        const { result, set, putBanks } = change(data);
        if (set || putBanks) {
          Object.assign(data, set);
          if (putBanks) {
            const banks = new Map(((data.extraBanks ?? []) as Bank[]).map(b => [b.bankId, b]));
            for (const bank of putBanks) banks.set(bank.bankId, bank);
            data.extraBanks = [...banks.values()];
          }
          // One atomic setItem. Legacy keys are read only until this first successful commit.
          const encoded = JSON.stringify({ version: 2, data });
          if (ls) ls.setItem(STORAGE_KEYS.snapshot, encoded);
          else memory = encoded;
        }
        return result;
      };
      // No await between read and write. Coordinate other tabs where Web Locks are available.
      if (ls && write && typeof globalThis.location !== 'undefined'
        && typeof globalThis.navigator?.locks?.request === 'function') {
        return navigator.locks.request(STORAGE_KEYS.snapshot, run);
      }
      return run();
    },
  };
}

export function openDatabase(factory: IDBFactory, legacy = false): Promise<IDBDatabase | null> {
  return new Promise((resolve, reject) => {
    const request = legacy ? factory.open(IDB_NAMES.v1ExtraBanks) : factory.open(IDB_NAMES.v2, 1);
    let cancelled = false;
    request.onblocked = () => {
      cancelled = true;
      reject(new DOMException('数据库被其他页面占用，请关闭后刷新。', 'VersionError'));
    };
    request.onupgradeneeded = () => {
      if (legacy || cancelled) {
        // A read-only migration probe must not create an empty v1 database.
        request.transaction!.abort();
        resolve(null);
        return;
      }
      const db = request.result;
      db.createObjectStore('kv');
      db.createObjectStore('extra_banks', { keyPath: 'bankId' });
    };
    request.onsuccess = () => cancelled ? request.result.close() : resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function legacyBanks(factory: IDBFactory): Promise<unknown[]> {
  const db = await openDatabase(factory, true);
  if (!db) return [];
  try {
    if (!db.objectStoreNames.contains('extra_banks')) throw new PayloadError('CORRUPT', IDB_NAMES.v1ExtraBanks);
    return await new Promise<unknown[]>((resolve, reject) => {
      const tx = db.transaction('extra_banks', 'readonly');
      const request = tx.objectStore('extra_banks').getAll();
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error ?? new DOMException('旧题库读取中止', 'AbortError'));
    });
  } finally { db.close(); }
}

export function indexedBackend(db: IDBDatabase): Backend {
  function transaction<T>(keys: Key[], write: boolean, change: (raw: RawData) => Change<T>, dump = false): Promise<T> {
    return new Promise((resolve, reject) => {
      const stores = write || keys.includes('extraBanks') ? ['kv', 'extra_banks'] : ['kv'];
      const tx = db.transaction(stores, write ? 'readwrite' : 'readonly');
      const kv = tx.objectStore('kv');
      const raw: RawData = {};
      let pending = keys.length;
      let result: T;
      let failure: unknown;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(failure ?? tx.error ?? new DOMException('存储事务已中止', 'AbortError'));
      // Queue all writes in the final success callback while the transaction is still active.
      function apply() {
        try {
          if (!dump) for (const key of keys) {
            if (key !== 'extraBanks') raw[key] = parseStored(key, raw[key]);
          }
          const update = change(raw);
          result = update.result;
          if (update.set) for (const key of Object.keys(update.set) as Key[]) {
            const value = update.set[key];
            if (key === 'extraBanks') {
              const store = tx.objectStore('extra_banks');
              store.clear();
              for (const bank of update.set.extraBanks!) store.put(bank);
            } else if (value === null) kv.delete(STORAGE_KEYS[key]);
            else kv.put(JSON.stringify(value), STORAGE_KEYS[key]);
          }
          if (update.putBanks) {
            const store = tx.objectStore('extra_banks');
            for (const bank of update.putBanks) store.put(bank);
          }
        } catch (error) {
          failure = error;
          tx.abort();
        }
      }
      if (!pending) apply();
      for (const key of keys) {
        const request = key === 'extraBanks' ? tx.objectStore('extra_banks').getAll() : kv.get(STORAGE_KEYS[key]);
        request.onsuccess = () => {
          raw[key] = request.result;
          if (!--pending) apply();
        };
      }
    });
  }
  return { transaction, dump: () => transaction(allKeys, false, result => ({ result }), true) };
}
