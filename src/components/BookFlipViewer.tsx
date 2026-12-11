import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  BookOpen,
  ChevronDown,
  ChevronUp,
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

interface DissolveState {
  direction: 'next' | 'prev';
  mode: 'single' | 'spread';
  fromSingle: number;
  toSingle: number;
  fromSpread: BookSpread;
  toSpread: BookSpread;
  startDragY: number;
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
  const zoomLayerRef = useRef<HTMLDivElement | null>(null);
  const [stageSize, setStageSize] = useState({width: 1100, height: 700});
  const [dissolveState, setDissolveState] = useState<DissolveState | null>(null);
  const transitionTimerRef = useRef<number | null>(null);
  const decodedUrlsRef = useRef(new Set<string>());

  // Live vertical drag feedback when swiping up/down at 1x zoom
  const [dragOffsetY, setDragOffsetY] = useState<number>(0);

  // High-FPS rAF Zoom & Pan state (direct DOM transform + synced UI percentage)
  const currentTransformRef = useRef({zoom: 1, x: 0, y: 0});
  const targetTransformRef = useRef({zoom: 1, x: 0, y: 0});
  const rafIdRef = useRef<number | null>(null);
  const immediateModeRef = useRef(false);

  const [displayZoom, setDisplayZoom] = useState<number>(100);
  const [isDragging, setIsDragging] = useState(false);

  // Ambient blurred background crossfade URLs
  const [ambientLayerA, setAmbientLayerA] = useState<string | null>(null);
  const [ambientLayerB, setAmbientLayerB] = useState<string | null>(null);
  const [activeAmbientSlot, setActiveAmbientSlot] = useState<'A' | 'B'>('A');
  const lastAmbientUrlRef = useRef<string | null>(null);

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

