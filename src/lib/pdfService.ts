import './polyfills';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import pdfWorkerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import type {PDFDocumentLoadingTask, PDFDocumentProxy} from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  readCachedCatalogSnapshot,
  writeCachedCatalogPagesMeta,
  writeCachedRenderedPage,
} from './catalogCache';
import type {PdfPageInfo} from '../types';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

let cachedSupportsWebp: boolean | null = null;
function supportsCanvasWebp(): boolean {
  if (cachedSupportsWebp !== null) return cachedSupportsWebp;
  try {
    const testCanvas = document.createElement('canvas');
    testCanvas.width = 1;
    testCanvas.height = 1;
    cachedSupportsWebp = testCanvas
      .toDataURL('image/webp')
      .startsWith('data:image/webp');
  } catch {
    cachedSupportsWebp = false;
  }
  return cachedSupportsWebp;
}

function canvasToBlobWithFallback(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality: number,
): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (result) => {
        if (result) {
          resolve(result);
          return;
        }
        if (mimeType !== 'image/jpeg') {
          canvas.toBlob(
            (jpegResult) => {
              if (jpegResult) resolve(jpegResult);
              else reject(new Error('Không thể tạo ảnh trang PDF'));
            },
            'image/jpeg',
            0.86,
          );
          return;
        }
        reject(new Error('Không thể tạo ảnh trang PDF'));
      },
      mimeType,
      quality,
    );
  });
}

export type RenderTier = 'thumb' | 'standard' | 'hiRes';

const TIER_WIDTH: Record<RenderTier, number> = {
  thumb: 260,
  standard: 1400,
  hiRes: 2880,
};

// Above 8 MB, stream only the exact byte ranges needed for Page 1 first (huge speedup on 28MB+ Google Slides)
const DIRECT_PDF_LIMIT_BYTES = 8 * 1024 * 1024;
const MAX_RANGE_FETCH_BYTES = 4 * 1024 * 1024;

class ChunkedPdfRangeTransport extends pdfjsLib.PDFDataRangeTransport {
  private basePrefix: string;
  private version: string;
  private aborted = false;

  constructor(length: number, basePrefix: string, version: string) {
    super(length, null, false);
    this.basePrefix = basePrefix;
    this.version = version;
  }

  override requestDataRange(begin: number, end: number): void {
    void this.fetchAndDeliver(begin, end);
  }

  private async fetchAndDeliver(begin: number, end: number): Promise<void> {
    if (this.aborted) return;
    const totalLen = end - begin;
    if (totalLen <= 0) {
      this.onDataRange(begin, new Uint8Array(0));
      return;
    }

    try {
      const combined = new Uint8Array(totalLen);
      let offset = 0;

      while (offset < totalLen) {
        if (this.aborted) return;
        const sliceStart = begin + offset;
        const sliceLen = Math.min(MAX_RANGE_FETCH_BYTES, totalLen - offset);
        const sliceEndInclusive = sliceStart + sliceLen - 1;

        const url = `${this.basePrefix}/pdf-chunk?start=${sliceStart}&end=${sliceEndInclusive}&v=${encodeURIComponent(this.version)}`;
        const res = await fetch(url, {cache: 'force-cache'});
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const buf = await res.arrayBuffer();
        combined.set(new Uint8Array(buf), offset);
        offset += buf.byteLength;
        if (buf.byteLength === 0) break;
      }

      if (!this.aborted) {
        this.onDataRange(begin, combined);
      }
    } catch (err) {
      console.error('Failed to fetch PDF chunk:', err);
      if (!this.aborted) {
        this.onDataRange(begin, null);
      }
    }
  }

  override abort(): void {
    this.aborted = true;
  }
}

interface QueuedRenderTask {
  priority: number;
  run: () => Promise<void>;
}

export class PdfCatalogRenderer {
  private loadingTask: PDFDocumentLoadingTask | null = null;
  private doc: PDFDocumentProxy | null = null;
  private loadPromise: Promise<{numPages: number; pages: PdfPageInfo[]}> | null = null;
  private cache = new Map<string, string>();
  private inFlight = new Map<string, Promise<string>>();
  private pageInfos: PdfPageInfo[] = [];
  private activeCacheKey: string | null = null;
  private destroyed = false;

  // Priority concurrency queue so active page renders immediately before background thumbnails
  private activeRenderCount = 0;
  private readonly maxConcurrentRenders = 2;
  private renderQueue: QueuedRenderTask[] = [];

