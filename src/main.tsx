import './lib/polyfills';
import React from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

class AppErrorBoundary extends React.Component<
  {children: React.ReactNode},
  ErrorBoundaryState
> {
  constructor(props: {children: React.ReactNode}) {
    super(props);
    this.state = {hasError: false, message: ''};
  }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : 'Lỗi không xác định',
    };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen w-full flex items-center justify-center p-6 bg-[#EDE6DA] text-[#1C1817]">
          <div className="max-w-md w-full rounded-2xl border border-stone-300 bg-white p-6 text-center shadow-sm">
            <h1 className="font-editorial text-2xl font-semibold">
              Không thể mở trình xem catalog
            </h1>
            <p className="text-sm text-stone-600 mt-2">
              Trình duyệt trong ứng dụng này có thể bị giới hạn. Bạn vui lòng tải lại hoặc mở liên kết bằng Safari / Chrome.
            </p>
            {this.state.message && (
              <p className="text-xs text-stone-400 mt-2 break-words">
                {this.state.message}
              </p>
            )}
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-4 px-5 py-2.5 rounded-lg bg-[#7B3D52] text-white text-xs font-medium cursor-pointer"
            >
              Tải lại trang
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

createRoot(document.getElementById('root')!).render(
  <AppErrorBoundary>
    <App />
  </AppErrorBoundary>,
);

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

