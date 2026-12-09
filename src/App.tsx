import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  BookOpen,
  LayoutGrid,
  Maximize2,
  Minimize2,
  Moon,
  Share2,
  ShieldCheck,
  Sun,
} from 'lucide-react';
import {AdminDrawer} from './components/AdminDrawer';
import {BookFlipViewer} from './components/BookFlipViewer';
import {ShareModal} from './components/ShareModal';
import {TableOfContentsDrawer} from './components/TableOfContentsDrawer';
import {PdfCatalogRenderer} from './lib/pdfService';
import type {
  CatalogListResponse,
  CatalogMeta,
  PdfPageInfo,
  StageBackdrop,
} from './types';

function readUrlParams(): {catalogParam: string | null; isGuestMode: boolean} {
  const pathname = window.location.pathname;
  const viewMatch = pathname.match(/^\/view\/([a-z0-9-]+)\/?$/i);
  const params = new URLSearchParams(window.location.search);
  const mode = params.get('mode');
  const view = params.get('view');
  if (viewMatch) {
    return {
      catalogParam: viewMatch[1],
      isGuestMode: true,
    };
  }
  return {
    catalogParam: params.get('catalog'),
    isGuestMode: mode === 'guest' || view === 'readonly',
  };
}

export default function App() {
  const initialParams = useMemo(() => readUrlParams(), []);
  const isGuestMode = initialParams.isGuestMode;

  const [catalogs, setCatalogs] = useState<CatalogMeta[]>([]);
  const [activeCatalogId, setActiveCatalogId] = useState<string>('');
  const [publicBaseUrl, setPublicBaseUrl] = useState<string>('');
  const [selectedCatalogId, setSelectedCatalogId] = useState<string>(
    initialParams.catalogParam || '',
  );
  const [loadingCatalogs, setLoadingCatalogs] = useState(true);
  const [catalogError, setCatalogError] = useState<string | null>(null);

  // PDF rendering state
  const rendererRef = useRef<PdfCatalogRenderer | null>(null);
  const [pages, setPages] = useState<PdfPageInfo[]>([]);
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [loadingPdf, setLoadingPdf] = useState<boolean>(true);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [, setRenderTick] = useState<number>(0);

  // Viewport & reading preferences
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false,
  );
  const [manualLayout, setManualLayout] = useState<'single' | 'spread' | null>(null);
  const [backdrop, setBackdrop] = useState<StageBackdrop>('warm');
  const [isFullview, setIsFullview] = useState<boolean>(false);
  const [fullviewChromeVisible, setFullviewChromeVisible] = useState<boolean>(true);

  // Modals & Drawers
  const [tocOpen, setTocOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [adminOpen, setAdminOpen] = useState(false);
  const [adminToken, setAdminToken] = useState<string | null>(null);

  const appShellRef = useRef<HTMLDivElement | null>(null);

  // Track responsive mobile vs desktop breakpoint
  useEffect(() => {
    const onResize = () => {
      setIsMobileViewport(window.innerWidth < 768);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Sync browser fullscreen exits (Esc key)
  useEffect(() => {
    const onFullscreenChange = () => {
      if (!document.fullscreenElement && isFullview) {
        // Allow CSS fullview to stay or exit cleanly if browser triggered exit
      }
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, [isFullview]);

  const fetchCatalogs = useCallback(async (preferredId?: string) => {
    setLoadingCatalogs(true);
    setCatalogError(null);
    try {
      const res = await fetch('/api/catalogs', {cache: 'no-store'});
      if (!res.ok) throw new Error('Không thể tải danh sách catalog.');
      const data = (await res.json()) as CatalogListResponse;
      setCatalogs(data.catalogs);
      setActiveCatalogId(data.activeCatalogId);
      setPublicBaseUrl(data.publicBaseUrl || '');

      setSelectedCatalogId((prev) => {
        const candidate = preferredId || prev || initialParams.catalogParam || data.activeCatalogId;
        const exists = data.catalogs.some((c) => c.id === candidate);
        return exists ? candidate : data.activeCatalogId;
      });
    } catch (err) {
      setCatalogError(
        err instanceof Error ? err.message : 'Lỗi kết nối khi tải catalog.',
      );
    } finally {
      setLoadingCatalogs(false);
    }
  }, [initialParams.catalogParam]);

  useEffect(() => {
    void fetchCatalogs();
  }, [fetchCatalogs]);

  const currentCatalog = useMemo(
    () => catalogs.find((c) => c.id === selectedCatalogId) ?? catalogs[0] ?? null,
    [catalogs, selectedCatalogId],
  );

  // Load PDF whenever active catalog or its updatedAt timestamp changes
  useEffect(() => {
    if (!currentCatalog) return;
    let cancelled = false;

    if (!rendererRef.current) {
      rendererRef.current = new PdfCatalogRenderer();
    } else {
      rendererRef.current.destroy();
    }

    setLoadingPdf(true);
    setPdfError(null);
    setPages([]);
    setCurrentPage(1);
    setManualLayout(null);

    rendererRef.current
      .load(currentCatalog.id, currentCatalog.updatedAt)
      .then(async ({pages: loadedPages}) => {
        if (cancelled) return;
        setPages(loadedPages);
        setLoadingPdf(false);

        // Immediately render first two pages for zero-wait cover view
        const firstBatch = loadedPages.slice(0, 3).map((p) => p.pageNumber);
        await Promise.allSettled(
          firstBatch.map((num) => rendererRef.current?.renderPage(num, 'standard')),
        );
        if (!cancelled) {
          setRenderTick((t) => t + 1);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadingPdf(false);
        setPdfError(
          err instanceof Error
            ? `Không thể đọc tệp PDF: ${err.message}`
            : 'Không thể đọc tệp PDF.',
        );
      });

    return () => {
      cancelled = true;
    };
  }, [currentCatalog?.id, currentCatalog?.updatedAt]);

  useEffect(() => {
    return () => {
      rendererRef.current?.destroy();
    };
  }, []);

  const getPageUrl = useCallback(
    (pageNumber: number, wantHiRes: boolean): string | undefined => {
      const renderer = rendererRef.current;
      if (!renderer) return undefined;
      if (wantHiRes) {
        return (
          renderer.getCachedUrl(pageNumber, 'hiRes') ??
          renderer.getCachedUrl(pageNumber, 'standard')
        );
      }
      return renderer.getCachedUrl(pageNumber, 'standard');
    },
    [],
  );

  const requestPages = useCallback((pageNumbers: number[], wantHiRes: boolean) => {
    const renderer = rendererRef.current;
    if (!renderer || pageNumbers.length === 0) return;

    pageNumbers.forEach((pageNum) => {
      if (!renderer.getCachedUrl(pageNum, 'standard')) {
        void renderer.renderPage(pageNum, 'standard').then(() => {
          setRenderTick((t) => t + 1);
        });
      }
      if (wantHiRes && !renderer.getCachedUrl(pageNum, 'hiRes')) {
        void renderer.renderPage(pageNum, 'hiRes').then(() => {
          setRenderTick((t) => t + 1);
        });
      }
    });
  }, []);

  const getThumbUrl = useCallback((pageNumber: number): string | undefined => {
    return (
      rendererRef.current?.getCachedUrl(pageNumber, 'thumb') ??
      rendererRef.current?.getCachedUrl(pageNumber, 'standard')
    );
  }, []);

  const requestThumbs = useCallback((pageNumbers: number[]) => {
    const renderer = rendererRef.current;
    if (!renderer) return;
    pageNumbers.forEach((pageNum) => {
      if (!renderer.getCachedUrl(pageNum, 'thumb')) {
        void renderer.renderPage(pageNum, 'thumb').then(() => {
          setRenderTick((t) => t + 1);
        });
      }
    });
  }, []);

  // Determine effective layout (single vs 2-page spread)
  const effectiveLayout: 'single' | 'spread' = useMemo(() => {
    if (isMobileViewport) return 'single';
    if (manualLayout) return manualLayout;
    if (currentCatalog?.spreadMode === 'single') return 'single';
    if (currentCatalog?.spreadMode === 'spread') return 'spread';
    // Auto: landscape PDFs look crispest as 1-page folio; portrait PDFs open as 2-page book
    const firstRatio = pages[0]?.aspectRatio ?? 0.75;
    return firstRatio > 1.05 ? 'single' : 'spread';
  }, [currentCatalog?.spreadMode, isMobileViewport, manualLayout, pages]);

  const toggleFullview = useCallback(() => {
    setIsFullview((prev) => {
      const next = !prev;
      setFullviewChromeVisible(true);
      if (next) {
        void appShellRef.current?.requestFullscreen?.().catch(() => {
          // Iframe/Safari may block native Fullscreen API; CSS fullview still activates cleanly
        });
      } else if (document.fullscreenElement) {
        void document.exitFullscreen?.().catch(() => {});
      }
      return next;
    });
  }, []);

  // Keyboard F shortcut for Fullview
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      ) {
        return;
      }
      if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        toggleFullview();
      } else if (e.key === 'Escape' && isFullview) {
        setIsFullview(false);
        setFullviewChromeVisible(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isFullview, toggleFullview]);

  const headerThemeClass =
    backdrop === 'dark'
      ? 'bg-[#1D1917] text-[#F5EFE6] border-white/10'
      : 'bg-[#FAF7F2] text-[#1C1817] border-stone-200/90';

  return (
    <div
      ref={appShellRef}
      className="h-[100dvh] w-full flex flex-col overflow-hidden bg-[#F6F2EB] text-[#1C1817]"
    >
      {/* Top Bar (3-zone editorial contract; hidden when in Fullview mode) */}
      {!isFullview && (
        <header
          className={`h-12 md:h-16 px-3 sm:px-6 border-b flex items-center justify-between gap-4 md:gap-8 shrink-0 z-40 transition-colors duration-300 ${headerThemeClass}`}
        >
          {/* Zone 1: Single-element Brand Wordmark */}
          <a
            href="#top"
            onClick={(e) => {
              e.preventDefault();
              setCurrentPage(1);
            }}
            className="font-editorial text-lg sm:text-2xl font-semibold tracking-tight whitespace-nowrap truncate max-w-[180px] sm:max-w-xs shrink-0"
          >
            {currentCatalog?.title || "Merci's Catalog"}
          </a>

          {/* Zone 2: Concise single-line navigation links */}
          <nav
            aria-label="Điều hướng xem catalog"
            className="hidden md:flex items-center gap-6 text-sm font-medium opacity-85"
          >
            <button
              type="button"
              onClick={() => setTocOpen(true)}
              className="hover:opacity-100 hover:underline underline-offset-4 transition-opacity whitespace-nowrap shrink-0 cursor-pointer"
            >
              Mục lục
            </button>

            <button
              type="button"
              onClick={() => setBackdrop((b) => (b === 'warm' ? 'dark' : 'warm'))}
              className="hover:opacity-100 hover:underline underline-offset-4 transition-opacity whitespace-nowrap shrink-0 cursor-pointer"
            >
              {backdrop === 'warm' ? 'Nền tối' : 'Nền sáng'}
            </button>

            <button
              type="button"
              onClick={toggleFullview}
              className="hover:opacity-100 hover:underline underline-offset-4 transition-opacity whitespace-nowrap shrink-0 cursor-pointer"
            >
              Toàn màn hình
            </button>

            {!isGuestMode && (
              <button
                type="button"
                onClick={() => setAdminOpen(true)}
                className="hover:opacity-100 hover:underline underline-offset-4 transition-opacity whitespace-nowrap shrink-0 cursor-pointer"
              >
                Quản trị
              </button>
            )}
          </nav>

          {/* Zone 3: Primary CTA (Desktop) + Compact Icon Triggers (Mobile <= 48px bar) */}
          <div className="flex items-center gap-1 sm:gap-2 shrink-0">
            {/* Mobile compact buttons */}
            <button
              type="button"
              onClick={() => setTocOpen(true)}
              aria-label="Mục lục trang"
              className="md:hidden min-h-[44px] min-w-[44px] flex items-center justify-center rounded-lg hover:bg-black/5 cursor-pointer"
            >
              <LayoutGrid className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={() => setBackdrop((b) => (b === 'warm' ? 'dark' : 'warm'))}
              aria-label="Đổi ánh sáng nền"
              className="md:hidden min-h-[44px] min-w-[44px] flex items-center justify-center rounded-lg hover:bg-black/5 cursor-pointer"
            >
              {backdrop === 'warm' ? (
                <Moon className="w-4 h-4" />
              ) : (
                <Sun className="w-4 h-4" />
              )}
            </button>

            {!isGuestMode && (
              <button
                type="button"
                onClick={() => setAdminOpen(true)}
                aria-label="Quản trị PDF"
                className="md:hidden min-h-[44px] min-w-[44px] flex items-center justify-center rounded-lg hover:bg-black/5 cursor-pointer"
              >
                <ShieldCheck className="w-4 h-4" />
              </button>
            )}

            <button
              type="button"
              onClick={() => setShareOpen(true)}
              className="min-h-[38px] md:min-h-[40px] px-3 md:px-4 py-1.5 md:py-2 rounded-lg bg-[#7B3D52] hover:bg-[#663043] text-white text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <Share2 className="w-3.5 h-3.5" />
              <span>Chia sẻ</span>
            </button>
          </div>
        </header>
      )}

      {/* Fullview Floating Exit & Quick Action Chip */}
      {isFullview && fullviewChromeVisible && (
        <div className="fixed top-3 right-3 z-40 flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setTocOpen(true)}
            aria-label="Mục lục trang"
            className={`min-h-[44px] px-3 rounded-full border backdrop-blur-md text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer shadow-md ${
              backdrop === 'dark'
                ? 'bg-[#241F1D]/85 border-white/15 text-[#F5EFE6]'
                : 'bg-[#FAF7F2]/90 border-stone-300 text-[#1C1817]'
            }`}
          >
            <BookOpen className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Mục lục</span>
          </button>
          <button
            type="button"
            onClick={toggleFullview}
            aria-label="Thoát toàn màn hình"
            className={`min-h-[44px] px-3.5 rounded-full border backdrop-blur-md text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer shadow-md ${
              backdrop === 'dark'
                ? 'bg-[#241F1D]/85 border-white/15 text-[#F5EFE6]'
                : 'bg-[#FAF7F2]/90 border-stone-300 text-[#1C1817]'
            }`}
          >
            <Minimize2 className="w-3.5 h-3.5" />
            <span>Thoát</span>
          </button>
        </div>
      )}

      {/* Mobile Fullview Hint Trigger (when chrome hidden in fullview) */}
      {isFullview && !fullviewChromeVisible && (
        <button
          type="button"
          onClick={() => setFullviewChromeVisible(true)}
          aria-label="Hiện thanh điều khiển"
          className="fixed top-3 right-3 z-40 min-h-[44px] min-w-[44px] rounded-full bg-black/35 text-white backdrop-blur-sm flex items-center justify-center cursor-pointer"
        >
          <Maximize2 className="w-4 h-4" />
        </button>
      )}

      {/* Main Catalog Book-Flip Stage */}
      <main className="flex-1 min-h-0 relative">
        {loadingCatalogs ? (
          <div className="w-full h-full flex flex-col items-center justify-center gap-3 bg-[#EDE6DA]">
            <div className="w-9 h-9 rounded-full border-2 border-stone-300 border-t-[#7B3D52] animate-spin" />
            <p className="text-sm text-stone-600">Đang tải catalog…</p>
          </div>
        ) : catalogError ? (
          <div className="w-full h-full flex items-center justify-center p-6 bg-[#EDE6DA]">
            <div className="max-w-md rounded-2xl border border-stone-300 bg-white p-6 text-center shadow-sm">
              <p className="font-editorial text-2xl font-semibold text-stone-900">
                Chưa thể tải dữ liệu
              </p>
              <p className="text-sm text-stone-600 mt-2">{catalogError}</p>
              <button
                type="button"
                onClick={() => void fetchCatalogs()}
                className="mt-4 px-4 py-2 rounded-lg bg-[#7B3D52] text-white text-xs font-medium cursor-pointer"
              >
                Thử lại
              </button>
            </div>
          </div>
        ) : (
          <BookFlipViewer
            pages={pages}
            currentPage={currentPage}
            onPageChange={setCurrentPage}
            effectiveLayout={effectiveLayout}
            canToggleLayout={!isMobileViewport && pages.length > 1}
            onToggleLayout={() =>
              setManualLayout((prev) => {
                const curr = prev ?? effectiveLayout;
                return curr === 'spread' ? 'single' : 'spread';
              })
            }
            backdrop={backdrop}
            isFullview={isFullview}
            onToggleFullview={toggleFullview}
            onToggleChromeInFullview={() => setFullviewChromeVisible((v) => !v)}
            chromeVisible={!isFullview || fullviewChromeVisible}
            getPageUrl={getPageUrl}
            requestPages={requestPages}
            loadingPdf={loadingPdf}
            pdfError={pdfError}
          />
        )}
      </main>

      {/* Subtle Footer Attribution Bar on Desktop (outside Fullview) */}
      {!isFullview && currentCatalog && (
        <footer
          className={`hidden md:flex items-center justify-between px-6 py-2 text-xs border-t transition-colors duration-300 ${headerThemeClass}`}
        >
          <div className="flex items-center gap-2 opacity-75 min-w-0">
            <span className="font-medium truncate">{currentCatalog.venue}</span>
            <span aria-hidden="true">·</span>
            <span className="truncate">{currentCatalog.category}</span>
            {currentCatalog.description && (
              <>
                <span aria-hidden="true">·</span>
                <span className="truncate max-w-md">{currentCatalog.description}</span>
              </>
            )}
          </div>
          <div className="flex items-center gap-3 opacity-70 shrink-0 tabular-nums">
            <span>Nhấn đúp hoặc cuộn để phóng to chi tiết</span>
            <span aria-hidden="true">·</span>
            <span>{pages.length} trang</span>
          </div>
        </footer>
      )}

      {/* Drawers & Modals */}
      <TableOfContentsDrawer
        open={tocOpen}
        onClose={() => setTocOpen(false)}
        pages={pages}
        currentPage={currentPage}
        onSelectPage={setCurrentPage}
        getThumbUrl={getThumbUrl}
        requestThumbs={requestThumbs}
        catalogTitle={currentCatalog?.title || 'Catalog'}
      />

      <ShareModal
        open={shareOpen}
        onClose={() => setShareOpen(false)}
        catalog={currentCatalog}
        savedPublicBaseUrl={publicBaseUrl}
        adminToken={adminToken}
        onPublicBaseUrlSaved={setPublicBaseUrl}
      />

      {!isGuestMode && (
        <AdminDrawer
          open={adminOpen}
          onClose={() => setAdminOpen(false)}
          adminToken={adminToken}
          onAuthToken={setAdminToken}
          catalogs={catalogs}
          activeCatalogId={activeCatalogId}
          selectedCatalogId={selectedCatalogId}
          onSelectCatalog={(id) => {
            setSelectedCatalogId(id);
            setCurrentPage(1);
          }}
          onRefreshCatalogs={fetchCatalogs}
        />
      )}
    </div>
  );
}
