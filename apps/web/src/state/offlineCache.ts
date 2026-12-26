import type { MatchSnapshotResponse } from '../transport/client.js';

export interface CachedPublicScorecard extends MatchSnapshotResponse {
  savedAt: string;
}

const DB_NAME = 'krikbuzz_offline_db';
const STORE_NAME = 'scorecards';
const DB_VERSION = 1;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB'));
  });
}

export async function savePublicScorecardCache(
  matchId: string,
  snapshot: MatchSnapshotResponse,
): Promise<void> {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const payload: CachedPublicScorecard & { key: string } = {
      key: matchId,
      match: snapshot.match,
      scoreboard: snapshot.scoreboard,
      recentBalls: snapshot.recentBalls.slice(-60),
      leaderboardVersion: snapshot.leaderboardVersion,
      asOfSeq: snapshot.asOfSeq,
      savedAt: new Date().toISOString(),
    };
    store.put(payload);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Non-fatal in private windows without IndexedDB
  }
}

export async function loadPublicScorecardCache(
  matchId: string,
): Promise<CachedPublicScorecard | null> {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = store.get(matchId);
    const result = await new Promise<(CachedPublicScorecard & { key: string }) | undefined>(
      (resolve, reject) => {
        req.onsuccess = () => resolve(req.result as (CachedPublicScorecard & { key: string }) | undefined);
        req.onerror = () => reject(req.error);
      },
    );
    db.close();
    return result ?? null;
  } catch {
    return null;
  }
}
