import './polyfills';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import pdfWorkerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import type {PDFDocumentLoadingTask, PDFDocumentProxy} from 'pdfjs-dist/legacy/build/pdf.mjs';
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
            0.9,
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
  thumb: 320,
  standard: 1600,
  hiRes: 3200,
};

const DIRECT_PDF_LIMIT_BYTES = 12 * 1024 * 1024;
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
        const res = await fetch(url, {cache: 'no-cache'});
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

export class PdfCatalogRenderer {
  private loadingTask: PDFDocumentLoadingTask | null = null;
  private doc: PDFDocumentProxy | null = null;
  private cache = new Map<string, string>();
  private inFlight = new Map<string, Promise<string>>();
  private pageInfos: PdfPageInfo[] = [];
  private destroyed = false;

  async load(
    sourceId: string,
    updatedAt: string,
    sourceKind: 'catalog' | 'slides' = 'catalog',
  ): Promise<{numPages: number; pages: PdfPageInfo[]}> {
    this.destroy();
    this.destroyed = false;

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
        rangeChunkSize: 2 * 1024 * 1024,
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
    const infos: PdfPageInfo[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const viewport = page.getViewport({scale: 1});
      infos.push({
        pageNumber: i,
        width: viewport.width,
        height: viewport.height,
        aspectRatio: viewport.width / Math.max(1, viewport.height),
      });
    }
    this.pageInfos = infos;
    return {numPages: doc.numPages, pages: infos};
  }

  getPageInfo(pageNumber: number): PdfPageInfo | undefined {
    return this.pageInfos[pageNumber - 1];
  }

  getCachedUrl(pageNumber: number, tier: RenderTier): string | undefined {
    return this.cache.get(`${pageNumber}:${tier}`);
  }

  async renderPage(pageNumber: number, tier: RenderTier): Promise<string> {
    if (this.destroyed || !this.doc) {
      throw new Error('PDF document not loaded');
    }
    if (pageNumber < 1 || pageNumber > this.doc.numPages) {
      throw new Error(`Invalid page number: ${pageNumber}`);
    }

    const key = `${pageNumber}:${tier}`;
    const existing = this.cache.get(key);
    if (existing) return existing;

    const pending = this.inFlight.get(key);
    if (pending) return pending;

    const promise = (async () => {
      if (!this.doc || this.destroyed) {
        throw new Error('PDF document destroyed');
      }
      const page = await this.doc.getPage(pageNumber);
      const baseViewport = page.getViewport({scale: 1});
      const targetWidth = TIER_WIDTH[tier];
      const maxScale = tier === 'hiRes' ? 4.2 : tier === 'standard' ? 2.6 : 1.0;
      const scale = Math.min(maxScale, Math.max(0.35, targetWidth / Math.max(1, baseViewport.width)));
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
        tier === 'thumb' ? 0.82 : useWebp ? 0.94 : 0.9,
      );

      canvas.width = 0;
      canvas.height = 0;

      if (this.destroyed) {
        throw new Error('Renderer destroyed');
      }

      const objectUrl = URL.createObjectURL(blob);
      this.cache.set(key, objectUrl);
      return objectUrl;
    })();

    this.inFlight.set(key, promise);
    try {
      return await promise;
    } finally {
      this.inFlight.delete(key);
    }
  }

  destroy(): void {
    this.destroyed = true;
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
