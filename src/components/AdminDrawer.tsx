import React, {useCallback, useEffect, useState} from 'react';
import {AnimatePresence, motion, MotionConfig} from 'motion/react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Copy,
  Database,
  ExternalLink,
  KeyRound,
  Link2,
  LogOut,
  Plus,
  Presentation,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import type {AdminStatus, CatalogMeta, SpreadMode} from '../types';

interface AdminDrawerProps {
  open: boolean;
  onClose: () => void;
  adminToken: string | null;
  onAuthSuccess: (token: string) => void;
  onLogout: () => void;
  catalogs: CatalogMeta[];
  activeCatalogId: string;
  selectedCatalogId: string;
  persistenceMode?: 'postgres' | 'disk' | 'local';
  onSelectCatalog: (id: string) => void;
  onRefreshCatalogs: (preferredId?: string) => Promise<void>;
}

interface PendingConfirm {
  title: string;
  description: string;
  confirmLabel: string;
  onConfirm: () => Promise<void>;
}

function extractPresentationId(rawInput: string): string | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/docs\.google\.com\/presentation\/d\/([a-zA-Z0-9_-]{10,})/i);
  if (match && match[1] !== 'e') {
    return match[1];
  }
  if (/^[a-zA-Z0-9_-]{20,160}$/.test(trimmed)) {
    return trimmed;
  }
  return null;
}