  private enqueueRender<T>(priority: number, taskFn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const run = async () => {
        try {
          resolve(await taskFn());
        } catch (err) {
          reject(err);
        } finally {
          this.activeRenderCount = Math.max(0, this.activeRenderCount - 1);
          this.pumpRenderQueue();
        }
      };

      this.renderQueue.push({priority, run});
      this.renderQueue.sort((a, b) => a.priority - b.priority);
      this.pumpRenderQueue();
    });
  }

  private pumpRenderQueue(): void {
    while (
      !this.destroyed &&
      this.activeRenderCount < this.maxConcurrentRenders &&
      this.renderQueue.length > 0
    ) {
      const next = this.renderQueue.shift();
      if (!next) break;
      this.activeRenderCount++;
      void next.run();
    }
  }

  async hydrateFromCache(cacheKey: string): Promise<PdfPageInfo[] | null> {
    this.destroy();
    this.destroyed = false;
    this.activeCacheKey = cacheKey;

    const snapshot = await readCachedCatalogSnapshot(cacheKey);
    if (this.destroyed || !snapshot) return null;

    let hasStandardPageOne = false;
    for (const item of snapshot.pageBlobs) {
      const key = `${item.pageNumber}:${item.tier}`;
      if (!this.cache.has(key)) {
        this.cache.set(key, URL.createObjectURL(item.blob));
      }
      if (item.pageNumber === 1 && item.tier === 'standard') {
        hasStandardPageOne = true;
      }
    }

    if (!hasStandardPageOne) {
      return null;
    }

    this.pageInfos = snapshot.pages;
    return snapshot.pages;
  }

  async load(
    sourceId: string,
    updatedAt: string,
    sourceKind: 'catalog' | 'slides' = 'catalog',
    cacheKey?: string,
    preserveHydratedCache = false,
  ): Promise<{numPages: number; pages: PdfPageInfo[]}> {
    if (!preserveHydratedCache) {
      this.destroy();
    } else {
      // Tear down any previous PDF loading task without revoking hydrated page Blob URLs
      this.destroyed = true;
      this.renderQueue = [];
      this.activeRenderCount = 0;
      this.inFlight.clear();
      if (this.doc) {
        void this.doc.cleanup().catch(() => {});
        this.doc = null;
      }
      if (this.loadingTask) {
        void this.loadingTask.destroy().catch(() => {});
        this.loadingTask = null;
      }
    }
    this.destroyed = false;
    const resolvedCacheKey = cacheKey || `${sourceKind}:${sourceId}:${updatedAt}`;
    this.activeCacheKey = resolvedCacheKey;

    const job = (async () => {
      const basePrefix =
        sourceKind === 'slides'
          ? `/api/slides/${encodeURIComponent(sourceId)}`
          : `/api/catalogs/${encodeURIComponent(sourceId)}`;

      const metaRes = await fetch(
        `${basePrefix}/pdf-meta?v=${encodeURIComponent(updatedAt)}`,
        {cache: 'no-store'},
      );
      if (!metaRes.ok) {
        const errJson = (await metaRes.json().catch(() => ({}))) as {error?: string};
        throw new Error(errJson.error || `Máy chủ phản hồi lỗi (${metaRes.status})`);
      }
      const meta = (await metaRes.json()) as {size: number};
      if (this.destroyed) {
        throw new Error('Renderer destroyed');
      }

      let loadingTask: PDFDocumentLoadingTask;
      if (meta.size > DIRECT_PDF_LIMIT_BYTES) {
        const transport = new ChunkedPdfRangeTransport(meta.size, basePrefix, updatedAt);
        loadingTask = pdfjsLib.getDocument({
          range: transport,
          rangeChunkSize: 512 * 1024,
          disableStream: true,
          disableAutoFetch: true,
        });
      } else {
        const url = `${basePrefix}/pdf?v=${encodeURIComponent(updatedAt)}`;
        loadingTask = pdfjsLib.getDocument({
          url,
          withCredentials: false,
        });
      }

      this.loadingTask = loadingTask;
      const doc = await loadingTask.promise;
      if (this.destroyed) {
        await loadingTask.destroy();
        throw new Error('Renderer destroyed');
      }

      this.doc = doc;

      // Fast-path: Inspect ONLY page 1 immediately instead of sequentially blocking across all N pages
      const firstPage = await doc.getPage(1);
      const firstViewport = firstPage.getViewport({scale: 1});
      const firstAspect = firstViewport.width / Math.max(1, firstViewport.height);

      const infos: PdfPageInfo[] = [];
      for (let i = 1; i <= doc.numPages; i++) {
        infos.push({
          pageNumber: i,
          width: firstViewport.width,
          height: firstViewport.height,
          aspectRatio: firstAspect,
        });
      }
      this.pageInfos = infos;
      void writeCachedCatalogPagesMeta(resolvedCacheKey, infos);
      return {numPages: doc.numPages, pages: infos};
    })();

    this.loadPromise = job;
    try {
      return await job;
    } finally {
      if (this.loadPromise === job) {
        this.loadPromise = null;
      }
    }
  }

  getPageInfo(pageNumber: number): PdfPageInfo | undefined {
    return this.pageInfos[pageNumber - 1];
  }

  getCachedUrl(pageNumber: number, tier: RenderTier): string | undefined {
    return this.cache.get(`${pageNumber}:${tier}`);
  }

  async renderPage(
    pageNumber: number,
    tier: RenderTier,
    priorityOverride?: number,
  ): Promise<string> {
    if (this.destroyed) {
      throw new Error('PDF renderer destroyed');
    }

    const key = `${pageNumber}:${tier}`;
    const existing = this.cache.get(key);
    if (existing) return existing;

    if (!this.doc && this.loadPromise) {
      try {
        await this.loadPromise;
      } catch {
        throw new Error('PDF document not loaded');
      }
    }

    if (this.destroyed || !this.doc) {
      throw new Error('PDF document not loaded');
    }
    if (pageNumber < 1 || pageNumber > this.doc.numPages) {
      throw new Error(`Invalid page number: ${pageNumber}`);
    }

    const pending = this.inFlight.get(key);
    if (pending) return pending;

    const defaultPriority = tier === 'standard' ? 10 : tier === 'hiRes' ? 5 : 40;
    const priority = priorityOverride ?? defaultPriority;

    const promise = this.enqueueRender(priority, async () => {
      if (!this.doc || this.destroyed) {
        throw new Error('PDF document destroyed');
      }
      const page = await this.doc.getPage(pageNumber);
      const baseViewport = page.getViewport({scale: 1});

      // Lazily refine page dimensions if a specific slide/page differs from page 1
      const info = this.pageInfos[pageNumber - 1];
      if (info) {
        info.width = baseViewport.width;
        info.height = baseViewport.height;
        info.aspectRatio = baseViewport.width / Math.max(1, baseViewport.height);
      }

      const targetWidth = TIER_WIDTH[tier];
      const maxScale = tier === 'hiRes' ? 3.8 : tier === 'standard' ? 2.4 : 0.9;
      const scale = Math.min(
        maxScale,
        Math.max(0.32, targetWidth / Math.max(1, baseViewport.width)),
      );
      const viewport = page.getViewport({scale});

      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));

      const renderTask = page.render({
        canvas,
        viewport,
      });
      await renderTask.promise;

      if (this.destroyed) {
        canvas.width = 0;
        canvas.height = 0;
        throw new Error('Renderer destroyed');
      }

      const useWebp = tier !== 'thumb' && supportsCanvasWebp();
      const blob = await canvasToBlobWithFallback(
        canvas,
        useWebp ? 'image/webp' : 'image/jpeg',
        tier === 'thumb' ? 0.78 : useWebp ? 0.88 : 0.86,
      );

      canvas.width = 0;
      canvas.height = 0;

      if (this.destroyed) {
        throw new Error('Renderer destroyed');
      }

      const objectUrl = URL.createObjectURL(blob);
      this.cache.set(key, objectUrl);
      if (this.activeCacheKey && (tier === 'standard' || tier === 'thumb')) {
        void writeCachedRenderedPage(this.activeCacheKey, pageNumber, tier, blob);
      }
      return objectUrl;
    });

    this.inFlight.set(key, promise);
    try {
      return await promise;
    } finally {
      this.inFlight.delete(key);
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.loadPromise = null;
    this.renderQueue = [];
    this.activeRenderCount = 0;
    for (const url of this.cache.values()) {
      URL.revokeObjectURL(url);
    }
    this.cache.clear();
    this.inFlight.clear();
    this.pageInfos = [];
    if (this.doc) {
      void this.doc.cleanup().catch(() => {});
      this.doc = null;
    }
    if (this.loadingTask) {
      void this.loadingTask.destroy().catch(() => {});
      this.loadingTask = null;
    }
  }
}
