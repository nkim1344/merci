import React, {useEffect, useMemo, useState} from 'react';
import QRCode from 'qrcode';
import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  ExternalLink,
  Globe,
  QrCode,
  X,
} from 'lucide-react';
import type {CatalogMeta} from '../types';

interface ShareModalProps {
  open: boolean;
  onClose: () => void;
  catalog: CatalogMeta | null;
  savedPublicBaseUrl: string;
  adminToken: string | null;
  onPublicBaseUrlSaved: (url: string) => void;
}

export const ShareModal: React.FC<ShareModalProps> = ({
  open,
  onClose,
  catalog,
  savedPublicBaseUrl,
  adminToken,
  onPublicBaseUrlSaved,
}) => {
  const [copied, setCopied] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [customBaseUrl, setCustomBaseUrl] = useState<string>('');
  const [savingUrl, setSavingUrl] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);

  const currentOrigin = typeof window !== 'undefined' ? window.location.origin : '';
  const isPrivatePreviewOrigin =
    currentOrigin.includes('ais-dev-') ||
    currentOrigin.includes('localhost') ||
    currentOrigin.includes('127.0.0.1');

  const suggestedSharedOrigin = useMemo(() => {
    if (currentOrigin.includes('ais-dev-')) {
      return currentOrigin.replace('https://ais-dev-', 'https://ais-pre-');
    }
    return '';
  }, [currentOrigin]);

  useEffect(() => {
    if (!open) return;
    setCustomBaseUrl(savedPublicBaseUrl || '');
    setSaveMessage(null);
  }, [open, savedPublicBaseUrl]);

  const effectiveOrigin = useMemo(() => {
    const trimmed = customBaseUrl.trim();
    if (trimmed) {
      try {
        return new URL(trimmed).origin;
      } catch {
        // Fallback below if partially typed
      }
    }
    return currentOrigin;
  }, [customBaseUrl, currentOrigin]);

  const isEffectiveUrlPrivate =
    effectiveOrigin.includes('ais-dev-') ||
    effectiveOrigin.includes('localhost') ||
    effectiveOrigin.includes('127.0.0.1');

  const shareUrl = useMemo(() => {
    if (!catalog || !effectiveOrigin) return '';
    return `${effectiveOrigin}/view/${encodeURIComponent(catalog.id)}`;
  }, [catalog, effectiveOrigin]);

  useEffect(() => {
    if (!open || !shareUrl) return;
    let cancelled = false;
    QRCode.toDataURL(shareUrl, {
      width: 480,
      margin: 2,
      color: {
        dark: '#1C1817',
        light: '#FAF7F2',
      },
    })
      .then((dataUrl) => {
        if (!cancelled) setQrDataUrl(dataUrl);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl('');
      });
    return () => {
      cancelled = true;
    };
  }, [open, shareUrl]);

  if (!open || !catalog) return null;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2200);
    } catch {
      const input = document.getElementById('guest-share-url-input') as HTMLInputElement | null;
      if (input) {
        input.select();
        document.execCommand('copy');
        setCopied(true);
        window.setTimeout(() => setCopied(false), 2200);
      }
    }
  };

  const handleDownloadQr = () => {
    if (!qrDataUrl) return;
    const link = document.createElement('a');
    link.href = qrDataUrl;
    link.download = `qr-${catalog.id}.png`;
    link.click();
  };

  const handleSavePublicBase = async () => {
    if (!adminToken) return;
    setSavingUrl(true);
    setSaveMessage(null);
    try {
      const res = await fetch('/api/settings', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({publicBaseUrl: customBaseUrl.trim()}),
      });
      const data = (await res.json()) as {publicBaseUrl?: string; error?: string};
      if (!res.ok) {
        setSaveMessage(data.error || 'Không thể lưu tên miền.');
        return;
      }
      onPublicBaseUrlSaved(data.publicBaseUrl || '');
      setSaveMessage('Đã lưu tên miền công khai cho mã QR.');
    } catch {
      setSaveMessage('Lỗi kết nối máy chủ.');
    } finally {
      setSavingUrl(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div
        className="fixed inset-0 bg-black/50 backdrop-blur-xs"
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="share-dialog-title"
        className="relative z-10 w-full max-w-lg rounded-2xl bg-[#FAF7F2] text-[#1C1817] border border-stone-200 shadow-2xl overflow-hidden max-h-[92dvh] flex flex-col"
      >
        <div className="flex items-center justify-between gap-4 px-6 py-4 border-b border-stone-200 shrink-0">
          <div>
            <h2 id="share-dialog-title" className="font-editorial text-2xl font-semibold">
              Chia sẻ liên kết chỉ xem
            </h2>
            <p className="text-xs text-stone-500 mt-0.5">
              {catalog.title} · Hoàn toàn ẩn nút Quản trị
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng hộp thoại chia sẻ"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-lg hover:bg-stone-200/60 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 space-y-5 overflow-y-auto custom-scrollbar">
          {/* Warning when current URL is private AI Studio Dev URL */}
          {isEffectiveUrlPrivate && (
            <div className="rounded-xl border border-amber-300/80 bg-amber-50/90 p-3.5 text-xs text-amber-950 space-y-2">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                <div className="space-y-1 leading-relaxed">
                  <p className="font-semibold">
                    Link xem thử nội bộ ({currentOrigin.includes('ais-dev-') ? 'ais-dev' : 'localhost'}) không mở được trên điện thoại khách hàng
                  </p>
                  <p className="text-amber-900">
                    Để khách quét mã QR không bị báo lỗi truy cập, hãy <strong>Publish (Xuất bản)</strong> ứng dụng ra tên miền công khai rồi mở trang từ link công khai đó, hoặc dán URL đã xuất bản vào ô bên dưới.
                  </p>
                </div>
              </div>
              {suggestedSharedOrigin && (
                <div className="pl-6">
                  <button
                    type="button"
                    onClick={() => setCustomBaseUrl(suggestedSharedOrigin)}
                    className="underline underline-offset-2 font-medium text-amber-900 hover:text-amber-950 cursor-pointer"
                  >
                    Thử chuyển sang link Shared Preview (ais-pre)
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Optional Public Domain Override */}
          <div>
            <label
              htmlFor="public-base-url-input"
              className="flex items-center gap-1.5 text-xs font-medium text-stone-600 mb-1.5"
            >
              <Globe className="w-3.5 h-3.5" />
              <span>Tên miền công khai sau khi Publish (tùy chọn)</span>
            </label>
            <div className="flex items-center gap-2">
              <input
                id="public-base-url-input"
                type="url"
                value={customBaseUrl}
                onChange={(e) => {
                  setCustomBaseUrl(e.target.value);
                  setSaveMessage(null);
                }}
                placeholder={
                  isPrivatePreviewOrigin
                    ? 'https://ten-app-cua-ban.run.app'
                    : currentOrigin
                }
                className="flex-1 min-w-0 h-10 px-3 rounded-xl border border-stone-300 bg-white text-xs sm:text-sm text-stone-800 focus:outline-none focus:border-[#7B3D52]"
              />
              {adminToken && (
                <button
                  type="button"
                  onClick={handleSavePublicBase}
                  disabled={savingUrl}
                  className="h-10 px-3 rounded-xl border border-stone-300 bg-white hover:bg-stone-100 text-xs font-medium cursor-pointer whitespace-nowrap shrink-0"
                >
                  {savingUrl ? 'Đang lưu…' : 'Lưu'}
                </button>
              )}
            </div>
            {saveMessage && (
              <p className="text-xs text-stone-600 mt-1.5">{saveMessage}</p>
            )}
          </div>

          {/* Final Guest Share URL */}
          <div>
            <label
              htmlFor="guest-share-url-input"
              className="block text-xs font-medium text-stone-600 mb-1.5"
            >
              Đường dẫn chỉ xem dành cho khách hàng
            </label>
            <div className="flex items-center gap-2">
              <input
                id="guest-share-url-input"
                type="text"
                readOnly
                value={shareUrl}
                onClick={(e) => (e.target as HTMLInputElement).select()}
                className="flex-1 min-w-0 h-11 px-3.5 rounded-xl border border-stone-300 bg-white text-xs sm:text-sm text-stone-800 focus:outline-none focus:border-[#7B3D52]"
              />
              <button
                type="button"
                onClick={handleCopy}
                className="h-11 px-4 rounded-xl bg-[#7B3D52] hover:bg-[#663043] text-white text-xs sm:text-sm font-medium inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                <span>{copied ? 'Đã chép' : 'Sao chép'}</span>
              </button>
            </div>
          </div>

          {/* QR Code */}
          <div className="pt-4 border-t border-stone-200 flex flex-col sm:flex-row items-center gap-5">
            <div className="w-36 h-36 rounded-xl border border-stone-200 bg-white p-2 flex items-center justify-center shrink-0">
              {qrDataUrl ? (
                <img
                  src={qrDataUrl}
                  alt={`Mã QR xem ${catalog.title}`}
                  className="w-full h-full object-contain"
                />
              ) : (
                <QrCode className="w-10 h-10 text-stone-400" />
              )}
            </div>

            <div className="flex-1 text-center sm:text-left space-y-2.5">
              <p className="text-sm font-medium text-stone-900">Mã QR đặt bàn &amp; lễ tân</p>
              <p className="text-xs text-stone-600 leading-relaxed">
                Khách quét mã sẽ mở ngay catalog ở chế độ toàn màn hình trên điện thoại, chỉ được xem và phóng to.
              </p>
              <div className="flex flex-wrap items-center justify-center sm:justify-start gap-2 pt-1">
                <button
                  type="button"
                  onClick={handleDownloadQr}
                  disabled={!qrDataUrl}
                  className="min-h-[40px] px-3.5 py-2 rounded-lg border border-stone-300 bg-white hover:bg-stone-50 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Tải mã QR</span>
                </button>
                <a
                  href={`/view/${encodeURIComponent(catalog.id)}`}
                  target="_blank"
                  rel="noreferrer"
                  className="min-h-[40px] px-3.5 py-2 rounded-lg border border-stone-300 bg-white hover:bg-stone-50 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>Xem thử</span>
                </a>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