  // Observe stage container size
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
    window.addEventListener('resize', updateSize);
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(updateSize);
      ro.observe(el);
      return () => {
        ro.disconnect();
        window.removeEventListener('resize', updateSize);
      };
    }
    return () => {
      window.removeEventListener('resize', updateSize);
    };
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

  // Smooth 60/120fps rAF interpolation loop for butter-smooth zoom & pan
  const runZoomFrame = useCallback(() => {
    const curr = currentTransformRef.current;
    const target = targetTransformRef.current;
    const lerp = immediateModeRef.current ? 1 : 0.24;

    const dz = target.zoom - curr.zoom;
    const dx = target.x - curr.x;
    const dy = target.y - curr.y;

    if (
      Math.abs(dz) < 0.0015 &&
      Math.abs(dx) < 0.35 &&
      Math.abs(dy) < 0.35
    ) {
      curr.zoom = target.zoom;
      curr.x = target.x;
      curr.y = target.y;
      rafIdRef.current = null;
    } else {
      curr.zoom += dz * lerp;
      curr.x += dx * lerp;
      curr.y += dy * lerp;
      rafIdRef.current = window.requestAnimationFrame(runZoomFrame);
    }

    if (zoomLayerRef.current) {
      zoomLayerRef.current.style.transform = `translate3d(${curr.x.toFixed(2)}px, ${curr.y.toFixed(2)}px, 0) scale(${curr.zoom.toFixed(4)})`;
    }
  }, []);

  const scheduleZoomTransform = useCallback(
    (nextZoom: number, nextX: number, nextY: number, immediate = false) => {
      immediateModeRef.current = immediate;
      targetTransformRef.current = {zoom: nextZoom, x: nextX, y: nextY};

      const pct = Math.round(nextZoom * 100);
      setDisplayZoom((prev) => (prev === pct ? prev : pct));

      if (rafIdRef.current === null) {
        rafIdRef.current = window.requestAnimationFrame(runZoomFrame);
      }
    },
    [runZoomFrame],
  );

  useEffect(() => {
    return () => {
      if (rafIdRef.current !== null) {
        window.cancelAnimationFrame(rafIdRef.current);
      }
    };
  }, []);

  const resetZoom = useCallback(
    (immediate = false) => {
      scheduleZoomTransform(1, 0, 0, immediate);
    },
    [scheduleZoomTransform],
  );

  const applyZoom = useCallback(
    (
      nextZoom: number,
      focalClientX?: number,
      focalClientY?: number,
      immediate = false,
    ) => {
      const clampedZoom = Math.max(
        MIN_ZOOM,
        Math.min(MAX_ZOOM, Number(nextZoom.toFixed(3))),
      );
      if (clampedZoom <= 1.02) {
        scheduleZoomTransform(1, 0, 0, immediate);
        return;
      }

      const base = targetTransformRef.current;
      if (
        focalClientX !== undefined &&
        focalClientY !== undefined &&
        stageRef.current
      ) {
        const rect = stageRef.current.getBoundingClientRect();
        const cx = focalClientX - (rect.left + rect.width / 2);
        const cy = focalClientY - (rect.top + rect.height / 2);
        const ratio = clampedZoom / Math.max(1, base.zoom);
        const rawX = cx - (cx - base.x) * ratio;
        const rawY = cy - (cy - base.y) * ratio;
        const clamped = clampPan(rawX, rawY, clampedZoom);
        scheduleZoomTransform(clampedZoom, clamped.x, clamped.y, immediate);
      } else {
        const clamped = clampPan(base.x, base.y, clampedZoom);
        scheduleZoomTransform(clampedZoom, clamped.x, clamped.y, immediate);
      }
    },
    [clampPan, scheduleZoomTransform],
  );

  // Native non-passive wheel listener for smooth zero-jitter wheel/trackpad zoom
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      if (loadingPdf || totalPages === 0) return;
      e.preventDefault();

      const sensitivity = e.ctrlKey ? 0.01 : 0.0022;
      const factor = Math.exp(-e.deltaY * sensitivity);
      const nextZoom = targetTransformRef.current.zoom * factor;
      applyZoom(nextZoom, e.clientX, e.clientY, false);
    };

    el.addEventListener('wheel', onWheel, {passive: false});
    return () => el.removeEventListener('wheel', onWheel);
  }, [applyZoom, loadingPdf, totalPages]);

  // Request and pre-decode adjacent pages so dissolve transitions run at 60fps
  const wantHiRes = displayZoom > 125;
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
      for (const offset of [0, 1, -1, 2, -2]) {
        const p = currentPage + offset;
        if (p >= 1 && p <= totalPages) toLoad.add(p);
      }
    }
    const pageList = Array.from(toLoad);
    requestPages(pageList, wantHiRes);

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

  // Smooth crossfade ambient blurred background whenever visible page changes
  const ambientTargetPage = useMemo(() => {
    if (dissolveState) {
      return dissolveState.mode === 'single'
        ? dissolveState.toSingle
        : (dissolveState.toSpread.right ?? dissolveState.toSpread.left ?? currentPage);
    }
    if (effectiveLayout === 'spread') {
      return currentSpread.right ?? currentSpread.left ?? currentPage;
    }
    return currentPage;
  }, [currentPage, currentSpread, effectiveLayout, dissolveState]);

  const ambientPageUrl =
    loadingPdf || totalPages === 0 ? null : getPageUrl(ambientTargetPage, false) || null;
  useEffect(() => {
    if (loadingPdf || totalPages === 0) {
      lastAmbientUrlRef.current = null;
      setAmbientLayerA(null);
      setAmbientLayerB(null);
      return;
    }
    if (!ambientPageUrl || ambientPageUrl === lastAmbientUrlRef.current) return;
    lastAmbientUrlRef.current = ambientPageUrl;

    if (activeAmbientSlot === 'A') {
      setAmbientLayerB(ambientPageUrl);
      setActiveAmbientSlot('B');
    } else {
      setAmbientLayerA(ambientPageUrl);
      setActiveAmbientSlot('A');
    }
  }, [activeAmbientSlot, ambientPageUrl, loadingPdf, totalPages]);

  useEffect(() => {
    return () => {
      if (transitionTimerRef.current) window.clearTimeout(transitionTimerRef.current);
    };
  }, []);

  const canGoPrev =
    effectiveLayout === 'spread' ? currentSpreadIndex > 0 : currentPage > 1;
  const canGoNext =
    effectiveLayout === 'spread'
      ? currentSpreadIndex < spreads.length - 1
      : currentPage < totalPages;

  const commitTransition = useCallback(
    (targetPage: number) => {
      if (transitionTimerRef.current) {
        window.clearTimeout(transitionTimerRef.current);
        transitionTimerRef.current = null;
      }
      onPageChange(targetPage);
      setDissolveState(null);
      setDragOffsetY(0);
    },
    [onPageChange],
  );

  const triggerTransition = useCallback(
    (direction: 'next' | 'prev', startDragY = 0) => {
      if (dissolveState || totalPages === 0) return;
      if (direction === 'next' && !canGoNext) {
        setDragOffsetY(0);
        return;
      }
      if (direction === 'prev' && !canGoPrev) {
        setDragOffsetY(0);
        return;
      }

      resetZoom(true);

      const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      if (effectiveLayout === 'spread') {
        const nextIdx = direction === 'next' ? currentSpreadIndex + 1 : currentSpreadIndex - 1;
        const targetSpread = spreads[nextIdx];
        const targetPage = targetSpread.left ?? targetSpread.right ?? 1;

        if (reducedMotion) {
          commitTransition(targetPage);
          return;
        }

        setDissolveState({
          direction,
          mode: 'spread',
          fromSingle: currentPage,
          toSingle: targetPage,
          fromSpread: currentSpread,
          toSpread: targetSpread,
          startDragY,
        });
        setDragOffsetY(0);

        transitionTimerRef.current = window.setTimeout(() => {
          commitTransition(targetPage);
        }, 560);
      } else {
        const targetPage = direction === 'next' ? currentPage + 1 : currentPage - 1;
        if (reducedMotion) {
          commitTransition(targetPage);
          return;
        }

        setDissolveState({
          direction,
          mode: 'single',
          fromSingle: currentPage,
          toSingle: targetPage,
          fromSpread: currentSpread,
          toSpread: currentSpread,
          startDragY,
        });
        setDragOffsetY(0);

        transitionTimerRef.current = window.setTimeout(() => {
          commitTransition(targetPage);
        }, 560);
      }
    },
    [
      canGoNext,
      canGoPrev,
      commitTransition,
      currentPage,
      currentSpread,
      currentSpreadIndex,
      dissolveState,
      effectiveLayout,
      resetZoom,
      spreads,
      totalPages,
    ],
  );

  // Keyboard navigation (Vertical Up/Down + Left/Right + PageUp/PageDown + Zoom)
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
      if (e.key === 'ArrowDown' || e.key === 'ArrowRight' || e.key === 'PageDown') {
        e.preventDefault();
        triggerTransition('next');
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault();
        triggerTransition('prev');
      } else if (e.key === '=' || e.key === '+') {
        e.preventDefault();
        applyZoom(targetTransformRef.current.zoom * 1.35);
      } else if (e.key === '-') {
        e.preventDefault();
        applyZoom(targetTransformRef.current.zoom / 1.35);
      } else if (e.key === '0') {
        e.preventDefault();
        resetZoom();
      } else if (e.key === 'Escape' && targetTransformRef.current.zoom > 1.02) {
        e.preventDefault();
        resetZoom();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [applyZoom, resetZoom, triggerTransition]);

  // Compute full-view page sizing that maximizes available viewport area
  const activeReferencePageNumber = dissolveState
    ? dissolveState.toSingle
    : currentPage;

  const pageBox = useMemo(() => {
    const refPage = pages[activeReferencePageNumber - 1] ?? pages[0];
    const ratio = refPage?.aspectRatio ?? 0.75;
    const isMobileViewport = stageSize.width < 640;
    const padX = isFullview
      ? isMobileViewport
        ? 0
        : 12
      : isMobileViewport
        ? 4
        : effectiveLayout === 'spread'
          ? 28
          : 16;
    const padY = isFullview
      ? isMobileViewport
        ? 0
        : 8
      : isMobileViewport
        ? 6
        : 14;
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
  }, [
    activeReferencePageNumber,
    effectiveLayout,
    isFullview,
    pages,
    stageSize.height,
    stageSize.width,
  ]);

  // Unified pointer handlers (1:1 Drag Pan, Pinch-to-Zoom, Double-Tap Zoom, Vertical Swipe Up/Down)
  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    (e.currentTarget as HTMLDivElement).setPointerCapture?.(e.pointerId);
    activePointers.current.set(e.pointerId, {x: e.clientX, y: e.clientY});
    didMoveRef.current = false;

    const currentZ = targetTransformRef.current.zoom;
    const currentP = targetTransformRef.current;

    if (activePointers.current.size === 2) {
      const pts = Array.from(activePointers.current.values());
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      pinchOrigin.current = {
        dist: Math.max(10, dist),
        zoom: currentZ,
        midX: (pts[0].x + pts[1].x) / 2,
        midY: (pts[0].y + pts[1].y) / 2,
        panX: currentP.x,
        panY: currentP.y,
      };
      dragOrigin.current = null;
      swipeStart.current = null;
      setDragOffsetY(0);
      return;
    }

    if (currentZ > 1.02) {
      setIsDragging(true);
      dragOrigin.current = {
        x: e.clientX,
        y: e.clientY,
        panX: currentP.x,
        panY: currentP.y,
      };
    } else if (!dissolveState) {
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
        Math.min(MAX_ZOOM, pinchOrigin.current.zoom * scaleFactor),
      );
      if (nextZoom <= 1.02) {
        scheduleZoomTransform(1, 0, 0, true);
      } else if (stageRef.current) {
        const rect = stageRef.current.getBoundingClientRect();
        const cx = pinchOrigin.current.midX - (rect.left + rect.width / 2);
        const cy = pinchOrigin.current.midY - (rect.top + rect.height / 2);
        const ratio = nextZoom / pinchOrigin.current.zoom;
        const nextX = cx - (cx - pinchOrigin.current.panX) * ratio;
        const nextY = cy - (cy - pinchOrigin.current.panY) * ratio;
        const clamped = clampPan(nextX, nextY, nextZoom);
        scheduleZoomTransform(nextZoom, clamped.x, clamped.y, true);
      }
      return;
    }

    const currentZ = targetTransformRef.current.zoom;
    if (currentZ > 1.02 && dragOrigin.current) {
      const dx = e.clientX - dragOrigin.current.x;
      const dy = e.clientY - dragOrigin.current.y;
      if (Math.hypot(dx, dy) > 4) didMoveRef.current = true;
      const clamped = clampPan(
        dragOrigin.current.panX + dx,
        dragOrigin.current.panY + dy,
        currentZ,
      );
      scheduleZoomTransform(currentZ, clamped.x, clamped.y, true);
    } else if (swipeStart.current && !dissolveState) {
      const dx = e.clientX - swipeStart.current.x;
      const dy = e.clientY - swipeStart.current.y;
      if (Math.hypot(dx, dy) > 8) didMoveRef.current = true;

      if (Math.abs(dy) > Math.abs(dx)) {
        if ((dy < 0 && canGoNext) || (dy > 0 && canGoPrev)) {
          const damped = Math.max(-52, Math.min(52, dy * 0.25));
          setDragOffsetY(damped);
        } else {
          setDragOffsetY(Math.max(-14, Math.min(14, dy * 0.08)));
        }
      } else {
        setDragOffsetY(0);
      }
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const startSwipe = swipeStart.current;
    const currentDragY = dragOffsetY;
    activePointers.current.delete(e.pointerId);

    if (activePointers.current.size < 2) {
      pinchOrigin.current = null;
    }
    if (activePointers.current.size === 0) {
      setIsDragging(false);
      dragOrigin.current = null;
      swipeStart.current = null;

      const currentZ = targetTransformRef.current.zoom;

      // Vertical swipe up/down when at 1x zoom
      if (currentZ <= 1.02 && startSwipe) {
        const dx = e.clientX - startSwipe.x;
        const dy = e.clientY - startSwipe.y;
        const elapsed = Date.now() - startSwipe.time;
        if (elapsed < 800 && Math.abs(dy) > 36 && Math.abs(dy) > Math.abs(dx) * 1.1) {
          if (dy < 0) triggerTransition('next', currentDragY);
          else triggerTransition('prev', currentDragY);
          return;
        }
      }
      setDragOffsetY(0);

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
          if (currentZ > 1.05) {
            resetZoom();
          } else {
            applyZoom(2.25, e.clientX, e.clientY);
          }
          return;
        }
        lastTapRef.current = {time: now, x: e.clientX, y: e.clientY};

        if (currentZ <= 1.02 && stageRef.current && e.pointerType !== 'mouse') {
          if (isFullview && onToggleChromeInFullview) {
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
          : 'none';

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
            <span className="text-xs tracking-wide tabular-nums">
              Đang tải trang {pageNumber}
            </span>
          </div>
        )}
        {spineShadow !== 'none' && (
          <div
            className="absolute inset-0 pointer-events-none"
            style={{backgroundImage: spineShadow}}
          />
        )}
      </div>
    );
  };

  const renderSpreadComposition = (spread: BookSpread) => {
    const isCoverOnly = spread.left === null && spread.right !== null;
    const isBackCoverOnly = spread.left !== null && spread.right === null;
    const spreadTotalW = pageBox.pageWidth * 2;

    return (
      <div
        className="relative w-full h-full"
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
        {spread.left !== null && (
          <div
            className="absolute top-0 left-0 h-full overflow-hidden rounded-l-[2px] book-stack-left"
            style={{width: `${pageBox.pageWidth}px`}}
          >
            {renderPageFace(spread.left, 'left')}
          </div>
        )}
        {spread.right !== null && (
          <div
            className="absolute top-0 right-0 h-full overflow-hidden rounded-r-[2px] book-stack-right"
            style={{width: `${pageBox.pageWidth}px`}}
          >
            {renderPageFace(spread.right, 'right')}
          </div>
        )}
      </div>
    );
  };

  const renderBookCanvas = () => {
    if (loadingPdf) {
      return (
        <div className="flex flex-col items-center justify-center gap-4 px-6 text-center">
          <div className="w-8 h-8 rounded-full border-[1.5px] border-stone-400/50 border-t-[#7B3D52] animate-spin" />
          <div>
            <p className="font-editorial text-2xl font-medium tracking-tight">
              Đang mở ấn phẩm
            </p>
            <p className="text-xs opacity-70 mt-1">
              Lần đầu tải sẽ lưu đệm để những lần sau mở tức thì…
            </p>
          </div>
        </div>
      );
    }

    if (pdfError) {
      return (
        <div className="max-w-md mx-auto rounded-2xl border border-stone-300/60 bg-white/95 text-stone-900 p-6 text-center shadow-sm">
          <FileText className="w-8 h-8 mx-auto text-[#7B3D52] mb-3" />
          <p className="font-editorial text-2xl font-semibold">Không thể hiển thị catalog</p>
          <p className="text-sm text-stone-600 mt-2">{pdfError}</p>
        </div>
      );
    }

    if (totalPages === 0) return null;

    const containerW =
      effectiveLayout === 'spread' ? pageBox.pageWidth * 2 : pageBox.pageWidth;
    const containerH = pageBox.pageHeight;

    const dragFadeOpacity =
      !dissolveState && dragOffsetY !== 0
        ? Math.max(0.7, 1 - (Math.abs(dragOffsetY) / 52) * 0.26)
        : 1;

    if (dissolveState) {
      const targetPage =
        dissolveState.mode === 'spread'
          ? (dissolveState.toSpread.left ?? dissolveState.toSpread.right ?? 1)
          : dissolveState.toSingle;

      const outAnimClass =
        dissolveState.direction === 'next'
          ? 'animate-dissolve-out-next'
          : 'animate-dissolve-out-prev';
      const inAnimClass =
        dissolveState.direction === 'next'
          ? 'animate-dissolve-in-next'
          : 'animate-dissolve-in-prev';

      return (
        <div
          className="relative"
          style={{
            width: `${containerW}px`,
            height: `${containerH}px`,
          }}
        >
          {/* Outgoing Layer Dissolving Out */}
          <div
            className={`absolute inset-0 pointer-events-none ${
              effectiveLayout === 'single' ? 'rounded-[3px] overflow-hidden book-folio-shadow' : ''
            } ${outAnimClass}`}
            style={{'--drag-y': `${dissolveState.startDragY}px`} as React.CSSProperties}
          >
            {effectiveLayout === 'spread'
              ? renderSpreadComposition(dissolveState.fromSpread)
              : renderPageFace(dissolveState.fromSingle, 'single')}
          </div>

          {/* Incoming Layer Dissolving In */}
          <div
            onAnimationEnd={() => commitTransition(targetPage)}
            className={`absolute inset-0 pointer-events-none ${
              effectiveLayout === 'single' ? 'rounded-[3px] overflow-hidden book-folio-shadow' : ''
            } ${inAnimClass}`}
          >
            {effectiveLayout === 'spread'
              ? renderSpreadComposition(dissolveState.toSpread)
              : renderPageFace(dissolveState.toSingle, 'single')}
          </div>
        </div>
      );
    }

    return (
      <div
        className={`relative ${
          effectiveLayout === 'single' ? 'rounded-[3px] overflow-hidden book-folio-shadow' : ''
        }`}
        style={{
          width: `${containerW}px`,
          height: `${containerH}px`,
          transform:
            dragOffsetY !== 0 ? `translate3d(0, ${dragOffsetY}px, 0)` : undefined,
          opacity: dragFadeOpacity,
          transition:
            dragOffsetY === 0
              ? 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1), opacity 220ms ease-out'
              : undefined,
        }}
      >
        {effectiveLayout === 'spread'
          ? renderSpreadComposition(currentSpread)
          : renderPageFace(currentPage, 'single')}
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

  const isZoomed = displayZoom > 103;

  return (
    <div
      className={`relative w-full h-full flex flex-col overflow-hidden transition-colors duration-300 ${stageBgClass}`}
    >
      {/* Main Interactive Reading Stage */}
      <div
        ref={stageRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        className={`relative flex-1 w-full h-full flex items-center justify-center overflow-hidden touch-none ${
          isZoomed ? (isDragging ? 'cursor-grabbing' : 'cursor-grab') : 'cursor-default'
        }`}
      >
        {/* Modern-Vintage Ambient Blurred & Translucent Page-Matched Backdrop */}
        <div className="absolute inset-0 overflow-hidden pointer-events-none" aria-hidden="true">
          {/* Base warm archival tone (visible even before first page renders) */}
          <div
            className={`absolute inset-0 transition-colors duration-500 ${
              backdrop === 'dark'
                ? 'bg-[radial-gradient(ellipse_at_20%_20%,#2A1F1D_0%,#151110_55%,#0D0A09_100%)]'
                : 'bg-[radial-gradient(ellipse_at_22%_18%,#F5ECE0_0%,#EAE0D2_54%,#DDD0BE_100%)]'
            }`}
          />

          {/* Blurred & recognizable current catalog page crossfade */}
          {ambientLayerA && (
            <img
              src={ambientLayerA}
              alt=""
              referrerPolicy="no-referrer"
              className={`absolute inset-0 w-full h-full object-cover scale-[1.09] blur-[22px] sm:blur-[26px] saturate-[1.08] sepia-[0.08] transition-opacity duration-700 ease-out ${
                activeAmbientSlot === 'A'
                  ? backdrop === 'dark'
                    ? 'opacity-65'
                    : 'opacity-86'
                  : 'opacity-0'
              }`}
            />
          )}
          {ambientLayerB && (
            <img
              src={ambientLayerB}
              alt=""
              referrerPolicy="no-referrer"
              className={`absolute inset-0 w-full h-full object-cover scale-[1.09] blur-[22px] sm:blur-[26px] saturate-[1.08] sepia-[0.08] transition-opacity duration-700 ease-out ${
                activeAmbientSlot === 'B'
                  ? backdrop === 'dark'
                    ? 'opacity-65'
                    : 'opacity-86'
                  : 'opacity-0'
              }`}
            />
          )}

          {/* Slow-drifting modern-vintage gallery light washes (compositor-only) */}
          <div
            className="animate-vintage-orb-a absolute -top-1/4 -left-1/5 w-[72vw] h-[72vw] max-w-[780px] max-h-[780px] rounded-full blur-3xl mix-blend-soft-light"
            style={{
              background:
                backdrop === 'dark'
                  ? 'radial-gradient(circle, rgba(224,174,142,0.42) 0%, rgba(162,93,112,0.16) 48%, transparent 72%)'
                  : 'radial-gradient(circle, rgba(255,244,228,0.68) 0%, rgba(216,174,145,0.28) 52%, transparent 74%)',
            }}
          />
          <div
            className="animate-vintage-orb-b absolute -bottom-1/4 -right-1/5 w-[68vw] h-[68vw] max-w-[740px] max-h-[740px] rounded-full blur-3xl mix-blend-soft-light"
            style={{
              background:
                backdrop === 'dark'
                  ? 'radial-gradient(circle, rgba(168,94,116,0.38) 0%, rgba(182,134,98,0.14) 50%, transparent 74%)'
                  : 'radial-gradient(circle, rgba(196,136,150,0.28) 0%, rgba(235,214,186,0.34) 48%, transparent 72%)',
            }}
          />

          {/* Translucent frosted glass veil */}
          <div
            className={`absolute inset-0 backdrop-blur-md transition-colors duration-500 ${
              backdrop === 'dark' ? 'bg-[#14100E]/44' : 'bg-[#FBF6EE]/24'
            }`}
          />

          {/* Diagonal golden-hour gallery sunbeam sweep */}
          <div
            className="animate-vintage-sunbeam absolute -inset-x-1/4 -inset-y-1/4"
            style={{
              background:
                backdrop === 'dark'
                  ? 'linear-gradient(118deg, transparent 22%, rgba(236,198,164,0.06) 44%, rgba(255,245,232,0.09) 50%, rgba(236,198,164,0.04) 56%, transparent 76%)'
                  : 'linear-gradient(118deg, transparent 20%, rgba(255,250,240,0.24) 43%, rgba(255,255,255,0.36) 50%, rgba(244,226,204,0.18) 57%, transparent 78%)',
            }}
          />

          {/* 35mm archival paper & film grain texture */}
          <div
            className={`vintage-film-grain absolute inset-0 ${
              backdrop === 'dark'
                ? 'opacity-[0.065] mix-blend-overlay'
                : 'opacity-[0.048] mix-blend-multiply'
            }`}
          />

          {/* Glass reflection & soft vintage vignette */}
          <div
            className="absolute inset-0"
            style={{
              background:
                backdrop === 'dark'
                  ? 'linear-gradient(135deg, rgba(255,245,235,0.07) 0%, rgba(255,255,255,0.01) 46%, rgba(235,205,180,0.05) 100%), radial-gradient(circle at 50% 50%, transparent 34%, rgba(8,6,5,0.62) 100%)'
                  : 'linear-gradient(135deg, rgba(255,252,246,0.28) 0%, rgba(255,255,255,0.05) 50%, rgba(245,232,216,0.18) 100%), radial-gradient(circle at 50% 50%, transparent 46%, rgba(44,32,26,0.19) 100%)',
            }}
          />

          {/* Subtle archival hairline gallery passe-partout frame */}
          {!isFullview && (
            <div
              className={`hidden sm:block absolute inset-3 lg:inset-4 rounded-xl border transition-colors duration-500 ${
                backdrop === 'dark'
                  ? 'border-[#F5EFE6]/[0.07]'
                  : 'border-[#4A352D]/[0.07]'
              }`}
            />
          )}
        </div>

        {/* Zoom & Pan Transform Layer (driven directly by rAF at 60/120fps) */}
        <div
          ref={zoomLayerRef}
          className="relative flex items-center justify-center will-change-transform"
        >
          {!loadingPdf && !pdfError && totalPages > 0 ? (
            <div className="animate-catalog-enter">{renderBookCanvas()}</div>
          ) : (
            renderBookCanvas()
          )}
        </div>

        {/* Desktop Vertical Up/Down Page Controls & Progress Rail (when zoom = 1) */}
        {!loadingPdf && totalPages > 1 && !isZoomed && chromeVisible && (
          <div className="hidden sm:flex flex-col items-center gap-3 absolute right-3 lg:right-5 top-1/2 -translate-y-1/2 z-30">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                triggerTransition('prev');
              }}
              disabled={!canGoPrev}
              aria-label="Trang trước (vuốt xuống)"
              title="Trang trước"
              className={`w-11 h-11 rounded-full flex items-center justify-center transition-all duration-200 border backdrop-blur-xl ${
                !canGoPrev
                  ? 'opacity-25 cursor-not-allowed'
                  : 'opacity-90 hover:opacity-100 hover:-translate-y-0.5 hover:scale-105 active:scale-95 cursor-pointer'
              } ${
                backdrop === 'dark'
                  ? 'bg-[#241F1D]/65 border-white/20 text-[#F5EFE6]'
                  : 'bg-[#FAF7F2]/65 border-white/60 text-[#1C1817] shadow-md'
              }`}
            >
              <ChevronUp className="w-5 h-5" />
            </button>

            <div
              aria-hidden="true"
              className={`w-[3px] h-16 rounded-full overflow-hidden backdrop-blur-sm ${
                backdrop === 'dark' ? 'bg-white/15' : 'bg-black/12'
              }`}
            >
              <div
                className="w-full rounded-full bg-[#7B3D52] transition-all duration-500 ease-[cubic-bezier(0.16,1,0.3,1)]"
                style={{
                  height: `${Math.max(14, (currentPage / Math.max(1, totalPages)) * 100)}%`,
                }}
              />
            </div>

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                triggerTransition('next');
              }}
              disabled={!canGoNext}
              aria-label="Trang sau (vuốt lên)"
              title="Trang sau"
              className={`w-11 h-11 rounded-full flex items-center justify-center transition-all duration-200 border backdrop-blur-xl ${
                !canGoNext
                  ? 'opacity-25 cursor-not-allowed'
                  : 'opacity-90 hover:opacity-100 hover:translate-y-0.5 hover:scale-105 active:scale-95 cursor-pointer'
              } ${
                backdrop === 'dark'
                  ? 'bg-[#241F1D]/65 border-white/20 text-[#F5EFE6]'
                  : 'bg-[#FAF7F2]/65 border-white/60 text-[#1C1817] shadow-md'
              }`}
            >
              <ChevronDown className="w-5 h-5" />
            </button>
          </div>
        )}

        {/* Zoom hint while zoomed */}
        {isZoomed && chromeVisible && (
          <div
            className={`absolute top-3 left-1/2 -translate-x-1/2 z-30 flex items-center gap-2 px-3.5 py-1.5 rounded-full text-xs border backdrop-blur-xl pointer-events-auto ${
              backdrop === 'dark'
                ? 'bg-[#241F1D]/68 border-white/20 text-[#F5EFE6]'
                : 'bg-[#FAF7F2]/70 border-white/60 text-[#1C1817] shadow-sm'
            }`}
          >
            <Hand className="w-3.5 h-3.5 opacity-75" />
            <span className="whitespace-nowrap tabular-nums">
              Kéo để xem chi tiết · {displayZoom}%
            </span>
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
          className={`flex items-center justify-between gap-2 px-3 sm:px-6 h-12 border-t backdrop-blur-xl ${
            backdrop === 'dark'
              ? 'bg-[#1D1917]/70 border-white/15 text-[#F5EFE6]'
              : 'bg-[#FAF7F2]/72 border-white/50 text-[#1C1817]'
          }`}
        >
          <div className="flex items-center gap-1 sm:gap-2">
            <button
              type="button"
              onClick={() => triggerTransition('prev')}
              disabled={!canGoPrev || loadingPdf}
              aria-label="Trang trước"
              className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg hover:bg-black/5 disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
            >
              <ChevronUp className="w-4 h-4" />
            </button>

            <span className="text-xs sm:text-sm font-medium tabular-nums whitespace-nowrap px-1">
              Trang {pageLabel}
            </span>

            <button
              type="button"
              onClick={() => triggerTransition('next')}
              disabled={!canGoNext || loadingPdf}
              aria-label="Trang sau"
              className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg hover:bg-black/5 disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
            >
              <ChevronDown className="w-4 h-4" />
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
                  resetZoom(true);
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
              onClick={() => applyZoom(targetTransformRef.current.zoom / 1.35)}
              disabled={displayZoom <= 101}
              aria-label="Thu nhỏ"
              title="Thu nhỏ (-)"
              className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg hover:bg-black/5 disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
            >
              <ZoomOut className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={() => resetZoom()}
              title="Đặt lại tỷ lệ 100%"
              className="min-h-[36px] px-2 text-xs font-medium tabular-nums rounded-md hover:bg-black/5 cursor-pointer whitespace-nowrap"
            >
              {displayZoom}%
            </button>

            <button
              type="button"
              onClick={() => applyZoom(targetTransformRef.current.zoom * 1.35)}
              disabled={displayZoom >= 398}
              aria-label="Phóng to chi tiết"
              title="Phóng to (+)"
              className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg hover:bg-black/5 disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
            >
              <ZoomIn className="w-4 h-4" />
            </button>

            {isZoomed && (
              <button
                type="button"
                onClick={() => resetZoom()}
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
                title={
                  effectiveLayout === 'spread'
                    ? 'Chuyển sang 1 trang'
                    : 'Chuyển sang 2 trang sách'
                }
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
