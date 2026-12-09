import React, {useEffect, useRef, useState} from 'react';
import {
  Check,
  FileUp,
  KeyRound,
  LogOut,
  Plus,
  RefreshCw,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {AdminStatus, CatalogMeta, SpreadMode} from '../types';

interface AdminDrawerProps {
  open: boolean;
  onClose: () => void;
  adminToken: string | null;
  onAuthToken: (token: string | null) => void;
  catalogs: CatalogMeta[];
  activeCatalogId: string;
  selectedCatalogId: string;
  onSelectCatalog: (id: string) => void;
  onRefreshCatalogs: (preferredId?: string) => Promise<void>;
}

function formatFileSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '—';
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const AdminDrawer: React.FC<AdminDrawerProps> = ({
  open,
  onClose,
  adminToken,
  onAuthToken,
  catalogs,
  activeCatalogId,
  selectedCatalogId,
  onSelectCatalog,
  onRefreshCatalogs,
}) => {
  const [status, setStatus] = useState<AdminStatus | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(false);

  // Auth form
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [authSubmitting, setAuthSubmitting] = useState(false);

  // Active editing state
  const currentCatalog =
    catalogs.find((c) => c.id === selectedCatalogId) ?? catalogs[0] ?? null;

  const [editTitle, setEditTitle] = useState('');
  const [editVenue, setEditVenue] = useState('');
  const [editCategory, setEditCategory] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editSpreadMode, setEditSpreadMode] = useState<SpreadMode>('auto');

  const [replaceFile, setReplaceFile] = useState<File | null>(null);
  const replaceInputRef = useRef<HTMLInputElement | null>(null);

  // Create new catalog form
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newVenue, setNewVenue] = useState('');
  const [newCategory, setNewCategory] = useState('Thực đơn nhà hàng');
  const [newDescription, setNewDescription] = useState('');
  const [newSpreadMode, setNewSpreadMode] = useState<SpreadMode>('auto');
  const [newSetActive, setNewSetActive] = useState(true);
  const [newFile, setNewFile] = useState<File | null>(null);
  const newFileInputRef = useRef<HTMLInputElement | null>(null);

  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [feedback, setFeedback] = useState<{type: 'success' | 'error'; text: string} | null>(
    null,
  );

  // Sync metadata form fields when selected catalog changes
  useEffect(() => {
    if (!currentCatalog) return;
    setEditTitle(currentCatalog.title);
    setEditVenue(currentCatalog.venue);
    setEditCategory(currentCatalog.category);
    setEditDescription(currentCatalog.description);
    setEditSpreadMode(currentCatalog.spreadMode);
    setReplaceFile(null);
  }, [currentCatalog]);

  // Check admin configuration status when drawer opens
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoadingStatus(true);
    setAuthError(null);
    fetch('/api/admin/status', {
      headers: adminToken ? {Authorization: `Bearer ${adminToken}`} : undefined,
    })
      .then((res) => res.json())
      .then((data: AdminStatus) => {
        if (cancelled) return;
        setStatus(data);
        if (adminToken && !data.authenticated) {
          onAuthToken(null);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setStatus({configuredViaEnv: false, claimed: false, authenticated: false});
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingStatus(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, adminToken, onAuthToken]);

  if (!open) return null;

  const isNeedsClaim =
    status !== null && !status.configuredViaEnv && !status.claimed;
  const isAuthenticated = Boolean(adminToken && status?.authenticated);

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);

    if (isNeedsClaim) {
      if (password.length < 6) {
        setAuthError('Mật khẩu quản trị cần tối thiểu 6 ký tự.');
        return;
      }
      if (password !== confirmPassword) {
        setAuthError('Mật khẩu xác nhận chưa trùng khớp.');
        return;
      }
    }

    setAuthSubmitting(true);
    try {
      const endpoint = isNeedsClaim ? '/api/admin/claim' : '/api/admin/login';
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({password}),
      });
      const data = (await res.json()) as {token?: string; error?: string};
      if (!res.ok || !data.token) {
        setAuthError(data.error || 'Không thể đăng nhập quản trị.');
        return;
      }
      onAuthToken(data.token);
      setStatus((prev) =>
        prev ? {...prev, claimed: true, authenticated: true} : prev,
      );
      setPassword('');
      setConfirmPassword('');
    } catch {
      setAuthError('Lỗi kết nối máy chủ. Vui lòng thử lại.');
    } finally {
      setAuthSubmitting(false);
    }
  };

  const parseErrorResponse = async (res: Response, fallback: string): Promise<string> => {
    try {
      const text = await res.text();
      if (!text) return `${fallback} (HTTP ${res.status})`;
      const parsed = JSON.parse(text) as {error?: string};
      return parsed.error || `${fallback} (HTTP ${res.status})`;
    } catch {
      return `${fallback} (HTTP ${res.status})`;
    }
  };

  const uploadPdfChunked = async (
    file: File,
    commitPayload: Record<string, unknown>,
  ): Promise<{ok: boolean; catalog?: CatalogMeta; error?: string; unauthorized?: boolean}> => {
    const CHUNK_SIZE = 4 * 1024 * 1024; // 4MB chunks stay safely below Cloud Run 32MB request limit
    const totalChunks = Math.max(1, Math.ceil(file.size / CHUNK_SIZE));

    setUploadProgress(0);
    setBusyMessage(`Đang khởi tạo tải lên ${file.name} (${formatFileSize(file.size)})…`);

    const initRes = await fetch('/api/uploads/init', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        filename: file.name,
        totalSize: file.size,
        totalChunks,
      }),
    });

    if (!initRes.ok) {
      return {
        ok: false,
        unauthorized: initRes.status === 401,
        error: await parseErrorResponse(initRes, 'Không thể bắt đầu tải lên PDF'),
      };
    }

    const {uploadId} = (await initRes.json()) as {uploadId: string};

    for (let index = 0; index < totalChunks; index++) {
      const start = index * CHUNK_SIZE;
      const end = Math.min(file.size, start + CHUNK_SIZE);
      const chunkBlob = file.slice(start, end);

      const pct = Math.round(((index + 0.2) / totalChunks) * 92);
      setUploadProgress(pct);
      setBusyMessage(
        `Đang tải lên (${formatFileSize(end)} / ${formatFileSize(file.size)})…`,
      );

      let chunkRes = await fetch(`/api/uploads/${uploadId}/chunk?index=${index}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          Authorization: `Bearer ${adminToken}`,
        },
        body: chunkBlob,
      });

      // Retry once on transient connection hiccup
      if (!chunkRes.ok && chunkRes.status >= 500) {
        chunkRes = await fetch(`/api/uploads/${uploadId}/chunk?index=${index}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            Authorization: `Bearer ${adminToken}`,
          },
          body: chunkBlob,
        });
      }

      if (!chunkRes.ok) {
        return {
          ok: false,
          unauthorized: chunkRes.status === 401,
          error: await parseErrorResponse(chunkRes, 'Tải lên phần dữ liệu PDF thất bại'),
        };
      }

      setUploadProgress(Math.round(((index + 1) / totalChunks) * 95));
    }

    setUploadProgress(98);
    setBusyMessage('Đang hoàn tất lưu tệp PDF trên máy chủ…');

    const commitRes = await fetch(`/api/uploads/${uploadId}/commit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify(commitPayload),
    });

    if (!commitRes.ok) {
      return {
        ok: false,
        unauthorized: commitRes.status === 401,
        error: await parseErrorResponse(commitRes, 'Không thể hoàn tất cập nhật PDF'),
      };
    }

    const data = (await commitRes.json()) as {catalog?: CatalogMeta};
    setUploadProgress(100);
    return {ok: true, catalog: data.catalog};
  };

  const handleReplacePdfAndSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentCatalog || !adminToken) return;
    setFeedback(null);

    if (replaceFile) {
      try {
        const result = await uploadPdfChunked(replaceFile, {
          mode: 'replace',
          catalogId: currentCatalog.id,
          title: editTitle,
          venue: editVenue,
          category: editCategory,
          description: editDescription,
          spreadMode: editSpreadMode,
        });
        if (!result.ok) {
          if (result.unauthorized) onAuthToken(null);
          setFeedback({
            type: 'error',
            text: result.error || 'Cập nhật tệp PDF thất bại.',
          });
          return;
        }
        setReplaceFile(null);
        await onRefreshCatalogs(currentCatalog.id);
        setFeedback({
          type: 'success',
          text: 'Đã cập nhật tệp PDF và thông tin catalog thành công.',
        });
      } catch {
        setFeedback({type: 'error', text: 'Lỗi kết nối khi tải lên tệp PDF.'});
      } finally {
        setBusyMessage(null);
        setUploadProgress(null);
      }
      return;
    }

    // Update metadata only
    setBusyMessage('Đang lưu thay đổi…');
    try {
      const res = await fetch(`/api/catalogs/${currentCatalog.id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          title: editTitle,
          venue: editVenue,
          category: editCategory,
          description: editDescription,
          spreadMode: editSpreadMode,
        }),
      });
      const data = (await res.json()) as {error?: string};
      if (!res.ok) {
        if (res.status === 401) onAuthToken(null);
        setFeedback({type: 'error', text: data.error || 'Không thể lưu thông tin.'});
        return;
      }
      await onRefreshCatalogs(currentCatalog.id);
      setFeedback({type: 'success', text: 'Đã lưu thông tin catalog.'});
    } catch {
      setFeedback({type: 'error', text: 'Lỗi kết nối máy chủ.'});
    } finally {
      setBusyMessage(null);
    }
  };

  const handleSetActive = async (id: string) => {
    if (!adminToken) return;
    setBusyMessage('Đang đặt làm ấn phẩm mặc định…');
    setFeedback(null);
    try {
      const res = await fetch(`/api/catalogs/${id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({setActive: true}),
      });
      if (!res.ok) {
        if (res.status === 401) onAuthToken(null);
        setFeedback({type: 'error', text: 'Không thể cập nhật ấn phẩm mặc định.'});
        return;
      }
      await onRefreshCatalogs(id);
      onSelectCatalog(id);
      setFeedback({type: 'success', text: 'Đã chuyển ấn phẩm mặc định cho khách xem.'});
    } catch {
      setFeedback({type: 'error', text: 'Lỗi kết nối máy chủ.'});
    } finally {
      setBusyMessage(null);
    }
  };

  const handleCreateCatalog = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adminToken || !newFile) return;
    setFeedback(null);

    try {
      const result = await uploadPdfChunked(newFile, {
        mode: 'create',
        title: newTitle || 'Catalog Mới',
        venue: newVenue || 'Khách sạn & Nhà hàng',
        category: newCategory || 'Thực đơn',
        description: newDescription,
        spreadMode: newSpreadMode,
        setActive: newSetActive,
      });

      if (!result.ok || !result.catalog) {
        if (result.unauthorized) onAuthToken(null);
        setFeedback({
          type: 'error',
          text: result.error || 'Không thể tạo catalog mới.',
        });
        return;
      }
      setNewTitle('');
      setNewVenue('');
      setNewDescription('');
      setNewFile(null);
      setShowCreateForm(false);
      await onRefreshCatalogs(result.catalog.id);
      onSelectCatalog(result.catalog.id);
      setFeedback({type: 'success', text: 'Đã thêm catalog mới thành công.'});
    } catch {
      setFeedback({type: 'error', text: 'Lỗi kết nối khi tải lên tệp PDF.'});
    } finally {
      setBusyMessage(null);
      setUploadProgress(null);
    }
  };

  const handleDeleteCatalog = async (id: string) => {
    if (!adminToken || catalogs.length <= 1) return;
    setBusyMessage('Đang xóa catalog…');
    setFeedback(null);
    try {
      const res = await fetch(`/api/catalogs/${id}`, {
        method: 'DELETE',
        headers: {Authorization: `Bearer ${adminToken}`},
      });
      const data = (await res.json()) as {
        activeCatalogId?: string;
        error?: string;
      };
      if (!res.ok) {
        if (res.status === 401) onAuthToken(null);
        setFeedback({type: 'error', text: data.error || 'Không thể xóa catalog.'});
        return;
      }
      await onRefreshCatalogs(data.activeCatalogId);
      if (data.activeCatalogId) onSelectCatalog(data.activeCatalogId);
      setFeedback({type: 'success', text: 'Đã xóa catalog.'});
    } catch {
      setFeedback({type: 'error', text: 'Lỗi kết nối máy chủ.'});
    } finally {
      setBusyMessage(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div
        className="fixed inset-0 bg-black/50 backdrop-blur-xs"
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        aria-label="Quản trị Catalog PDF"
        className="relative z-10 w-full max-w-lg bg-[#FAF7F2] text-[#1C1817] h-full flex flex-col border-l border-stone-200 shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-4 px-6 py-4 border-b border-stone-200">
          <div>
            <h2 className="font-editorial text-2xl font-semibold">Quản trị ấn phẩm</h2>
            <p className="text-xs text-stone-500 mt-0.5">
              Cập nhật file PDF catalog, thực đơn &amp; thiết lập hiển thị
            </p>
          </div>
          <div className="flex items-center gap-1">
            {isAuthenticated && (
              <button
                type="button"
                onClick={() => {
                  onAuthToken(null);
                  setStatus((prev) => (prev ? {...prev, authenticated: false} : prev));
                }}
                title="Đăng xuất quản trị"
                className="min-h-[44px] px-3 flex items-center gap-1.5 rounded-lg text-xs font-medium text-stone-600 hover:bg-stone-200/60 cursor-pointer"
              >
                <LogOut className="w-4 h-4" />
                <span className="hidden sm:inline">Đăng xuất</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Đóng bảng quản trị"
              className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-lg hover:bg-stone-200/60 cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-6 custom-scrollbar">
          {loadingStatus ? (
            <div className="py-12 flex flex-col items-center gap-3 text-stone-500">
              <div className="w-7 h-7 rounded-full border-2 border-stone-300 border-t-[#7B3D52] animate-spin" />
              <span className="text-sm">Đang kiểm tra phiên quản trị…</span>
            </div>
          ) : !isAuthenticated ? (
            <form onSubmit={handleAuthSubmit} className="space-y-5 max-w-sm mx-auto pt-4">
              <div className="w-12 h-12 rounded-2xl bg-[#7B3D52]/10 text-[#7B3D52] flex items-center justify-center">
                <KeyRound className="w-6 h-6" />
              </div>

              <div>
                <h3 className="font-editorial text-2xl font-semibold">
                  {isNeedsClaim
                    ? 'Thiết lập mật khẩu quản trị lần đầu'
                    : 'Đăng nhập quyền quản trị'}
                </h3>
                <p className="text-sm text-stone-600 mt-1.5 leading-relaxed">
                  {isNeedsClaim
                    ? 'Tạo mật khẩu quản trị để bảo vệ quyền tải lên và thay thế tệp PDF catalog trên máy chủ.'
                    : 'Nhập mật khẩu quản trị để cập nhật tệp PDF và quản lý các thực đơn đang chia sẻ.'}
                </p>
              </div>

              {authError && (
                <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
                  {authError}
                </div>
              )}

              <div>
                <label
                  htmlFor="admin-password"
                  className="block text-xs font-medium text-stone-700 mb-1.5"
                >
                  Mật khẩu quản trị
                </label>
                <input
                  id="admin-password"
                  type="password"
                  required
                  minLength={isNeedsClaim ? 6 : 1}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full h-11 px-3.5 rounded-xl border border-stone-300 bg-white text-sm focus:outline-none focus:border-[#7B3D52]"
                />
              </div>

              {isNeedsClaim && (
                <div>
                  <label
                    htmlFor="admin-password-confirm"
                    className="block text-xs font-medium text-stone-700 mb-1.5"
                  >
                    Xác nhận mật khẩu
                  </label>
                  <input
                    id="admin-password-confirm"
                    type="password"
                    required
                    minLength={6}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Nhập lại mật khẩu"
                    className="w-full h-11 px-3.5 rounded-xl border border-stone-300 bg-white text-sm focus:outline-none focus:border-[#7B3D52]"
                  />
                </div>
              )}

              <button
                type="submit"
                disabled={authSubmitting}
                className="w-full h-11 rounded-xl bg-[#7B3D52] hover:bg-[#663043] disabled:opacity-60 text-white text-sm font-medium transition-colors cursor-pointer"
              >
                {authSubmitting
                  ? 'Đang xác thực…'
                  : isNeedsClaim
                    ? 'Thiết lập & Vào quản trị'
                    : 'Đăng nhập quản trị'}
              </button>
            </form>
          ) : (
            <div className="space-y-7">
              {feedback && (
                <div
                  className={`rounded-xl px-4 py-3 text-sm border ${
                    feedback.type === 'success'
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                      : 'bg-red-50 border-red-200 text-red-800'
                  }`}
                >
                  {feedback.text}
                </div>
              )}

              {busyMessage && (
                <div className="rounded-xl border border-stone-200 bg-white px-4 py-3 text-sm text-stone-700 space-y-2">
                  <div className="flex items-center justify-between gap-2.5">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <RefreshCw className="w-4 h-4 animate-spin text-[#7B3D52] shrink-0" />
                      <span className="truncate">{busyMessage}</span>
                    </div>
                    {uploadProgress !== null && (
                      <span className="text-xs font-semibold tabular-nums text-[#7B3D52] shrink-0">
                        {uploadProgress}%
                      </span>
                    )}
                  </div>
                  {uploadProgress !== null && (
                    <div className="w-full h-1.5 rounded-full bg-stone-200 overflow-hidden">
                      <div
                        className="h-full bg-[#7B3D52] transition-all duration-150"
                        style={{width: `${uploadProgress}%`}}
                      />
                    </div>
                  )}
                </div>
              )}

              {/* Section 1: Replace PDF & Edit Current Catalog */}
              {currentCatalog && (
                <form onSubmit={handleReplacePdfAndSave} className="space-y-4">
                  <div className="flex items-center justify-between">
                    <h3 className="font-editorial text-xl font-semibold">
                      Cập nhật catalog đang xem
                    </h3>
                    <span className="text-xs text-stone-500 tabular-nums">
                      {formatFileSize(currentCatalog.fileSize)}
                    </span>
                  </div>

                  {/* PDF Drop / Picker */}
                  <div>
                    <input
                      ref={replaceInputRef}
                      type="file"
                      accept="application/pdf,.pdf"
                      className="hidden"
                      onChange={(e) => {
                        const file = e.target.files?.[0] || null;
                        setReplaceFile(file);
                      }}
                    />
                    <button
                      type="button"
                      onClick={() => replaceInputRef.current?.click()}
                      className="w-full rounded-xl border border-dashed border-stone-300 hover:border-[#7B3D52] bg-white p-4 text-left transition-colors cursor-pointer flex items-center gap-3.5"
                    >
                      <div className="w-10 h-10 rounded-lg bg-[#7B3D52]/10 text-[#7B3D52] flex items-center justify-center shrink-0">
                        <FileUp className="w-5 h-5" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-stone-900 truncate">
                          {replaceFile
                            ? `Đã chọn: ${replaceFile.name}`
                            : 'Chọn file PDF mới để thay thế'}
                        </p>
                        <p className="text-xs text-stone-500 truncate mt-0.5">
                          {replaceFile
                            ? `Dung lượng ${formatFileSize(replaceFile.size)} · Tối đa 200 MB`
                            : `File hiện tại: ${currentCatalog.originalFilename}`}
                        </p>
                      </div>
                    </button>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-stone-600 mb-1">
                        Tên catalog / thực đơn
                      </label>
                      <input
                        type="text"
                        required
                        value={editTitle}
                        onChange={(e) => setEditTitle(e.target.value)}
                        className="w-full h-10 px-3 rounded-lg border border-stone-300 bg-white text-sm focus:outline-none focus:border-[#7B3D52]"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-stone-600 mb-1">
                        Thương hiệu / Nhà hàng
                      </label>
                      <input
                        type="text"
                        value={editVenue}
                        onChange={(e) => setEditVenue(e.target.value)}
                        className="w-full h-10 px-3 rounded-lg border border-stone-300 bg-white text-sm focus:outline-none focus:border-[#7B3D52]"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-stone-600 mb-1">
                        Phân loại
                      </label>
                      <input
                        type="text"
                        value={editCategory}
                        onChange={(e) => setEditCategory(e.target.value)}
                        className="w-full h-10 px-3 rounded-lg border border-stone-300 bg-white text-sm focus:outline-none focus:border-[#7B3D52]"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-stone-600 mb-1">
                        Kiểu lật trang mặc định
                      </label>
                      <select
                        value={editSpreadMode}
                        onChange={(e) => setEditSpreadMode(e.target.value as SpreadMode)}
                        className="w-full h-10 px-3 rounded-lg border border-stone-300 bg-white text-sm focus:outline-none focus:border-[#7B3D52]"
                      >
                        <option value="auto">Tự động theo khổ giấy PDF</option>
                        <option value="single">Luôn hiển thị 1 trang</option>
                        <option value="spread">Luôn mở 2 trang (trên máy tính)</option>
                      </select>
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-stone-600 mb-1">
                      Mô tả ngắn
                    </label>
                    <textarea
                      rows={2}
                      value={editDescription}
                      onChange={(e) => setEditDescription(e.target.value)}
                      className="w-full p-3 rounded-lg border border-stone-300 bg-white text-sm focus:outline-none focus:border-[#7B3D52]"
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={Boolean(busyMessage)}
                    className="w-full h-11 rounded-xl bg-[#7B3D52] hover:bg-[#663043] disabled:opacity-60 text-white text-sm font-medium inline-flex items-center justify-center gap-2 transition-colors cursor-pointer"
                  >
                    <Upload className="w-4 h-4" />
                    <span>
                      {replaceFile ? 'Tải lên PDF mới & Lưu thay đổi' : 'Lưu thông tin catalog'}
                    </span>
                  </button>
                </form>
              )}

              {/* Section 2: Catalog Library & Add New */}
              <div className="pt-6 border-t border-stone-200 space-y-4">
                <div className="flex items-center justify-between">
                  <h3 className="font-editorial text-xl font-semibold">
                    Danh sách ấn phẩm ({catalogs.length})
                  </h3>
                  <button
                    type="button"
                    onClick={() => setShowCreateForm((v) => !v)}
                    className="min-h-[38px] px-3 py-1.5 rounded-lg border border-stone-300 bg-white hover:bg-stone-50 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>{showCreateForm ? 'Đóng' : 'Thêm PDF mới'}</span>
                  </button>
                </div>

                {showCreateForm && (
                  <form
                    onSubmit={handleCreateCatalog}
                    className="rounded-xl border border-stone-200 bg-white p-4 space-y-3"
                  >
                    <p className="text-sm font-semibold text-stone-900">
                      Tạo menu / catalog mới
                    </p>
                    <input
                      ref={newFileInputRef}
                      type="file"
                      accept="application/pdf,.pdf"
                      className="hidden"
                      onChange={(e) => setNewFile(e.target.files?.[0] || null)}
                    />
                    <button
                      type="button"
                      onClick={() => newFileInputRef.current?.click()}
                      className="w-full rounded-lg border border-dashed border-stone-300 hover:border-[#7B3D52] p-3 text-left text-xs cursor-pointer flex items-center gap-2.5"
                    >
                      <FileUp className="w-4 h-4 text-[#7B3D52] shrink-0" />
                      <span className="truncate font-medium">
                        {newFile
                          ? `${newFile.name} (${formatFileSize(newFile.size)})`
                          : 'Chọn file PDF từ thiết bị *'}
                      </span>
                    </button>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <input
                        type="text"
                        required
                        placeholder="Tên menu / catalog *"
                        value={newTitle}
                        onChange={(e) => setNewTitle(e.target.value)}
                        className="h-10 px-3 rounded-lg border border-stone-300 text-sm focus:outline-none focus:border-[#7B3D52]"
                      />
                      <input
                        type="text"
                        placeholder="Tên khách sạn / nhà hàng"
                        value={newVenue}
                        onChange={(e) => setNewVenue(e.target.value)}
                        className="h-10 px-3 rounded-lg border border-stone-300 text-sm focus:outline-none focus:border-[#7B3D52]"
                      />
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <input
                        type="text"
                        placeholder="Phân loại (vd: Thực đơn tối)"
                        value={newCategory}
                        onChange={(e) => setNewCategory(e.target.value)}
                        className="h-10 px-3 rounded-lg border border-stone-300 text-sm focus:outline-none focus:border-[#7B3D52]"
                      />
                      <select
                        value={newSpreadMode}
                        onChange={(e) => setNewSpreadMode(e.target.value as SpreadMode)}
                        className="h-10 px-3 rounded-lg border border-stone-300 text-sm focus:outline-none focus:border-[#7B3D52]"
                      >
                        <option value="auto">Tự động theo khổ PDF</option>
                        <option value="single">1 trang</option>
                        <option value="spread">2 trang sách</option>
                      </select>
                    </div>

                    <label className="flex items-center gap-2 text-xs text-stone-700 cursor-pointer pt-1">
                      <input
                        type="checkbox"
                        checked={newSetActive}
                        onChange={(e) => setNewSetActive(e.target.checked)}
                        className="accent-[#7B3D52]"
                      />
                      <span>Đặt làm ấn phẩm mặc định khi khách mở trang</span>
                    </label>

                    <button
                      type="submit"
                      disabled={!newFile || Boolean(busyMessage)}
                      className="w-full h-10 rounded-lg bg-[#1C1817] hover:bg-stone-800 disabled:opacity-45 text-white text-xs font-medium cursor-pointer"
                    >
                      Tạo &amp; tải lên PDF
                    </button>
                  </form>
                )}

                <div className="divide-y divide-stone-200 rounded-xl border border-stone-200 bg-white overflow-hidden">
                  {catalogs.map((item) => {
                    const isDefault = item.id === activeCatalogId;
                    const isViewing = item.id === selectedCatalogId;
                    return (
                      <div
                        key={item.id}
                        className={`p-3.5 flex items-center justify-between gap-3 ${
                          isViewing ? 'bg-[#7B3D52]/[0.04]' : ''
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => onSelectCatalog(item.id)}
                          className="min-w-0 flex-1 text-left cursor-pointer"
                        >
                          <p className="text-sm font-medium text-stone-900 truncate">
                            {item.title}
                          </p>
                          <p className="text-xs text-stone-500 truncate mt-0.5">
                            {item.venue} · {formatFileSize(item.fileSize)}
                            {isDefault ? ' · Mặc định' : ''}
                          </p>
                        </button>

                        <div className="flex items-center gap-1 shrink-0">
                          {!isDefault && (
                            <button
                              type="button"
                              onClick={() => handleSetActive(item.id)}
                              title="Đặt làm mặc định"
                              className="min-h-[36px] px-2.5 rounded-lg border border-stone-200 hover:bg-stone-100 text-xs font-medium cursor-pointer"
                            >
                              Chọn chính
                            </button>
                          )}
                          {isDefault && (
                            <span className="min-h-[36px] px-2.5 inline-flex items-center gap-1 text-xs font-medium text-[#7B3D52]">
                              <Check className="w-3.5 h-3.5" />
                              Chính
                            </span>
                          )}
                          {catalogs.length > 1 && (
                            <button
                              type="button"
                              onClick={() => handleDeleteCatalog(item.id)}
                              aria-label={`Xóa ${item.title}`}
                              className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg text-stone-500 hover:text-red-700 hover:bg-red-50 cursor-pointer"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>
      </aside>
    </div>
  );
};
