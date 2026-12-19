import { describe, expect, it } from 'vitest';
import { clearAllCachedData, clearCachedEpg } from './idb-cache';
import { clearAllUserData } from './idb-user-data';
import { applyImportPayload, type SettingsBackupPayload } from './settings-backup';

describe('IndexedDB unavailable clearing', () => {
  it('rejects user-data clearing instead of reporting false success', async () => {
    await expect(clearAllUserData()).rejects.toThrow('IndexedDB unavailable');
  });

  it('rejects cache clearing instead of reporting false success', async () => {
    await expect(clearCachedEpg()).rejects.toThrow('IndexedDB unavailable');
    await expect(clearAllCachedData()).rejects.toThrow('IndexedDB unavailable');
  });

  it('reports the database-open step when a restore cannot reach IndexedDB', async () => {
    const payload = {
      schemaVersion: 1,
      exportedAt: '2026-01-01T00:00:00.000Z',
      appVersion: '1.0.0',
      includesPasswords: true,
      localStorage: {},
      userData: { favorites: [] },
    } as unknown as SettingsBackupPayload;
    await expect(applyImportPayload(payload)).rejects.toMatchObject({
      step: 'open_database',
      detail: 'IndexedDB is not supported',
    });
  });
});
