import React, {useEffect} from 'react';
import {AnimatePresence, motion, MotionConfig} from 'motion/react';
import {X} from 'lucide-react';
import type {PdfPageInfo} from '../types';

interface TableOfContentsDrawerProps {
  open: boolean;
  onClose: () => void;
  pages: PdfPageInfo[];
  currentPage: number;
  onSelectPage: (pageNumber: number) => void;
  getThumbUrl: (pageNumber: number) => string | undefined;
  requestThumbs: (pageNumbers: number[]) => void;
  catalogTitle: string;
}

export const TableOfContentsDrawer: React.FC<TableOfContentsDrawerProps> = ({
  open,
  onClose,
  pages,
  currentPage,
  onSelectPage,
  getThumbUrl,
  requestThumbs,
  catalogTitle,
}) => {
  useEffect(() => {
    if (!open || pages.length === 0) return;
    requestThumbs(pages.map((p) => p.pageNumber));
  }, [open, pages, requestThumbs]);

  return (
    <MotionConfig reducedMotion="user">
      <AnimatePresence>
        {open && (
          <div className="fixed inset-0 z-50 flex">
            <motion.div
              initial={{opacity: 0}}
              animate={{opacity: 1}}
              exit={{opacity: 0}}
              transition={{duration: 0.24, ease: 'easeOut'}}
              className="fixed inset-0 bg-black/45 backdrop-blur-xs"
              onClick={onClose}
              aria-hidden="true"
            />
            <motion.aside
              initial={{x: '-100%'}}
              animate={{x: 0}}
              exit={{x: '-100%'}}
              transition={{duration: 0.36, ease: [0.16, 1, 0.3, 1]}}
              aria-label="Mục lục trang"
              className="relative z-10 w-full max-w-sm bg-[#FAF7F2] text-[#1C1817] h-full flex flex-col border-r border-stone-200 shadow-2xl"
            >
              <div className="flex items-center justify-between gap-4 px-5 py-4 border-b border-stone-200">
                <div className="min-w-0">
                  <h2 className="font-editorial text-xl font-semibold truncate">
                    Mục lục trang
                  </h2>
                  <p className="text-xs text-stone-500 truncate mt-0.5">
                    {catalogTitle} · {pages.length} trang
                  </p>
                </div>
                <button
                  type="button"
                  onClick={onClose}
                  aria-label="Đóng mục lục"
                  className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-lg hover:bg-stone-200/60 active:scale-95 transition-transform cursor-pointer shrink-0"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="flex-1 overflow-y-auto p-4 custom-scrollbar">
                <div className="grid grid-cols-2 gap-3.5">
                  {pages.map((page, index) => {
                    const thumb = getThumbUrl(page.pageNumber);
                    const isActive = page.pageNumber === currentPage;
                    return (
                      <motion.button
                        key={page.pageNumber}
                        type="button"
                        initial={{opacity: 0, y: 10}}
                        animate={{opacity: 1, y: 0}}
                        transition={{
                          duration: 0.28,
                          delay: Math.min(index * 0.025, 0.25),
                          ease: [0.16, 1, 0.3, 1],
                        }}
                        onClick={() => {
                          onSelectPage(page.pageNumber);
                          onClose();
                        }}
                        className={`group text-left rounded-xl p-2 transition-all duration-200 cursor-pointer border hover:-translate-y-0.5 active:scale-[0.98] ${
                          isActive
                            ? 'border-[#7B3D52] bg-[#7B3D52]/5 ring-1 ring-[#7B3D52]'
                            : 'border-stone-200 bg-white hover:border-stone-400 hover:shadow-sm'
                        }`}
                      >
                        <div
                          className="w-full rounded-lg overflow-hidden bg-stone-100 flex items-center justify-center"
                          style={{aspectRatio: String(page.aspectRatio || 0.75)}}
                        >
                          {thumb ? (
                            <img
                              src={thumb}
                              alt={`Trang ${page.pageNumber}`}
                              referrerPolicy="no-referrer"
                              className="w-full h-full object-cover group-hover:scale-[1.03] transition-transform duration-300 ease-out"
                            />
                          ) : (
                            <div className="w-5 h-5 rounded-full border-2 border-stone-300 border-t-[#7B3D52] animate-spin" />
                          )}
                        </div>
                        <div className="mt-2 flex items-center justify-between text-xs">
                          <span className="font-medium tabular-nums text-stone-700">
                            Trang {String(page.pageNumber).padStart(2, '0')}
                          </span>
                          {isActive && (
                            <span className="text-[11px] font-medium text-[#7B3D52]">
                              Đang xem
                            </span>
                          )}
                        </div>
                      </motion.button>
                    );
                  })}
                </div>
              </div>
            </motion.aside>
          </div>
        )}
      </AnimatePresence>
    </MotionConfig>
  );
};
