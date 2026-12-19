import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

function createStoredDb(version: number, stores: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('iptv', version);
    req.onupgradeneeded = () => {
      for (const name of stores) req.result.createObjectStore(name, { keyPath: 'key' });
    };
    req.onsuccess = () => { req.result.close(); resolve(); };
    req.onerror = () => reject(req.error);
  });
}

function deleteDb(): Promise<void> {
  return new Promise((resolve) => {
    const req = indexedDB.deleteDatabase('iptv');
    req.onsuccess = () => resolve();
    req.onerror = () => resolve();
  });
}

// A different build of the same app id (e.g. upstream) can leave the shared
// database at a higher version than this build's DB_VERSION.
describe('openPersistenceDb with a newer stored database', () => {
  beforeEach(async () => {
    vi.resetModules();
    await deleteDb();
  });

  it('adopts the newer version and adds the stores this build needs', async () => {
    await createStoredDb(50, ['favorites', 'unrelated-store']);
    const mod = await import('./idb-database');
    const db = await mod.openPersistenceDb();
    expect(db).not.toBeNull();
    expect(db!.version).toBe(51);
    for (const name of [...mod.USER_DATA_STORES, ...mod.CACHE_STORES, mod.USER_META_STORE]) {
      expect(db!.objectStoreNames.contains(name)).toBe(true);
    }
    expect(db!.objectStoreNames.contains('unrelated-store')).toBe(true);
    expect(mod.getPersistenceOpenFailure()).toBeNull();
    db!.close();
  });

  it('reuses the newer version as-is when every store already exists', async () => {
    const schema = await import('./idb-database');
    await createStoredDb(50, []);
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open('iptv', 51);
      req.onupgradeneeded = () => {
        for (const name of schema.CACHE_STORES) {
          req.result.createObjectStore(name, { keyPath: schema.cacheKeyPath(name) });
        }
        req.result.createObjectStore(schema.CACHE_META_STORE, { keyPath: 'category' });
        for (const name of [...schema.USER_DATA_STORES, schema.USER_META_STORE]) {
          req.result.createObjectStore(name, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => { req.result.close(); resolve(); };
      req.onerror = () => reject(req.error);
    });
    vi.resetModules();
    const mod = await import('./idb-database');
    const db = await mod.openPersistenceDb();
    expect(db?.version).toBe(51);
    db!.close();
  });
});
