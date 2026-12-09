// Defensive polyfills for older iOS Safari, Android WebView, and in-app browsers (Zalo/Messenger)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const g = globalThis as any;

if (typeof g.Promise?.withResolvers !== 'function' && typeof Promise === 'function') {
  g.Promise.withResolvers = function withResolvers<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return {promise, resolve, reject};
  };
}

if (typeof Map === 'function') {
  const mapProto = Map.prototype as unknown as Record<string, unknown>;
  if (typeof mapProto.getOrInsert !== 'function') {
    Object.defineProperty(Map.prototype, 'getOrInsert', {
      configurable: true,
      writable: true,
      value: function <K, V>(this: Map<K, V>, key: K, defaultValue: V): V {
        if (this.has(key)) {
          return this.get(key) as V;
        }
        this.set(key, defaultValue);
        return defaultValue;
      },
    });
  }
  if (typeof mapProto.getOrInsertComputed !== 'function') {
    Object.defineProperty(Map.prototype, 'getOrInsertComputed', {
      configurable: true,
      writable: true,
      value: function <K, V>(
        this: Map<K, V>,
        key: K,
        callbackFn: (key: K) => V,
      ): V {
        if (this.has(key)) {
          return this.get(key) as V;
        }
        const val = callbackFn(key);
        this.set(key, val);
        return val;
      },
    });
  }
}

if (typeof WeakMap === 'function') {
  const weakMapProto = WeakMap.prototype as unknown as Record<string, unknown>;
  if (typeof weakMapProto.getOrInsert !== 'function') {
    Object.defineProperty(WeakMap.prototype, 'getOrInsert', {
      configurable: true,
      writable: true,
      value: function <K extends object, V>(
        this: WeakMap<K, V>,
        key: K,
        defaultValue: V,
      ): V {
        if (this.has(key)) {
          return this.get(key) as V;
        }
        this.set(key, defaultValue);
        return defaultValue;
      },
    });
  }
  if (typeof weakMapProto.getOrInsertComputed !== 'function') {
    Object.defineProperty(WeakMap.prototype, 'getOrInsertComputed', {
      configurable: true,
      writable: true,
      value: function <K extends object, V>(
        this: WeakMap<K, V>,
        key: K,
        callbackFn: (key: K) => V,
      ): V {
        if (this.has(key)) {
          return this.get(key) as V;
        }
        const val = callbackFn(key);
        this.set(key, val);
        return val;
      },
    });
  }
}

if (typeof URL === 'function' && typeof (URL as unknown as Record<string, unknown>).parse !== 'function') {
  (URL as unknown as {parse: (url: string, base?: string) => URL | null}).parse = function (
    url: string,
    base?: string,
  ): URL | null {
    try {
      return base !== undefined ? new URL(url, base) : new URL(url);
    } catch {
      return null;
    }
  };
}
