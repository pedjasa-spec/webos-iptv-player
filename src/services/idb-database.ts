import { createLogger } from '../utils/logger';

const log = createLogger('PersistenceDB');

const DB_NAME = 'iptv';
const DB_VERSION = 6;

export const EPG_STORE = 'epg-cache';
export const CATALOG_STORE = 'catalog-cache';
export const SUBTITLE_STORE = 'subtitle-cache';
export const PLAYLIST_STORE = 'playlist-cache';
export const STREAM_MIME_STORE = 'stream-mime-cache';
export const CHANNEL_HEALTH_STORE = 'channel-health-cache';
export const CACHE_META_STORE = 'cache-meta';
export const CACHE_STORES = [
  EPG_STORE,
  CATALOG_STORE,
  SUBTITLE_STORE,
  PLAYLIST_STORE,
  STREAM_MIME_STORE,
  CHANNEL_HEALTH_STORE,
] as const;
export type CacheStore = typeof CACHE_STORES[number];

export const USER_DATA_STORES = [
  'favorites',
  'reminders',
  'channel-state',
  'watchlist',
  'playback-progress',
  'recently-watched',
  'online-sub-picks',
  'catalog-state',
] as const;
export type UserDataStore = typeof USER_DATA_STORES[number];
export const USER_META_STORE = 'user-meta';

let dbPromise: Promise<IDBDatabase | null> | null = null;

export function cacheKeyPath(store: CacheStore): 'url' | 'key' {
  return store === EPG_STORE ? 'url' : 'key';
}

function ensureCacheIndexes(store: IDBObjectStore): void {
  if (!store.indexNames.contains('expiresAt')) store.createIndex('expiresAt', 'expiresAt');
  if (!store.indexNames.contains('lastAccessedAt')) {
    store.createIndex('lastAccessedAt', 'lastAccessedAt');
  }
}

const REQUIRED_STORES: readonly string[] = [
  ...CACHE_STORES,
  CACHE_META_STORE,
  ...USER_DATA_STORES,
  USER_META_STORE,
];

let lastOpenFailure: string | null = null;

/** Why the last open attempt failed (e.g. "VersionError: ..."), or null. */
export function getPersistenceOpenFailure(): string | null {
  return lastOpenFailure;
}

export function describeIdbError(err: unknown): string {
  if (err && typeof err === 'object' && 'name' in err) {
    const { name, message } = err as { name: unknown; message?: unknown };
    const text = typeof message === 'string' && message ? `: ${message}` : '';
    return `${String(name)}${text}`;
  }
  return String(err);
}

function upgradeSchema(req: IDBOpenDBRequest, event: IDBVersionChangeEvent): void {
  log.info(
    'Upgrading persistence database',
    'event=persistence.db.upgrade',
    `from=${event.oldVersion}`,
    `to=${event.newVersion ?? DB_VERSION}`,
  );
  const db = req.result;
  const tx = req.transaction;
  if (!tx) return;
  for (const storeName of CACHE_STORES) {
    let store: IDBObjectStore;
    if (!db.objectStoreNames.contains(storeName)) {
      store = db.createObjectStore(storeName, {
        keyPath: cacheKeyPath(storeName),
      });
    } else {
      store = tx.objectStore(storeName);
    }
    ensureCacheIndexes(store);
  }
  if (!db.objectStoreNames.contains(CACHE_META_STORE)) {
    db.createObjectStore(CACHE_META_STORE, { keyPath: 'category' });
  }
  for (const storeName of USER_DATA_STORES) {
    if (db.objectStoreNames.contains(storeName)) continue;
    const store = db.createObjectStore(storeName, { keyPath: 'key' });
    if (storeName === 'watchlist') store.createIndex('scope', 'scope');
    if (storeName === 'playback-progress') {
      store.createIndex('expiresAt', 'expiresAt');
      store.createIndex('updatedAt', 'updatedAt');
    }
    if (storeName === 'recently-watched') store.createIndex('updatedAt', 'updatedAt');
  }
  if (!db.objectStoreNames.contains(USER_META_STORE)) {
    db.createObjectStore(USER_META_STORE, { keyPath: 'key' });
  }
}

function requestOpen(version?: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = version === undefined
      ? indexedDB.open(DB_NAME)
      : indexedDB.open(DB_NAME, version);
    let settled = false;
    req.onupgradeneeded = (event) => upgradeSchema(req, event);
    req.onsuccess = () => {
      // A late success after "blocked" was already reported must not leak.
      if (settled) {
        req.result.close();
        return;
      }
      settled = true;
      resolve(req.result);
    };
    req.onerror = () => {
      settled = true;
      reject(req.error ?? new Error('IndexedDB open failed'));
    };
    req.onblocked = () => {
      if (settled) return;
      settled = true;
      const err = new Error('another connection holds an older version open');
      err.name = 'BlockedError';
      reject(err);
    };
  });
}

async function connect(): Promise<IDBDatabase> {
  try {
    return await requestOpen(DB_VERSION);
  } catch (err) {
    if (!(err && typeof err === 'object' && (err as { name?: unknown }).name === 'VersionError')) {
      throw err;
    }
  }
  // Another build of this app id (e.g. upstream) already upgraded the shared
  // database past DB_VERSION. IndexedDB never downgrades, so a fixed-version
  // open would fail forever: adopt the stored version and add on top of it
  // only the stores this build is missing.
  const current = await requestOpen();
  const missing = REQUIRED_STORES.filter(name => !current.objectStoreNames.contains(name));
  log.warn(
    'Stored database is newer than this build',
    'event=persistence.db.version.newer',
    `stored=${current.version}`,
    `expected=${DB_VERSION}`,
    `missing=${missing.join(',') || 'none'}`,
  );
  if (!missing.length) return current;
  const next = current.version + 1;
  current.close();
  return requestOpen(next);
}

export function openPersistenceDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  if (typeof indexedDB === 'undefined') {
    lastOpenFailure = 'IndexedDB is not supported';
    log.warn(
      'IndexedDB unavailable',
      'event=persistence.db.unavailable',
      'operation=open',
    );
    dbPromise = Promise.resolve(null);
    return dbPromise;
  }
  dbPromise = connect().then((db) => {
    lastOpenFailure = null;
    db.onversionchange = () => {
      db.close();
      dbPromise = null;
    };
    // The browser can close a connection on its own — e.g. suspending an
    // open connection when webOS backgrounds the app. Without this, every
    // read/write after that keeps reusing the dead connection and fails
    // with "The database connection is closing" until the app relaunches.
    // Clearing the cache here lets the next call reconnect instead.
    db.onclose = () => {
      log.warn(
        'Connection closed unexpectedly',
        'event=persistence.db.closed.unexpected',
        'operation=open',
      );
      dbPromise = null;
    };
    return db;
  }, (err: unknown) => {
    lastOpenFailure = describeIdbError(err);
    const blocked = (err as { name?: unknown } | null)?.name === 'BlockedError';
    log.warn(
      blocked ? 'Open blocked' : 'Open failed',
      blocked ? 'event=persistence.db.open.blocked' : 'event=persistence.db.open.failed',
      'operation=open',
      `reason=${lastOpenFailure}`,
    );
    dbPromise = null;
    return null;
  });
  return dbPromise;
}

export function transactionDone(
  tx: IDBTransaction,
  onAbort?: (error: DOMException | null) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => {
      onAbort?.(tx.error);
      reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    };
  });
}

export function requestResult<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}
