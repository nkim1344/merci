import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  BookOpen,
  ChevronLeft,
  ChevronRight,
  FileText,
  Hand,
  Maximize2,
  Minimize2,
  RotateCcw,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {PdfPageInfo, StageBackdrop} from '../types';

export interface BookSpread {
  left: number | null;
  right: number | null;
}

interface FlipState {
  direction: 'next' | 'prev';
  mode: 'single' | 'spread';
  fromSingle: number;
  toSingle: number;
  fromSpread: BookSpread;
  toSpread: BookSpread;
  startDeg: number;
}

interface BookFlipViewerProps {
  pages: PdfPageInfo[];
  currentPage: number;
  onPageChange: (page: number) => void;
  effectiveLayout: 'single' | 'spread';
  onToggleLayout?: () => void;
  canToggleLayout?: boolean;
  backdrop: StageBackdrop;
  isFullview: boolean;
  onToggleFullview: () => void;
  onToggleChromeInFullview?: () => void;
  chromeVisible?: boolean;
  getPageUrl: (pageNumber: number, wantHiRes: boolean) => string | undefined;
  requestPages: (pageNumbers: number[], wantHiRes: boolean) => void;
  loadingPdf: boolean;
  pdfError: string | null;
}

export function buildSpreads(totalPages: number): BookSpread[] {
  if (totalPages <= 0) return [];
  const spreads: BookSpread[] = [{left: null, right: 1}];
  for (let p = 2; p <= totalPages; p += 2) {
    spreads.push({
      left: p,
      right: p + 1 <= totalPages ? p + 1 : null,
    });
  }
  return spreads;
}

export function findSpreadIndex(spreads: BookSpread[], page: number): number {
  const idx = spreads.findIndex((s) => s.left === page || s.right === page);
  return idx >= 0 ? idx : 0;
}

const MIN_ZOOM = 1;
const MAX_ZOOM = 4;