export const AdminDrawer: React.FC<AdminDrawerProps> = ({
  open,
  onClose,
  adminToken,
  onAuthSuccess,
  onLogout,
  catalogs,
  activeCatalogId,
  selectedCatalogId,
  persistenceMode = 'local',
  onSelectCatalog,
  onRefreshCatalogs,
}) => {
  const [adminStatus, setAdminStatus] = useState<AdminStatus | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(false);

  // Auth form state
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [authSubmitting, setAuthSubmitting] = useState(false);

  // Change password state
  const [showChangePassword, setShowChangePassword] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [changingPassword, setChangingPassword] = useState(false);

  const currentCatalog =
    catalogs.find((c) => c.id === selectedCatalogId) ?? catalogs[0] ?? null;

  // Edit / Sync current catalog form
  const [slidesInput, setSlidesInput] = useState('');
  const [editTitle, setEditTitle] = useState('');
  const [editVenue, setEditVenue] = useState('');
  const [editCategory, setEditCategory] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editSpreadMode, setEditSpreadMode] = useState<SpreadMode>('auto');

  // Create new catalog from Google Slides
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [newSlidesInput, setNewSlidesInput] = useState('');
  const [newTitle, setNewTitle] = useState('');
  const [newVenue, setNewVenue] = useState('Merci Wedding & Event Decor');
  const [newCategory, setNewCategory] = useState('Catalog Dịch Vụ');
  const [newDescription, setNewDescription] = useState('');
  const [newSpreadMode, setNewSpreadMode] = useState<SpreadMode>('auto');

  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
  const [showRenderGuide, setShowRenderGuide] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const handleCopyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 2000);
    } catch {
      setFeedback({type: 'error', text: 'Trình duyệt không hỗ trợ sao chép tự động.'});
    }
  };

  const fetchAdminStatus = useCallback(async () => {
    setLoadingStatus(true);
    try {
      const headers: HeadersInit = {};
      if (adminToken) {
        headers.Authorization = `Bearer ${adminToken}`;
      }
      const res = await fetch('/api/admin/status', {headers, cache: 'no-store'});
      const data = (await res.json()) as AdminStatus;
      setAdminStatus(data);
      if (adminToken && !data.authenticated) {
        onLogout();
      }
    } catch {
      setAdminStatus(null);
    } finally {
      setLoadingStatus(false);
    }
  }, [adminToken, onLogout]);

  useEffect(() => {
    if (!open) return;
    void fetchAdminStatus();
  }, [open, fetchAdminStatus]);

  useEffect(() => {
    if (!currentCatalog) return;
    setEditTitle(currentCatalog.title);
    setEditVenue(currentCatalog.venue);
    setEditCategory(currentCatalog.category);
    setEditDescription(currentCatalog.description);
    setEditSpreadMode(currentCatalog.spreadMode);
    setSlidesInput(currentCatalog.googleSlidesUrl || '');
  }, [currentCatalog]);

  const isAuthenticated = Boolean(adminToken && adminStatus?.authenticated);
  const isFirstRunSetup = Boolean(
    adminStatus && !adminStatus.configuredViaEnv && !adminStatus.claimed,
  );

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);

    const cleanUser = username.trim();
    if (!cleanUser) {
      setAuthError('Vui lòng nhập tên đăng nhập.');
      return;
    }

    if (isFirstRunSetup) {
      if (password.length < 6) {
        setAuthError('Mật khẩu quản trị cần ít nhất 6 ký tự.');
        return;
      }
      if (password !== confirmPassword) {
        setAuthError('Mật khẩu xác nhận chưa trùng khớp.');
        return;
      }
    } else if (!password) {
      setAuthError('Vui lòng nhập mật khẩu quản trị.');
      return;
    }

    setAuthSubmitting(true);
    try {
      const endpoint = isFirstRunSetup ? '/api/admin/claim' : '/api/admin/login';
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({username: cleanUser, password}),
      });
      const json = (await res.json().catch(() => ({}))) as {
        token?: string;
        error?: string;
      };
      if (!res.ok || !json.token) {
        setAuthError(json.error || 'Đăng nhập chưa thành công.');
        return;
      }
      setPassword('');
      setConfirmPassword('');
      onAuthSuccess(json.token);
      setFeedback(null);
    } catch {
      setAuthError('Không thể kết nối máy chủ.');
    } finally {
      setAuthSubmitting(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adminToken) return;
    setFeedback(null);

    if (newPassword.length < 6) {
      setFeedback({type: 'error', text: 'Mật khẩu mới cần có ít nhất 6 ký tự.'});
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setFeedback({type: 'error', text: 'Mật khẩu mới xác nhận chưa trùng khớp.'});
      return;
    }

    setChangingPassword(true);
    try {
      const res = await fetch('/api/admin/change-password', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({currentPassword, newPassword}),
      });
      const json = (await res.json().catch(() => ({}))) as {
        message?: string;
        error?: string;
      };
      if (!res.ok) {
        if (res.status === 401) {
          setFeedback({
            type: 'error',
            text: json.error || 'Mật khẩu hiện tại chưa chính xác.',
          });
        } else {
          setFeedback({
            type: 'error',
            text: json.error || 'Không thể đổi mật khẩu.',
          });
        }
        return;
      }
      setCurrentPassword('');
      setNewPassword('');
      setConfirmNewPassword('');
      setShowChangePassword(false);
      setFeedback({
        type: 'success',
        text: json.message || 'Đã đổi mật khẩu quản trị thành công.',
      });
    } catch {
      setFeedback({type: 'error', text: 'Lỗi kết nối khi đổi mật khẩu.'});
    } finally {
      setChangingPassword(false);
    }
  };

  const executeUpdateCurrentCatalog = async (replaceSlides: boolean) => {
    if (!currentCatalog || !adminToken) return;
    setFeedback(null);

    const trimmedInput = slidesInput.trim();
    const extractedId = trimmedInput ? extractPresentationId(trimmedInput) : null;
    if (trimmedInput && !extractedId) {
      setFeedback({
        type: 'error',
        text: 'Link Google Slides không hợp lệ. Vui lòng dán link dạng https://docs.google.com/presentation/d/.../edit',
      });
      return;
    }

    try {
      if (replaceSlides && trimmedInput && extractedId) {
        setBusyMessage('Đang tải trang trình chiếu từ link Google Slides…');
        const res = await fetch('/api/catalogs/slides', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify({
            mode: 'replace',
            catalogId: currentCatalog.id,
            googleSlidesUrl: trimmedInput,
            title: editTitle,
            venue: editVenue,
            category: editCategory,
            description: editDescription,
            spreadMode: editSpreadMode,
          }),
        });
        const json = (await res.json().catch(() => ({}))) as {
          activeCatalogId?: string;
          catalog?: CatalogMeta;
          error?: string;
        };
        if (!res.ok || !json.catalog) {
          if (res.status === 401) onLogout();
          throw new Error(json.error || 'Không thể đồng bộ Google Slides.');
        }

        await onRefreshCatalogs(json.catalog.id);
        onSelectCatalog(json.catalog.id);
        setFeedback({
          type: 'success',
          text: 'Đã cập nhật link Google Slides và đặt làm catalog mặc định!',
        });
        return;
      }

      setBusyMessage('Đang lưu thông tin catalog…');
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
          setActive: true,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        catalog?: CatalogMeta;
        error?: string;
      };
      if (!res.ok) {
        if (res.status === 401) onLogout();
        throw new Error(json.error || 'Không thể lưu thay đổi.');
      }
      await onRefreshCatalogs(currentCatalog.id);
      setFeedback({type: 'success', text: 'Đã lưu thông tin catalog.'});
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Lỗi khi cập nhật catalog.',
      });
    } finally {
      setBusyMessage(null);
    }
  };

  const handleSaveCurrentSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentCatalog) return;
    const trimmedInput = slidesInput.trim();
    const extractedId = trimmedInput ? extractPresentationId(trimmedInput) : null;
    if (trimmedInput && !extractedId) {
      setFeedback({
        type: 'error',
        text: 'Link Google Slides không hợp lệ. Vui lòng dán link dạng https://docs.google.com/presentation/d/.../edit',
      });
      return;
    }

    const willReplaceLink =
      Boolean(extractedId) &&
      (extractedId !== currentCatalog.presentationId ||
        currentCatalog.sourceType !== 'slides-public');

    if (willReplaceLink) {
      setPendingConfirm({
        title: 'Xác nhận cập nhật từ Google Slides',
        description: `Catalog "${editTitle || currentCatalog.title}" sẽ hiển thị nội dung từ đường dẫn Google Slides mới và tự động đặt làm mặc định.`,
        confirmLabel: 'Xác nhận cập nhật',
        onConfirm: () => executeUpdateCurrentCatalog(true),
      });
      return;
    }

    void executeUpdateCurrentCatalog(false);
  };

  const handleSyncExistingSlides = async () => {
    if (!currentCatalog || !adminToken || !currentCatalog.presentationId) return;
    setFeedback(null);
    setBusyMessage('Đang tải lại trang mới nhất từ Google Slides…');
    try {
      const res = await fetch(`/api/catalogs/${currentCatalog.id}/sync-slides`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
        },
      });
      const json = (await res.json().catch(() => ({}))) as {
        catalog?: CatalogMeta;
        error?: string;
      };
      if (!res.ok) {
        if (res.status === 401) onLogout();
        throw new Error(json.error || 'Không thể đồng bộ lại Google Slides.');
      }
      await onRefreshCatalogs(currentCatalog.id);
      setFeedback({
        type: 'success',
        text: 'Đã đồng bộ bản trình chiếu mới nhất từ Google Slides!',
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Lỗi đồng bộ Google Slides.',
      });
    } finally {
      setBusyMessage(null);
    }
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adminToken) return;
    setFeedback(null);

    const trimmedInput = newSlidesInput.trim();
    const presentationId = extractPresentationId(trimmedInput);
    if (!presentationId) {
      setFeedback({
        type: 'error',
        text: 'Link Google Slides không hợp lệ. Ví dụ: https://docs.google.com/presentation/d/1ABC.../edit',
      });
      return;
    }

    setBusyMessage('Đang kiểm tra và nhập dữ liệu từ Google Slides…');
    try {
      const res = await fetch('/api/catalogs/slides', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          mode: 'create',
          googleSlidesUrl: trimmedInput,
          title: newTitle.trim() || 'Catalog Google Slides',
          venue: newVenue.trim() || 'Merci Wedding & Event Decor',
          category: newCategory.trim() || 'Catalog Dịch Vụ',
          description: newDescription.trim(),
          spreadMode: newSpreadMode,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        catalog?: CatalogMeta;
        error?: string;
      };
      if (!res.ok || !json.catalog) {
        if (res.status === 401) onLogout();
        throw new Error(json.error || 'Không thể tạo catalog từ Google Slides.');
      }

      setNewSlidesInput('');
      setNewTitle('');
      setNewDescription('');
      setShowCreateForm(false);

      await onRefreshCatalogs(json.catalog.id);
      onSelectCatalog(json.catalog.id);
      setFeedback({
        type: 'success',
        text: 'Đã thêm Google Slides mới và đặt làm catalog mặc định!',
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Không thể tạo catalog mới.',
      });
    } finally {
      setBusyMessage(null);
    }
  };

  const handleSetActive = async (id: string) => {
    if (!adminToken) return;
    setBusyMessage('Đang đặt làm catalog mặc định…');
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
      const json = (await res.json().catch(() => ({}))) as {error?: string};
      if (!res.ok) {
        if (res.status === 401) onLogout();
        throw new Error(json.error || 'Không thể đặt làm mặc định.');
      }
      await onRefreshCatalogs(id);
      onSelectCatalog(id);
      setFeedback({type: 'success', text: 'Đã chuyển catalog mặc định.'});
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Lỗi cập nhật mặc định.',
      });
    } finally {
      setBusyMessage(null);
    }
  };

  const handleConfirmDelete = (item: CatalogMeta) => {
    if (!adminToken) return;
    setPendingConfirm({
      title: `Xóa catalog "${item.title}"?`,
      description: 'Thao tác này sẽ xóa catalog khỏi danh sách lưu trữ trên máy chủ.',
      confirmLabel: 'Xóa vĩnh viễn',
      onConfirm: async () => {
        setBusyMessage('Đang xóa catalog…');
        setFeedback(null);
        try {
          const res = await fetch(`/api/catalogs/${item.id}`, {
            method: 'DELETE',
            headers: {
              Authorization: `Bearer ${adminToken}`,
            },
          });
          const json = (await res.json().catch(() => ({}))) as {
            activeCatalogId?: string;
            error?: string;
          };
          if (!res.ok) {
            if (res.status === 401) onLogout();
            throw new Error(json.error || 'Không thể xóa catalog.');
          }
          await onRefreshCatalogs(json.activeCatalogId);
          if (json.activeCatalogId) {
            onSelectCatalog(json.activeCatalogId);
          }
          setFeedback({type: 'success', text: 'Đã xóa catalog.'});
        } catch (err) {
          setFeedback({
            type: 'error',
            text: err instanceof Error ? err.message : 'Lỗi xóa catalog.',
          });
        } finally {
          setBusyMessage(null);
        }
      },
    });
  };

  const activeSlidesLinkForEnv =
    currentCatalog?.googleSlidesUrl?.trim() ||
    slidesInput.trim() ||
    'https://docs.google.com/presentation/d/1TeWwAsjEBgoTY99BK9rad299kojPqDoYyvewokjga-w/edit?usp=sharing';

  const envBundleText = [
    `DEFAULT_SLIDES_URL=${activeSlidesLinkForEnv}`,
    `ADMIN_USERNAME=${adminStatus?.username || 'admin'}`,
    'ADMIN_PASSCODE=MatKhauQuanTriCuaBan',
  ].join('\n');

  const persistenceNotice =
    persistenceMode === 'postgres'
      ? 'Đã kết nối PostgreSQL — mọi thay đổi link Google Slides và tài khoản được bảo toàn tự động khi bạn deploy lại hoặc đồng bộ qua Render.'
      : persistenceMode === 'disk'
        ? 'Đang lưu trên ổ đĩa cố định (DATA_DIR) — dữ liệu giữ nguyên qua các lần redeploy.'
        : 'Đang lưu tạm cục bộ: Render Free sẽ xóa dữ liệu và tài khoản vừa tạo mỗi khi deploy lại.';

  return (
    <MotionConfig reducedMotion="user">
      <AnimatePresence>
        {open && (
          <div className="fixed inset-0 z-50 flex justify-end">
            <motion.div
              initial={{opacity: 0}}
              animate={{opacity: 1}}
              exit={{opacity: 0}}
              transition={{duration: 0.24, ease: 'easeOut'}}
              className="fixed inset-0 bg-black/50 backdrop-blur-xs"
              onClick={onClose}
              aria-hidden="true"
            />
            <motion.aside
              initial={{x: '100%'}}
              animate={{x: 0}}
              exit={{x: '100%'}}
              transition={{duration: 0.38, ease: [0.16, 1, 0.3, 1]}}
              aria-label="Quản trị catalog"
              className="relative z-10 w-full max-w-lg bg-[#FAF7F2] text-[#1C1817] h-full flex flex-col border-l border-stone-200 shadow-2xl"
            >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 px-6 py-4 border-b border-stone-200">
          <div className="min-w-0">
            <h2 className="font-editorial text-2xl font-semibold">Quản trị ấn phẩm</h2>
            <p className="text-xs text-stone-500 mt-0.5 truncate">
              {isAuthenticated
                ? `Tài khoản: ${adminStatus?.username || 'admin'} · Dán link Google Slides`
                : 'Đăng nhập để cập nhật link Google Trang trình chiếu'}
            </p>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {isAuthenticated && !adminStatus?.configuredViaEnv && (
              <button
                type="button"
                onClick={() => {
                  setShowChangePassword((v) => !v);
                  setFeedback(null);
                }}
                title="Đổi mật khẩu quản trị"
                className="min-h-[40px] px-2.5 flex items-center gap-1.5 rounded-lg text-xs font-medium text-stone-700 hover:bg-stone-200/60 cursor-pointer"
              >
                <KeyRound className="w-4 h-4 text-[#7B3D52]" />
                <span className="hidden sm:inline">Đổi mật khẩu</span>
              </button>
            )}
            {isAuthenticated && (
              <button
                type="button"
                onClick={() => {
                  onLogout();
                  setShowChangePassword(false);
                  setFeedback(null);
                  setPendingConfirm(null);
                }}
                title="Đăng xuất"
                className="min-h-[40px] px-2.5 flex items-center gap-1.5 rounded-lg text-xs font-medium text-stone-600 hover:bg-stone-200/60 cursor-pointer"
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
          {loadingStatus && !adminStatus ? (
            <div className="py-12 flex flex-col items-center gap-3 text-stone-500">
              <div className="w-7 h-7 rounded-full border-2 border-stone-300 border-t-[#7B3D52] animate-spin" />
              <p className="text-xs">Đang kiểm tra trạng thái quản trị…</p>
            </div>
          ) : !isAuthenticated ? (
            <form onSubmit={handleAuthSubmit} className="space-y-4 max-w-sm mx-auto pt-4">
              <div className="w-12 h-12 rounded-2xl bg-[#7B3D52]/10 text-[#7B3D52] flex items-center justify-center">
                <ShieldCheck className="w-6 h-6" />
              </div>

              <div>
                <h3 className="font-editorial text-2xl font-semibold">
                  {isFirstRunSetup
                    ? 'Thiết lập tài khoản quản trị'
                    : 'Đăng nhập quản trị'}
                </h3>
                <p className="text-sm text-stone-600 mt-1 leading-relaxed">
                  {isFirstRunSetup
                    ? 'Tạo tên đăng nhập và mật khẩu quản trị cho lần sử dụng đầu tiên.'
                    : 'Nhập tên đăng nhập và mật khẩu để dán link Google Slides và thay đổi nội dung catalog.'}
                </p>
              </div>

              {authError && (
                <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
                  {authError}
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-stone-700 mb-1">
                  Tên đăng nhập
                </label>
                <input
                  type="text"
                  required
                  autoComplete="username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="admin"
                  className="w-full h-11 px-3.5 rounded-xl border border-stone-300 bg-white text-sm focus:outline-none focus:border-[#7B3D52]"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-stone-700 mb-1">
                  Mật khẩu
                </label>
                <input
                  type="password"
                  required
                  autoComplete={isFirstRunSetup ? 'new-password' : 'current-password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Nhập mật khẩu…"
                  className="w-full h-11 px-3.5 rounded-xl border border-stone-300 bg-white text-sm focus:outline-none focus:border-[#7B3D52]"
                />
              </div>

              {isFirstRunSetup && (
                <div>
                  <label className="block text-xs font-medium text-stone-700 mb-1">
                    Nhập lại mật khẩu
                  </label>
                  <input
                    type="password"
                    required
                    autoComplete="new-password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Xác nhận mật khẩu…"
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
                  : isFirstRunSetup
                    ? 'Tạo tài khoản & Đăng nhập'
                    : 'Đăng nhập'}
              </button>
            </form>
          ) : (
            <div className="space-y-6">
              {pendingConfirm && (
                <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 space-y-3">
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
                    <div>
                      <p className="text-sm font-semibold text-stone-900">
                        {pendingConfirm.title}
                      </p>
                      <p className="text-xs text-stone-700 mt-1 leading-relaxed">
                        {pendingConfirm.description}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setPendingConfirm(null)}
                      className="min-h-[38px] px-3.5 rounded-lg border border-stone-300 bg-white text-xs font-medium text-stone-700 hover:bg-stone-50 cursor-pointer"
                    >
                      Hủy bỏ
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const action = pendingConfirm.onConfirm;
                        setPendingConfirm(null);
                        void action();
                      }}
                      className="min-h-[38px] px-4 rounded-lg bg-[#7B3D52] hover:bg-[#663043] text-white text-xs font-medium cursor-pointer"
                    >
                      {pendingConfirm.confirmLabel}
                    </button>
                  </div>
                </div>
              )}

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
                <div className="rounded-xl border border-stone-200 bg-white px-4 py-3 text-sm text-stone-700 flex items-center gap-2.5">
                  <RefreshCw className="w-4 h-4 animate-spin text-[#7B3D52] shrink-0" />
                  <span className="truncate">{busyMessage}</span>
                </div>
              )}

              {/* Change Password Form */}
              {showChangePassword && !adminStatus?.configuredViaEnv && (
                <form
                  onSubmit={handleChangePassword}
                  className="rounded-xl border border-stone-300 bg-white p-4 space-y-3"
                >
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-semibold text-stone-900">
                      Đổi mật khẩu quản trị
                    </h3>
                    <button
                      type="button"
                      onClick={() => setShowChangePassword(false)}
                      className="text-xs text-stone-500 hover:text-stone-800 cursor-pointer"
                    >
                      Đóng
                    </button>
                  </div>
                  <input
                    type="password"
                    required
                    placeholder="Mật khẩu hiện tại"
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                    className="w-full h-10 px-3 rounded-lg border border-stone-300 text-sm focus:outline-none focus:border-[#7B3D52]"
                  />
                  <input
                    type="password"
                    required
                    placeholder="Mật khẩu mới (tối thiểu 6 ký tự)"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    className="w-full h-10 px-3 rounded-lg border border-stone-300 text-sm focus:outline-none focus:border-[#7B3D52]"
                  />
                  <input
                    type="password"
                    required
                    placeholder="Nhập lại mật khẩu mới"
                    value={confirmNewPassword}
                    onChange={(e) => setConfirmNewPassword(e.target.value)}
                    className="w-full h-10 px-3 rounded-lg border border-stone-300 text-sm focus:outline-none focus:border-[#7B3D52]"
                  />
                  <button
                    type="submit"
                    disabled={changingPassword}
                    className="w-full h-10 rounded-lg bg-[#1C1817] hover:bg-stone-800 disabled:opacity-50 text-white text-xs font-medium cursor-pointer"
                  >
                    {changingPassword ? 'Đang lưu mật khẩu…' : 'Cập nhật mật khẩu mới'}
                  </button>
                </form>
              )}

              {/* Persistence Status Banner */}
              <div
                className={`rounded-xl border px-4 py-3 text-xs leading-relaxed ${
                  persistenceMode === 'local'
                    ? 'border-amber-200 bg-amber-50/80 text-amber-950'
                    : 'border-stone-200 bg-white/80 text-stone-600'
                }`}
              >
                <div className="flex items-start gap-3">
                  <Database
                    className={`w-4 h-4 shrink-0 mt-0.5 ${
                      persistenceMode === 'local' ? 'text-amber-700' : 'text-[#7B3D52]'
                    }`}
                  />
                  <div className="min-w-0 flex-1 space-y-2">
                    <p>{persistenceNotice}</p>

                    {persistenceMode === 'local' && (
                      <div>
                        <button
                          type="button"
                          onClick={() => setShowRenderGuide((prev) => !prev)}
                          className="inline-flex items-center gap-1 font-semibold text-[#7B3D52] hover:underline cursor-pointer"
                        >
                          <span>
                            {showRenderGuide
                              ? 'Ẩn hướng dẫn giữ dữ liệu trên Render'
                              : 'Xem 2 cách giữ dữ liệu & tài khoản vĩnh viễn trên Render'}
                          </span>
                          <ChevronDown
                            className={`w-3.5 h-3.5 transition-transform duration-200 ${
                              showRenderGuide ? 'rotate-180' : ''
                            }`}
                          />
                        </button>

                        {showRenderGuide && (
                          <div className="mt-3 space-y-3 rounded-lg border border-amber-200/80 bg-white p-3 text-[11px] text-stone-700">
                            <div>
                              <p className="font-semibold text-stone-900">
                                Cách 1 (Khuyên dùng — Lưu mọi sửa đổi trực tiếp trên web)
                              </p>
                              <p className="mt-0.5 text-stone-600">
                                Tạo PostgreSQL miễn phí trên Render hoặc Neon.tech, rồi dán chuỗi
                                kết nối vào mục <strong>Render → Environment → DATABASE_URL</strong>.
                              </p>
                            </div>

                            <div className="pt-2 border-t border-stone-100 space-y-2">
                              <div className="flex items-center justify-between gap-2">
                                <p className="font-semibold text-stone-900">
                                  Cách 2 (Không cần database — Ghim qua Environment)
                                </p>
                                <button
                                  type="button"
                                  onClick={() => void handleCopyText('bundle', envBundleText)}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded border border-stone-200 hover:bg-stone-50 text-[10px] font-medium text-stone-700 cursor-pointer shrink-0"
                                >
                                  {copiedKey === 'bundle' ? (
                                    <>
                                      <Check className="w-3 h-3 text-emerald-600" />
                                      <span>Đã chép</span>
                                    </>
                                  ) : (
                                    <>
                                      <Copy className="w-3 h-3" />
                                      <span>Chép tất cả</span>
                                    </>
                                  )}
                                </button>
                              </div>

                              <div className="space-y-1.5">
                                {[
                                  {
                                    key: 'DEFAULT_SLIDES_URL',
                                    value: activeSlidesLinkForEnv,
                                  },
                                  {
                                    key: 'ADMIN_USERNAME',
                                    value: adminStatus?.username || 'admin',
                                  },
                                  {
                                    key: 'ADMIN_PASSCODE',
                                    value: 'Nhập mật khẩu bạn muốn đặt tại đây',
                                    copyValue: '',
                                  },
                                ].map((row) => (
                                  <div
                                    key={row.key}
                                    className="flex items-center justify-between gap-2 rounded bg-stone-50 px-2.5 py-1.5 border border-stone-200/80"
                                  >
                                    <div className="min-w-0">
                                      <span className="font-mono font-semibold text-stone-900">
                                        {row.key}
                                      </span>
                                      <p className="font-mono text-[10px] text-stone-500 truncate">
                                        {row.value}
                                      </p>
                                    </div>
                                    {row.copyValue !== '' && (
                                      <button
                                        type="button"
                                        onClick={() => void handleCopyText(row.key, row.value)}
                                        aria-label={`Sao chép ${row.key}`}
                                        className="px-2 py-1 rounded border border-stone-200 bg-white hover:bg-stone-100 text-[10px] font-medium text-stone-700 shrink-0 cursor-pointer"
                                      >
                                        {copiedKey === row.key ? 'Đã chép' : 'Chép'}
                                      </button>
                                    )}
                                  </div>
                                ))}
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Section 1: Google Slides Share Link Input for Current Catalog */}
              {currentCatalog && (
                <form onSubmit={handleSaveCurrentSubmit} className="space-y-4">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="font-editorial text-xl font-semibold">
                      Link Google Slides hiện tại
                    </h3>
                    {currentCatalog.presentationId && (
                      <button
                        type="button"
                        disabled={Boolean(busyMessage)}
                        onClick={() => void handleSyncExistingSlides()}
                        className="min-h-[36px] px-3 rounded-lg border border-stone-300 bg-white hover:bg-stone-50 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <RefreshCw className="w-3.5 h-3.5 text-[#7B3D52]" />
                        <span>Đồng bộ lại</span>
                      </button>
                    )}
                  </div>

                  <div className="rounded-xl border border-stone-200 bg-white p-4 space-y-2.5">
                    <label className="block text-xs font-medium text-stone-700">
                      Dán đường dẫn chia sẻ Google Trang trình chiếu
                    </label>
                    <div className="relative">
                      <Link2 className="w-4 h-4 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={slidesInput}
                        onChange={(e) => setSlidesInput(e.target.value)}
                        placeholder="https://docs.google.com/presentation/d/.../edit"
                        className="w-full h-10 pl-9 pr-3 rounded-lg border border-stone-300 bg-white text-sm focus:outline-none focus:border-[#7B3D52]"
                      />
                    </div>
                    <p className="text-[11px] text-stone-500 leading-relaxed">
                      Trong Google Slides, bấm <strong>Chia sẻ</strong> → chọn{' '}
                      <strong>Bất kỳ ai có đường liên kết đều có thể xem</strong>, sau đó dán link vào ô trên.
                    </p>
                    {currentCatalog.googleSlidesUrl && (
                      <a
                        href={currentCatalog.googleSlidesUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-[11px] text-[#7B3D52] hover:underline"
                      >
                        <span>Mở file Google Slides đang liên kết</span>
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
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
                        Thương hiệu / Đơn vị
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
                        Bố cục trang
                      </label>
                      <select
                        value={editSpreadMode}
                        onChange={(e) => setEditSpreadMode(e.target.value as SpreadMode)}
                        className="w-full h-10 px-3 rounded-lg border border-stone-300 bg-white text-sm focus:outline-none focus:border-[#7B3D52]"
                      >
                        <option value="auto">Tự động theo khổ trang</option>
                        <option value="single">Luôn hiển thị 1 trang</option>
                        <option value="spread">Mở 2 trang (trên máy tính)</option>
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
                    <Presentation className="w-4 h-4" />
                    <span>
                      {slidesInput.trim() &&
                      extractPresentationId(slidesInput) !== currentCatalog.presentationId
                        ? 'Áp dụng Google Slides & Đặt mặc định'
                        : 'Lưu thay đổi'}
                    </span>
                  </button>
                </form>
              )}

              {/* Section 2: Catalog List & Add New Google Slides */}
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
                    <span>{showCreateForm ? 'Đóng' : 'Thêm Google Slides mới'}</span>
                  </button>
                </div>

                {showCreateForm && (
                  <form
                    onSubmit={handleCreateSubmit}
                    className="rounded-xl border border-stone-200 bg-white p-4 space-y-3"
                  >
                    <p className="text-sm font-semibold text-stone-900">
                      Tạo catalog mới từ link Google Slides (tự đặt mặc định)
                    </p>

                    <input
                      type="text"
                      required
                      placeholder="Dán link chia sẻ Google Slides (https://docs.google.com/presentation/d/...)"
                      value={newSlidesInput}
                      onChange={(e) => setNewSlidesInput(e.target.value)}
                      className="w-full h-10 px-3 rounded-lg border border-stone-300 text-sm focus:outline-none focus:border-[#7B3D52]"
                    />

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <input
                        type="text"
                        required
                        placeholder="Tên catalog *"
                        value={newTitle}
                        onChange={(e) => setNewTitle(e.target.value)}
                        className="h-10 px-3 rounded-lg border border-stone-300 text-sm focus:outline-none focus:border-[#7B3D52]"
                      />
                      <input
                        type="text"
                        placeholder="Thương hiệu / Đơn vị"
                        value={newVenue}
                        onChange={(e) => setNewVenue(e.target.value)}
                        className="h-10 px-3 rounded-lg border border-stone-300 text-sm focus:outline-none focus:border-[#7B3D52]"
                      />
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <input
                        type="text"
                        placeholder="Phân loại"
                        value={newCategory}
                        onChange={(e) => setNewCategory(e.target.value)}
                        className="h-10 px-3 rounded-lg border border-stone-300 text-sm focus:outline-none focus:border-[#7B3D52]"
                      />
                      <select
                        value={newSpreadMode}
                        onChange={(e) => setNewSpreadMode(e.target.value as SpreadMode)}
                        className="h-10 px-3 rounded-lg border border-stone-300 text-sm focus:outline-none focus:border-[#7B3D52]"
                      >
                        <option value="auto">Tự động theo khổ trang</option>
                        <option value="single">1 trang</option>
                        <option value="spread">2 trang sách</option>
                      </select>
                    </div>

                    <button
                      type="submit"
                      disabled={!newSlidesInput.trim() || !newTitle.trim() || Boolean(busyMessage)}
                      className="w-full h-10 rounded-lg bg-[#1C1817] hover:bg-stone-800 disabled:opacity-45 text-white text-xs font-medium cursor-pointer"
                    >
                      Tạo catalog &amp; Đặt làm mặc định
                    </button>
                  </form>
                )}

                <div className="divide-y divide-stone-200 rounded-xl border border-stone-200 bg-white overflow-hidden">
                  {catalogs.map((item) => {
                    const isDefault = item.id === activeCatalogId;
                    const isViewing = item.id === selectedCatalogId;
                    const sourceLabel =
                      item.sourceType === 'slides-public'
                        ? 'Google Slides'
                        : item.sourceType === 'upload'
                          ? 'PDF đã tải lên'
                          : 'Bản mẫu mặc định';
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
                            {sourceLabel}
                            {item.fileSize > 0
                              ? ` · ${(item.fileSize / (1024 * 1024)).toFixed(1)} MB`
                              : ''}
                            {isDefault ? ' · Mặc định' : ''}
                          </p>
                        </button>

                        <div className="flex items-center gap-1 shrink-0">
                          {!isDefault && (
                            <button
                              type="button"
                              onClick={() => void handleSetActive(item.id)}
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
                              onClick={() => handleConfirmDelete(item)}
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
            </motion.aside>
          </div>
        )}
      </AnimatePresence>
    </MotionConfig>
  );
};
