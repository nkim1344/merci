import type {CatalogListResponse, PdfPageInfo} from '../types';

const CATALOG_LIST_KEY = 'merci_catalog_list_v1';
const DB_NAME = 'merci_catalog_cache_v1';
const DB_VERSION = 1;
const STORE_META = 'catalogMeta';
const STORE_PAGES = 'renderedPages';
const MAX_CACHED_BLOBS = 45;

export function readCachedCatalogList(): CatalogListResponse | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(CATALOG_LIST_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CatalogListResponse>;
    if (!Array.isArray(parsed.catalogs) || parsed.catalogs.length === 0) {
      return null;
    }
    return {
      activeCatalogId:
        typeof parsed.activeCatalogId === 'string'
          ? parsed.activeCatalogId
          : parsed.catalogs[0].id,
      persistenceMode: parsed.persistenceMode,
      catalogs: parsed.catalogs,
    };
  } catch {
    return null;
  }
}

export function writeCachedCatalogList(data: CatalogListResponse): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(CATALOG_LIST_KEY, JSON.stringify(data));
  } catch {
    // Ignore quota / private browsing errors
  }
}

interface StoredCatalogPagesRecord {
  cacheKey: string;
  pages: PdfPageInfo[];
  updatedAt: number;
}

interface StoredRenderedPageRecord {
  id: string;
  cacheKey: string;
  pageNumber: number;
  tier: string;
  blob: Blob;
  savedAt: number;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || !('indexedDB' in window)) {
    return Promise.resolve(null);
  }
  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = window.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META, {keyPath: 'cacheKey'});
        }
        if (!db.objectStoreNames.contains(STORE_PAGES)) {
          const store = db.createObjectStore(STORE_PAGES, {keyPath: 'id'});
          store.createIndex('cacheKey', 'cacheKey', {unique: false});
          store.createIndex('savedAt', 'savedAt', {unique: false});
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

export async function readCachedCatalogSnapshot(cacheKey: string): Promise<{
  pages: PdfPageInfo[];
  pageBlobs: Array<{pageNumber: number; tier: 'thumb' | 'standard'; blob: Blob}>;
} | null> {
  const db = await openCacheDb();
  if (!db) return null;

  try {
    const pages = await new Promise<PdfPageInfo[] | null>((resolve) => {
      const tx = db.transaction(STORE_META, 'readonly');
      const req = tx.objectStore(STORE_META).get(cacheKey);
      req.onsuccess = () => {
        const rec = req.result as StoredCatalogPagesRecord | undefined;
        resolve(rec && Array.isArray(rec.pages) && rec.pages.length > 0 ? rec.pages : null);
      };
      req.onerror = () => resolve(null);
    });

    if (!pages) return null;

    const pageBlobs = await new Promise<
      Array<{pageNumber: number; tier: 'thumb' | 'standard'; blob: Blob}>
    >((resolve) => {
      const tx = db.transaction(STORE_PAGES, 'readonly');
      const idx = tx.objectStore(STORE_PAGES).index('cacheKey');
      const req = idx.getAll(cacheKey);
      req.onsuccess = () => {
        const rows = (req.result as StoredRenderedPageRecord[] | undefined) ?? [];
        const items: Array<{pageNumber: number; tier: 'thumb' | 'standard'; blob: Blob}> = [];
        for (const row of rows) {
          if (
            row &&
            row.blob instanceof Blob &&
            (row.tier === 'standard' || row.tier === 'thumb')
          ) {
            items.push({
              pageNumber: row.pageNumber,
              tier: row.tier,
              blob: row.blob,
            });
          }
        }
        resolve(items);
      };
      req.onerror = () => resolve([]);
    });

    if (pageBlobs.length === 0) return null;
    return {pages, pageBlobs};
  } catch {
    return null;
  }
}

export async function writeCachedCatalogPagesMeta(
  cacheKey: string,
  pages: PdfPageInfo[],
): Promise<void> {
  const db = await openCacheDb();
  if (!db || pages.length === 0) return;

  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_META, 'readwrite');
      tx.objectStore(STORE_META).put({
        cacheKey,
        pages,
        updatedAt: Date.now(),
      } satisfies StoredCatalogPagesRecord);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // Ignore storage errors
  }
}

export async function writeCachedRenderedPage(
  cacheKey: string,
  pageNumber: number,
  tier: 'thumb' | 'standard',
  blob: Blob,
): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;

  // Keep storage bounded: persist first 16 standard pages + first 20 thumbs cleanly
  if (tier === 'standard' && pageNumber > 16) return;
  if (tier === 'thumb' && pageNumber > 20) return;

  const id = `${cacheKey}::${pageNumber}::${tier}`;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_PAGES, 'readwrite');
      const store = tx.objectStore(STORE_PAGES);
      store.put({
        id,
        cacheKey,
        pageNumber,
        tier,
        blob,
        savedAt: Date.now(),
      } satisfies StoredRenderedPageRecord);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });

    // Periodically trim very old cached blobs if exceeding cap
    void pruneOldCachedPages(db);
  } catch {
    // Ignore storage errors
  }
}

let lastPruneTime = 0;
async function pruneOldCachedPages(db: IDBDatabase): Promise<void> {
  const now = Date.now();
  if (now - lastPruneTime < 30_000) return;
  lastPruneTime = now;

  try {
    const tx = db.transaction(STORE_PAGES, 'readwrite');
    const store = tx.objectStore(STORE_PAGES);
    const countReq = store.count();
    countReq.onsuccess = () => {
      const excess = countReq.result - MAX_CACHED_BLOBS;
      if (excess <= 0) return;
      const index = store.index('savedAt');
      let deleted = 0;
      const cursorReq = index.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (cursor && deleted < excess) {
          cursor.delete();
          deleted++;
          cursor.continue();
        }
      };
    };
  } catch {
    // Ignore pruning errors
  }
}