export const BookFlipViewer: React.FC<BookFlipViewerProps> = ({
  pages,
  currentPage,
  onPageChange,
  effectiveLayout,
  onToggleLayout,
  canToggleLayout = false,
  backdrop,
  isFullview,
  onToggleFullview,
  onToggleChromeInFullview,
  chromeVisible = true,
  getPageUrl,
  requestPages,
  loadingPdf,
  pdfError,
}) => {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageSize, setStageSize] = useState({width: 1100, height: 700});
  const [flipState, setFlipState] = useState<FlipState | null>(null);
  const flipFallbackTimerRef = useRef<number | null>(null);
  const decodedUrlsRef = useRef(new Set<string>());

  // Live horizontal drag-peel feedback when at 1x zoom
  const [dragPeelDeg, setDragPeelDeg] = useState<number>(0);

  // Zoom & Pan state
  const [zoom, setZoom] = useState<number>(1);
  const [pan, setPan] = useState<{x: number; y: number}>({x: 0, y: 0});
  const [isDragging, setIsDragging] = useState(false);

  // Pointer/Touch tracking refs
  const activePointers = useRef(new Map<number, {x: number; y: number}>());
  const dragOrigin = useRef<{x: number; y: number; panX: number; panY: number} | null>(null);
  const pinchOrigin = useRef<{
    dist: number;
    zoom: number;
    midX: number;
    midY: number;
    panX: number;
    panY: number;
  } | null>(null);
  const swipeStart = useRef<{x: number; y: number; time: number} | null>(null);
  const lastTapRef = useRef<{time: number; x: number; y: number} | null>(null);
  const didMoveRef = useRef(false);

  const totalPages = pages.length;
  const spreads = useMemo(() => buildSpreads(totalPages), [totalPages]);
  const currentSpreadIndex = useMemo(
    () => findSpreadIndex(spreads, currentPage),
    [spreads, currentPage],
  );
  const currentSpread = spreads[currentSpreadIndex] ?? {left: null, right: null};

  // Observe stage container size for crisp aspect-ratio fitting
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize({width: rect.width, height: rect.height});
      }
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Clamp pan cleanly inside zoomed viewport
  const clampPan = useCallback(
    (nextX: number, nextY: number, targetZoom: number) => {
      if (targetZoom <= 1.01) return {x: 0, y: 0};
      const maxX = (stageSize.width * (targetZoom - 1)) / 2 + 120;
      const maxY = (stageSize.height * (targetZoom - 1)) / 2 + 120;
      return {
        x: Math.max(-maxX, Math.min(maxX, nextX)),
        y: Math.max(-maxY, Math.min(maxY, nextY)),
      };
    },
    [stageSize.width, stageSize.height],
  );

  const resetZoom = useCallback(() => {
    setZoom(1);
    setPan({x: 0, y: 0});
  }, []);

  const applyZoom = useCallback(
    (nextZoom: number, focalClientX?: number, focalClientY?: number) => {
      const clampedZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number(nextZoom.toFixed(2))));
      if (clampedZoom <= 1.02) {
        setZoom(1);
        setPan({x: 0, y: 0});
        return;
      }

      if (focalClientX !== undefined && focalClientY !== undefined && stageRef.current) {
        const rect = stageRef.current.getBoundingClientRect();
        const cx = focalClientX - (rect.left + rect.width / 2);
        const cy = focalClientY - (rect.top + rect.height / 2);
        const ratio = clampedZoom / zoom;
        const nextX = cx - (cx - pan.x) * ratio;
        const nextY = cy - (cy - pan.y) * ratio;
        setZoom(clampedZoom);
        setPan(clampPan(nextX, nextY, clampedZoom));
      } else {
        setZoom(clampedZoom);
        setPan((prev) => clampPan(prev.x, prev.y, clampedZoom));
      }
    },
    [clampPan, pan.x, pan.y, zoom],
  );

  // Request and pre-decode adjacent pages so flip animations run at 60fps
  const wantHiRes = zoom > 1.35;
  useEffect(() => {
    if (totalPages === 0) return;
    const toLoad = new Set<number>();
    if (effectiveLayout === 'spread') {
      const s = spreads[currentSpreadIndex];
      if (s?.left) toLoad.add(s.left);
      if (s?.right) toLoad.add(s.right);
      const nextS = spreads[currentSpreadIndex + 1];
      if (nextS?.left) toLoad.add(nextS.left);
      if (nextS?.right) toLoad.add(nextS.right);
      const prevS = spreads[currentSpreadIndex - 1];
      if (prevS?.left) toLoad.add(prevS.left);
      if (prevS?.right) toLoad.add(prevS.right);
    } else {
      for (let offset = -2; offset <= 2; offset++) {
        const p = currentPage + offset;
        if (p >= 1 && p <= totalPages) toLoad.add(p);
      }
    }
    const pageList = Array.from(toLoad);
    requestPages(pageList, wantHiRes);

    // Pre-decode cached image textures off-thread for stutter-free flipping
    pageList.forEach((p) => {
      const url = getPageUrl(p, wantHiRes);
      if (url && !decodedUrlsRef.current.has(url)) {
        decodedUrlsRef.current.add(url);
        const img = new Image();
        img.src = url;
        void img.decode?.().catch(() => {});
      }
    });
  }, [
    currentPage,
    currentSpreadIndex,
    effectiveLayout,
    getPageUrl,
    requestPages,
    spreads,
    totalPages,
    wantHiRes,
  ]);

  useEffect(() => {
    return () => {
      if (flipFallbackTimerRef.current) window.clearTimeout(flipFallbackTimerRef.current);
    };
  }, []);

  const canGoPrev =
    effectiveLayout === 'spread' ? currentSpreadIndex > 0 : currentPage > 1;
  const canGoNext =
    effectiveLayout === 'spread'
      ? currentSpreadIndex < spreads.length - 1
      : currentPage < totalPages;

  const commitFlip = useCallback(
    (targetPage: number) => {
      if (flipFallbackTimerRef.current) {
        window.clearTimeout(flipFallbackTimerRef.current);
        flipFallbackTimerRef.current = null;
      }
      onPageChange(targetPage);
      setFlipState(null);
      setDragPeelDeg(0);
    },
    [onPageChange],
  );

  const triggerFlip = useCallback(
    (direction: 'next' | 'prev', initialPeelDeg = 0) => {
      if (flipState || totalPages === 0) return;
      if (direction === 'next' && !canGoNext) {
        setDragPeelDeg(0);
        return;
      }
      if (direction === 'prev' && !canGoPrev) {
        setDragPeelDeg(0);
        return;
      }

      resetZoom();

      const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      if (effectiveLayout === 'spread') {
        const nextIdx = direction === 'next' ? currentSpreadIndex + 1 : currentSpreadIndex - 1;
        const targetSpread = spreads[nextIdx];
        const targetPage = targetSpread.left ?? targetSpread.right ?? 1;

        if (reducedMotion) {
          commitFlip(targetPage);
          return;
        }

        setFlipState({
          direction,
          mode: 'spread',
          fromSingle: currentPage,
          toSingle: targetPage,
          fromSpread: currentSpread,
          toSpread: targetSpread,
          startDeg: 0,
        });
        setDragPeelDeg(0);

        flipFallbackTimerRef.current = window.setTimeout(() => {
          commitFlip(targetPage);
        }, 660);
      } else {
        const targetPage = direction === 'next' ? currentPage + 1 : currentPage - 1;
        if (reducedMotion) {
          commitFlip(targetPage);
          return;
        }

        setFlipState({
          direction,
          mode: 'single',
          fromSingle: currentPage,
          toSingle: targetPage,
          fromSpread: currentSpread,
          toSpread: currentSpread,
          startDeg: initialPeelDeg,
        });
        setDragPeelDeg(0);

        flipFallbackTimerRef.current = window.setTimeout(() => {
          commitFlip(targetPage);
        }, 580);
      }
    },
    [
      canGoNext,
      canGoPrev,
      commitFlip,
      currentPage,
      currentSpread,
      currentSpreadIndex,
      effectiveLayout,
      flipState,
      resetZoom,
      spreads,
      totalPages,
    ],
  );

  // Keyboard navigation
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      ) {
        return;
      }
      if (e.key === 'ArrowRight' || e.key === 'PageDown') {
        e.preventDefault();
        triggerFlip('next');
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault();
        triggerFlip('prev');
      } else if (e.key === '=' || e.key === '+') {
        e.preventDefault();
        applyZoom(zoom + 0.5);
      } else if (e.key === '-') {
        e.preventDefault();
        applyZoom(zoom - 0.5);
      } else if (e.key === '0') {
        e.preventDefault();
        resetZoom();
      } else if (e.key === 'Escape' && zoom > 1) {
        e.preventDefault();
        resetZoom();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [applyZoom, resetZoom, triggerFlip, zoom]);

  // Compute exact pixel size of a single book page inside stageSize
  const pageBox = useMemo(() => {
    const refPage = pages[currentPage - 1] ?? pages[0];
    const ratio = refPage?.aspectRatio ?? 0.75;
    const isMobileViewport = stageSize.width < 640;
    const padX = isFullview ? (isMobileViewport ? 8 : 36) : isMobileViewport ? 16 : 84;
    const padY = isFullview ? (isMobileViewport ? 16 : 36) : isMobileViewport ? 20 : 52;
    const availW = Math.max(220, stageSize.width - padX);
    const availH = Math.max(220, stageSize.height - padY);

    if (effectiveLayout === 'spread') {
      const spreadRatio = ratio * 2;
      let spreadW = availW;
      let spreadH = spreadW / spreadRatio;
      if (spreadH > availH) {
        spreadH = availH;
        spreadW = spreadH * spreadRatio;
      }
      return {
        pageWidth: Math.floor(spreadW / 2),
        pageHeight: Math.floor(spreadH),
      };
    }

    let pageW = availW;
    let pageH = pageW / ratio;
    if (pageH > availH) {
      pageH = availH;
      pageW = pageH * ratio;
    }
    return {
      pageWidth: Math.floor(pageW),
      pageHeight: Math.floor(pageH),
    };
  }, [currentPage, effectiveLayout, isFullview, pages, stageSize.height, stageSize.width]);

  // Wheel zoom
  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey || zoom > 1.02) {
      e.preventDefault();
      const delta = -e.deltaY * 0.0025;
      applyZoom(zoom + delta, e.clientX, e.clientY);
    }
  };

  // Unified pointer handlers (Pan, Pinch-to-Zoom, Double-Tap Zoom, Live Peel Swipe-to-Flip)
  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    (e.currentTarget as HTMLDivElement).setPointerCapture?.(e.pointerId);
    activePointers.current.set(e.pointerId, {x: e.clientX, y: e.clientY});
    didMoveRef.current = false;

    if (activePointers.current.size === 2) {
      const pts = Array.from(activePointers.current.values());
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      pinchOrigin.current = {
        dist: Math.max(10, dist),
        zoom,
        midX: (pts[0].x + pts[1].x) / 2,
        midY: (pts[0].y + pts[1].y) / 2,
        panX: pan.x,
        panY: pan.y,
      };
      dragOrigin.current = null;
      swipeStart.current = null;
      setDragPeelDeg(0);
      return;
    }

    if (zoom > 1.02) {
      setIsDragging(true);
      dragOrigin.current = {
        x: e.clientX,
        y: e.clientY,
        panX: pan.x,
        panY: pan.y,
      };
    } else if (!flipState) {
      swipeStart.current = {x: e.clientX, y: e.clientY, time: Date.now()};
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!activePointers.current.has(e.pointerId)) return;
    activePointers.current.set(e.pointerId, {x: e.clientX, y: e.clientY});

    if (activePointers.current.size === 2 && pinchOrigin.current) {
      didMoveRef.current = true;
      const pts = Array.from(activePointers.current.values());
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      const scaleFactor = dist / pinchOrigin.current.dist;
      const nextZoom = Math.max(
        MIN_ZOOM,
        Math.min(MAX_ZOOM, Number((pinchOrigin.current.zoom * scaleFactor).toFixed(2))),
      );
      if (nextZoom <= 1.02) {
        setZoom(1);
        setPan({x: 0, y: 0});
      } else if (stageRef.current) {
        const rect = stageRef.current.getBoundingClientRect();
        const cx = pinchOrigin.current.midX - (rect.left + rect.width / 2);
        const cy = pinchOrigin.current.midY - (rect.top + rect.height / 2);
        const ratio = nextZoom / pinchOrigin.current.zoom;
        const nextX = cx - (cx - pinchOrigin.current.panX) * ratio;
        const nextY = cy - (cy - pinchOrigin.current.panY) * ratio;
        setZoom(nextZoom);
        setPan(clampPan(nextX, nextY, nextZoom));
      }
      return;
    }

    if (zoom > 1.02 && dragOrigin.current) {
      const dx = e.clientX - dragOrigin.current.x;
      const dy = e.clientY - dragOrigin.current.y;
      if (Math.hypot(dx, dy) > 4) didMoveRef.current = true;
      setPan(clampPan(dragOrigin.current.panX + dx, dragOrigin.current.panY + dy, zoom));
    } else if (swipeStart.current && !flipState) {
      const dx = e.clientX - swipeStart.current.x;
      const dy = e.clientY - swipeStart.current.y;
      if (Math.hypot(dx, dy) > 8) didMoveRef.current = true;

      // Subtle interactive page-lift feedback while swiping left/right in single folio mode
      if (
        effectiveLayout === 'single' &&
        Math.abs(dx) > Math.abs(dy) &&
        dx < 0 &&
        canGoNext
      ) {
        const ratio = Math.min(1, Math.abs(dx) / Math.max(160, pageBox.pageWidth * 0.7));
        setDragPeelDeg(-ratio * 32);
      } else {
        setDragPeelDeg(0);
      }
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const startSwipe = swipeStart.current;
    const currentPeel = dragPeelDeg;
    activePointers.current.delete(e.pointerId);

    if (activePointers.current.size < 2) {
      pinchOrigin.current = null;
    }
    if (activePointers.current.size === 0) {
      setIsDragging(false);
      dragOrigin.current = null;
      swipeStart.current = null;

      // Swipe-to-flip when at 1x zoom
      if (zoom <= 1.02 && startSwipe) {
        const dx = e.clientX - startSwipe.x;
        const dy = e.clientY - startSwipe.y;
        const elapsed = Date.now() - startSwipe.time;
        if (elapsed < 750 && Math.abs(dx) > 42 && Math.abs(dx) > Math.abs(dy) * 1.15) {
          if (dx < 0) triggerFlip('next', currentPeel);
          else triggerFlip('prev', 0);
          return;
        }
      }
      setDragPeelDeg(0);

      // Tap / Double-tap detection
      if (!didMoveRef.current) {
        const now = Date.now();
        const prevTap = lastTapRef.current;
        if (
          prevTap &&
          now - prevTap.time < 300 &&
          Math.hypot(e.clientX - prevTap.x, e.clientY - prevTap.y) < 32
        ) {
          lastTapRef.current = null;
          if (zoom > 1.05) {
            resetZoom();
          } else {
            applyZoom(2.25, e.clientX, e.clientY);
          }
          return;
        }
        lastTapRef.current = {time: now, x: e.clientX, y: e.clientY};

        if (zoom <= 1.02 && stageRef.current && e.pointerType !== 'mouse') {
          const rect = stageRef.current.getBoundingClientRect();
          const relX = (e.clientX - rect.left) / rect.width;
          if (relX < 0.2 && canGoPrev) {
            triggerFlip('prev');
          } else if (relX > 0.8 && canGoNext) {
            triggerFlip('next');
          } else if (isFullview && onToggleChromeInFullview) {
            onToggleChromeInFullview();
          }
        }
      }
    }
  };

  const renderPageFace = (pageNumber: number | null, side: 'left' | 'right' | 'single') => {
    if (pageNumber === null) {
      return (
        <div
          className="w-full h-full flex items-center justify-center select-none"
          aria-hidden="true"
        />
      );
    }

    const src = getPageUrl(pageNumber, wantHiRes);
    const spineShadow =
      side === 'left'
        ? 'linear-gradient(to left, rgba(16,12,10,0.22) 0%, rgba(16,12,10,0.06) 6%, transparent 18%)'
        : side === 'right'
          ? 'linear-gradient(to right, rgba(16,12,10,0.22) 0%, rgba(16,12,10,0.06) 6%, transparent 18%)'
          : 'linear-gradient(to right, rgba(16,12,10,0.16) 0%, transparent 6%)';

    return (
      <div className="relative w-full h-full bg-[#FAF8F4] overflow-hidden select-none">
        {src ? (
          <img
            src={src}
            alt={`Trang ${pageNumber}`}
            draggable={false}
            decoding="async"
            referrerPolicy="no-referrer"
            className="w-full h-full object-contain block pointer-events-none"
          />
        ) : (
          <div className="w-full h-full flex flex-col items-center justify-center gap-3 bg-[#F4EFE6] text-stone-500">
            <div className="w-7 h-7 rounded-full border-2 border-stone-300 border-t-[#7B3D52] animate-spin" />
            <span className="text-xs tracking-wide tabular-nums">Đang tải trang {pageNumber}</span>
          </div>
        )}
        <div
          className="absolute inset-0 pointer-events-none"
          style={{backgroundImage: spineShadow}}
        />
      </div>
    );
  };

  const renderBookCanvas = () => {
    if (loadingPdf) {
      return (
        <div className="flex flex-col items-center justify-center gap-4 px-6 text-center">
          <div className="w-10 h-10 rounded-full border-2 border-stone-300 border-t-[#7B3D52] animate-spin" />
          <div>
            <p className="font-editorial text-2xl font-medium">Đang chuẩn bị ấn phẩm</p>
            <p className="text-sm opacity-70 mt-1">Đang xử lý các trang catalog với độ phân giải cao…</p>
          </div>
        </div>
      );
    }

    if (pdfError) {
      return (
        <div className="max-w-md mx-auto rounded-2xl border border-stone-300/60 bg-white/90 text-stone-900 p-6 text-center shadow-sm">
          <FileText className="w-8 h-8 mx-auto text-[#7B3D52] mb-3" />
          <p className="font-editorial text-2xl font-semibold">Không thể hiển thị PDF</p>
          <p className="text-sm text-stone-600 mt-2">{pdfError}</p>
        </div>
      );
    }

    if (totalPages === 0) return null;

    if (effectiveLayout === 'spread') {
      const isCoverOnly =
        !flipState && currentSpread.left === null && currentSpread.right !== null;
      const isBackCoverOnly =
        !flipState && currentSpread.left !== null && currentSpread.right === null;

      let baseLeft = currentSpread.left;
      let baseRight = currentSpread.right;
      if (flipState?.mode === 'spread') {
        if (flipState.direction === 'next') {
          baseLeft = flipState.fromSpread.left;
          baseRight = flipState.toSpread.right;
        } else {
          baseLeft = flipState.toSpread.left;
          baseRight = flipState.fromSpread.right;
        }
      }

      const spreadTotalW = pageBox.pageWidth * 2;
      const targetSpreadPage =
        flipState?.mode === 'spread'
          ? (flipState.toSpread.left ?? flipState.toSpread.right ?? 1)
          : currentPage;

      return (
        <div
          className="relative book-stage-perspective transition-transform duration-500 ease-[cubic-bezier(0.22,1,0.36,1)]"
          style={{
            width: `${spreadTotalW}px`,
            height: `${pageBox.pageHeight}px`,
            transform: isCoverOnly
              ? `translateX(-${Math.round(pageBox.pageWidth / 2)}px)`
              : isBackCoverOnly
                ? `translateX(${Math.round(pageBox.pageWidth / 2)}px)`
                : 'translateX(0px)',
          }}
        >
          {/* Base Left Page */}
          {baseLeft !== null && (
            <div
              className="absolute top-0 left-0 h-full overflow-hidden rounded-l-[3px] book-stack-left"
              style={{width: `${pageBox.pageWidth}px`}}
            >
              {renderPageFace(baseLeft, 'left')}
              {flipState?.mode === 'spread' && flipState.direction === 'prev' && (
                <div className="absolute inset-0 bg-black pointer-events-none animate-cast-shadow-out" />
              )}
            </div>
          )}

          {/* Base Right Page */}
          {baseRight !== null && (
            <div
              className="absolute top-0 right-0 h-full overflow-hidden rounded-r-[3px] book-stack-right"
              style={{width: `${pageBox.pageWidth}px`}}
            >
              {renderPageFace(baseRight, 'right')}
              {flipState?.mode === 'spread' && flipState.direction === 'next' && (
                <div className="absolute inset-0 bg-black pointer-events-none animate-cast-shadow-out" />
              )}
            </div>
          )}

          {/* Turning 3D Leaf */}
          {flipState?.mode === 'spread' && (
            <div
              onAnimationEnd={() => commitFlip(targetSpreadPage)}
              className={`absolute top-0 h-full book-leaf-3d pointer-events-none ${
                flipState.direction === 'next'
                  ? 'animate-flip-forward-spread'
                  : 'animate-flip-backward-spread'
              }`}
              style={{
                width: `${pageBox.pageWidth}px`,
                left: flipState.direction === 'next' ? `${pageBox.pageWidth}px` : '0px',
                transformOrigin:
                  flipState.direction === 'next' ? 'left center' : 'right center',
                zIndex: 20,
              }}
            >
              {/* Front of turning leaf */}
              <div className="absolute inset-0 book-leaf-face overflow-hidden shadow-2xl">
                {renderPageFace(
                  flipState.direction === 'next'
                    ? flipState.fromSpread.right
                    : flipState.fromSpread.left,
                  flipState.direction === 'next' ? 'right' : 'left',
                )}
                <div className="absolute inset-0 bg-black pointer-events-none animate-leaf-front-shade" />
              </div>
              {/* Back of turning leaf */}
              <div className="absolute inset-0 book-leaf-face-back overflow-hidden shadow-2xl">
                {renderPageFace(
                  flipState.direction === 'next'
                    ? flipState.toSpread.left
                    : flipState.toSpread.right,
                  flipState.direction === 'next' ? 'left' : 'right',
                )}
                <div className="absolute inset-0 bg-black pointer-events-none animate-leaf-back-shade" />
              </div>
            </div>
          )}
        </div>
      );
    }

    // Single Page Folio Mode (Mobile Fullview + Landscape Catalogs)
    const isFlippingNext = flipState?.mode === 'single' && flipState.direction === 'next';
    const isFlippingPrev = flipState?.mode === 'single' && flipState.direction === 'prev';
    const isLivePeeling = !flipState && dragPeelDeg < -1;

    const underlyingPage = isFlippingNext
      ? flipState.toSingle
      : isLivePeeling && canGoNext
        ? currentPage + 1
        : currentPage;

    const turningPage = isFlippingNext
      ? flipState.fromSingle
      : isFlippingPrev
        ? flipState.toSingle
        : currentPage;

    return (
      <div
        className="relative book-stage-perspective"
        style={{
          width: `${pageBox.pageWidth}px`,
          height: `${pageBox.pageHeight}px`,
        }}
      >
        {/* Underlying Page */}
        <div
          className={`absolute inset-0 rounded-[4px] overflow-hidden book-folio-shadow ${
            isFlippingNext
              ? 'animate-folio-under-next'
              : isFlippingPrev
                ? 'animate-folio-under-prev'
                : ''
          }`}
        >
          {renderPageFace(underlyingPage, 'single')}
          {isFlippingNext && (
            <div className="absolute inset-0 bg-black pointer-events-none animate-folio-veil-clear" />
          )}
          {isFlippingPrev && (
            <div className="absolute inset-0 bg-black pointer-events-none animate-folio-veil-darken" />
          )}
        </div>

        {/* Live Swipe-Peel Overlay OR Animated Turning Folio Leaf */}
        {(flipState?.mode === 'single' || isLivePeeling) && (
          <div
            onAnimationEnd={() => {
              if (flipState?.mode === 'single') {
                commitFlip(flipState.toSingle);
              }
            }}
            className={`absolute inset-0 rounded-[4px] overflow-hidden book-leaf-3d pointer-events-none shadow-2xl ${
              isFlippingNext
                ? 'animate-folio-out-next'
                : isFlippingPrev
                  ? 'animate-folio-in-prev'
                  : ''
            }`}
            style={{
              transformOrigin: 'left center',
              zIndex: 20,
              ...(isLivePeeling
                ? {transform: `rotateY(${dragPeelDeg}deg) translate3d(0, 0, 4px)`}
                : isFlippingNext
                  ? ({'--start-deg': `${flipState.startDeg}deg`} as React.CSSProperties)
                  : {}),
            }}
          >
            {renderPageFace(turningPage, 'single')}
            {/* Soft fold highlight & edge shadow on the turning sheet */}
            <div
              className="absolute inset-0 pointer-events-none"
              style={{
                background:
                  'linear-gradient(to right, rgba(255,255,255,0.08) 0%, transparent 18%, rgba(0,0,0,0.08) 100%)',
              }}
            />
          </div>
        )}
      </div>
    );
  };

  const pageLabel = useMemo(() => {
    if (totalPages === 0) return '0 / 0';
    if (effectiveLayout === 'spread') {
      const {left, right} = currentSpread;
      if (left && right) return `${left}–${right} / ${totalPages}`;
      return `${left ?? right ?? 1} / ${totalPages}`;
    }
    return `${currentPage} / ${totalPages}`;
  }, [currentPage, currentSpread, effectiveLayout, totalPages]);

  const stageBgClass =
    backdrop === 'dark'
      ? 'bg-[#151211] text-[#F5EFE6]'
      : 'bg-[#EDE6DA] text-[#1C1817]';

  return (
    <div
      className={`relative w-full h-full flex flex-col overflow-hidden transition-colors duration-300 ${stageBgClass}`}
    >
      {/* Main Interactive Reading Stage */}
      <div
        ref={stageRef}
        onWheel={handleWheel}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        className={`relative flex-1 w-full h-full flex items-center justify-center overflow-hidden touch-none ${
          zoom > 1.02 ? (isDragging ? 'cursor-grabbing' : 'cursor-grab') : 'cursor-default'
        }`}
      >
        <div
          className="absolute inset-0 pointer-events-none"
          style={{
            background:
              backdrop === 'dark'
                ? 'radial-gradient(circle at 50% 45%, rgba(200,157,102,0.06), transparent 65%)'
                : 'radial-gradient(circle at 50% 45%, rgba(255,255,255,0.48), transparent 70%)',
          }}
        />

        {/* Zoom & Pan Transform Layer */}
        <div
          className="relative flex items-center justify-center will-change-transform"
          style={{
            transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
            transition:
              isDragging || pinchOrigin.current
                ? 'none'
                : 'transform 220ms cubic-bezier(0.16, 1, 0.3, 1)',
          }}
        >
          {renderBookCanvas()}
        </div>

        {/* Desktop Left/Right Page Turn Arrows (when zoom = 1) */}
        {!loadingPdf && totalPages > 1 && zoom <= 1.02 && chromeVisible && (
          <>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                triggerFlip('prev');
              }}
              disabled={!canGoPrev}
              aria-label="Trang trước"
              className={`hidden sm:flex absolute left-3 lg:left-5 top-1/2 -translate-y-1/2 z-30 w-11 h-11 rounded-full items-center justify-center transition-all border backdrop-blur-md ${
                !canGoPrev
                  ? 'opacity-25 cursor-not-allowed'
                  : 'opacity-85 hover:opacity-100 hover:scale-105 cursor-pointer'
              } ${
                backdrop === 'dark'
                  ? 'bg-[#241F1D]/85 border-white/15 text-[#F5EFE6]'
                  : 'bg-[#FAF7F2]/90 border-stone-300/80 text-[#1C1817] shadow-sm'
              }`}
            >
              <ChevronLeft className="w-5 h-5" />
            </button>

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                triggerFlip('next');
              }}
              disabled={!canGoNext}
              aria-label="Trang sau"
              className={`hidden sm:flex absolute right-3 lg:right-5 top-1/2 -translate-y-1/2 z-30 w-11 h-11 rounded-full items-center justify-center transition-all border backdrop-blur-md ${
                !canGoNext
                  ? 'opacity-25 cursor-not-allowed'
                  : 'opacity-85 hover:opacity-100 hover:scale-105 cursor-pointer'
              } ${
                backdrop === 'dark'
                  ? 'bg-[#241F1D]/85 border-white/15 text-[#F5EFE6]'
                  : 'bg-[#FAF7F2]/90 border-stone-300/80 text-[#1C1817] shadow-sm'
              }`}
            >
              <ChevronRight className="w-5 h-5" />
            </button>
          </>
        )}

        {/* Zoom hint while zoomed */}
        {zoom > 1.05 && chromeVisible && (
          <div
            className={`absolute top-3 left-1/2 -translate-x-1/2 z-30 flex items-center gap-2 px-3 py-1.5 rounded-full text-xs border backdrop-blur-md pointer-events-auto ${
              backdrop === 'dark'
                ? 'bg-[#241F1D]/90 border-white/15 text-[#F5EFE6]'
                : 'bg-[#FAF7F2]/95 border-stone-300 text-[#1C1817] shadow-sm'
            }`}
          >
            <Hand className="w-3.5 h-3.5 opacity-75" />
            <span className="whitespace-nowrap">Kéo để xem chi tiết · {Math.round(zoom * 100)}%</span>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                resetZoom();
              }}
              className="ml-1 underline underline-offset-2 font-medium hover:opacity-80 cursor-pointer"
            >
              Đặt lại
            </button>
          </div>
        )}
      </div>

      {/* Bottom Floating Reader Control Dock */}
      <div
        className={`z-30 transition-all duration-200 ${
          chromeVisible
            ? 'opacity-100 translate-y-0'
            : 'opacity-0 translate-y-4 pointer-events-none absolute bottom-0 inset-x-0'
        }`}
      >
        <div
          className={`flex items-center justify-between gap-2 px-3 sm:px-6 h-12 border-t backdrop-blur-md ${
            backdrop === 'dark'
              ? 'bg-[#1D1917]/95 border-white/10 text-[#F5EFE6]'
              : 'bg-[#FAF7F2]/95 border-stone-200/90 text-[#1C1817]'
          }`}
        >
          <div className="flex items-center gap-1 sm:gap-2">
            <button
              type="button"
              onClick={() => triggerFlip('prev')}
              disabled={!canGoPrev || loadingPdf}
              aria-label="Trang trước"
              className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg hover:bg-black/5 disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>

            <span className="text-xs sm:text-sm font-medium tabular-nums whitespace-nowrap px-1">
              Trang {pageLabel}
            </span>

            <button
              type="button"
              onClick={() => triggerFlip('next')}
              disabled={!canGoNext || loadingPdf}
              aria-label="Trang sau"
              className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg hover:bg-black/5 disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>

          {totalPages > 1 && (
            <div className="hidden md:flex flex-1 max-w-xs items-center gap-3 px-2">
              <input
                type="range"
                min={1}
                max={totalPages}
                value={currentPage}
                onChange={(e) => {
                  resetZoom();
                  onPageChange(Number(e.target.value));
                }}
                aria-label="Chọn trang"
                className="w-full accent-[#7B3D52] cursor-pointer h-1.5"
              />
            </div>
          )}

          <div className="flex items-center gap-1 sm:gap-1.5">
            <button
              type="button"
              onClick={() => applyZoom(zoom - 0.5)}
              disabled={zoom <= MIN_ZOOM}
              aria-label="Thu nhỏ"
              title="Thu nhỏ (-)"
              className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg hover:bg-black/5 disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
            >
              <ZoomOut className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={resetZoom}
              title="Đặt lại tỷ lệ 100%"
              className="min-h-[36px] px-2 text-xs font-medium tabular-nums rounded-md hover:bg-black/5 cursor-pointer whitespace-nowrap"
            >
              {Math.round(zoom * 100)}%
            </button>

            <button
              type="button"
              onClick={() => applyZoom(zoom + 0.5)}
              disabled={zoom >= MAX_ZOOM}
              aria-label="Phóng to chi tiết"
              title="Phóng to (+)"
              className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg hover:bg-black/5 disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
            >
              <ZoomIn className="w-4 h-4" />
            </button>

            {zoom > 1.05 && (
              <button
                type="button"
                onClick={resetZoom}
                aria-label="Đặt lại phóng to"
                className="hidden sm:flex min-h-[36px] min-w-[36px] items-center justify-center rounded-lg hover:bg-black/5 cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
              </button>
            )}

            {canToggleLayout && onToggleLayout && (
              <button
                type="button"
                onClick={onToggleLayout}
                title={effectiveLayout === 'spread' ? 'Chuyển sang 1 trang' : 'Chuyển sang 2 trang sách'}
                className="hidden sm:flex items-center gap-1.5 min-h-[36px] px-2.5 text-xs font-medium rounded-lg hover:bg-black/5 cursor-pointer whitespace-nowrap"
              >
                <BookOpen className="w-3.5 h-3.5" />
                <span>{effectiveLayout === 'spread' ? '2 trang' : '1 trang'}</span>
              </button>
            )}

            <button
              type="button"
              onClick={onToggleFullview}
              aria-label={isFullview ? 'Thoát toàn màn hình' : 'Xem toàn màn hình'}
              title={isFullview ? 'Thoát toàn màn hình' : 'Xem toàn màn hình'}
              className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg hover:bg-black/5 cursor-pointer"
            >
              {isFullview ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
