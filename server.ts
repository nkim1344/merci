import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import express from 'express';
import type {NextFunction, Request, Response} from 'express';
import multer from 'multer';

dotenv.config();

const PORT = 3000;
const DATA_DIR = process.env.DATA_DIR?.trim()
  ? path.resolve(process.env.DATA_DIR.trim())
  : path.resolve(process.cwd(), 'data');
const UPLOADS_DIR = path.resolve(DATA_DIR, 'uploads');
const TMP_UPLOADS_DIR = path.resolve(DATA_DIR, 'tmp');
const SLIDES_CACHE_DIR = path.resolve(DATA_DIR, 'slides-cache');
const CATALOGS_FILE = path.resolve(DATA_DIR, 'catalogs.json');
const ADMIN_FILE = path.resolve(DATA_DIR, 'admin.json');
const BUILTIN_PDF_PATH = path.resolve(
  process.cwd(),
  'public',
  'assets',
  'aistudio',
  'merci1_71cdffa6.pdf',
);

const SESSION_SECRET =
  process.env.SESSION_SECRET?.trim() || crypto.randomBytes(32).toString('hex');
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_PDF_BYTES = 200 * 1024 * 1024;
const CHUNK_LIMIT_BYTES = 8 * 1024 * 1024;

type SpreadMode = 'auto' | 'single' | 'spread';
type CatalogSourceType = 'slides-public' | 'builtin' | 'upload';
type PersistenceMode = 'postgres' | 'disk' | 'local';

interface StoredCatalog {
  id: string;
  title: string;
  venue: string;
  category: string;
  description: string;
  sourceType: CatalogSourceType;
  googleSlidesUrl?: string;
  presentationId?: string;
  pdfSource: 'builtin' | 'upload' | 'slides';
  pdfFilename: string;
  originalFilename: string;
  fileSize: number;
  spreadMode: SpreadMode;
  updatedAt: string;
}

interface CatalogStore {
  activeCatalogId: string;
  catalogs: StoredCatalog[];
}

interface AdminCredentialFile {
  username: string;
  salt: string;
  hash: string;
  claimedAt: string;
}

interface PgPoolLike {
  query: (
    text: string,
    params?: unknown[],
  ) => Promise<{rows: Array<Record<string, unknown>>}>;
}

let pgPool: PgPoolLike | null = null;
let persistenceMode: PersistenceMode = process.env.DATA_DIR?.trim() ? 'disk' : 'local';
let cachedStore: CatalogStore | null = null;
let cachedAdmin: AdminCredentialFile | null = null;

function ensureDirectories(): void {
  fs.mkdirSync(DATA_DIR, {recursive: true});
  fs.mkdirSync(UPLOADS_DIR, {recursive: true});
  fs.mkdirSync(TMP_UPLOADS_DIR, {recursive: true});
  fs.mkdirSync(SLIDES_CACHE_DIR, {recursive: true});
}

function getBuiltinPdfSize(): number {
  try {
    return fs.statSync(BUILTIN_PDF_PATH).size;
  } catch {
    return 0;
  }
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

const FALLBACK_DEFAULT_SLIDES_URL =
  'https://docs.google.com/presentation/d/1TeWwAsjEBgoTY99BK9rad299kojPqDoYyvewokjga-w/edit?usp=sharing';

function buildInitialCatalogStore(): CatalogStore {
  const envSlidesUrl =
    process.env.DEFAULT_SLIDES_URL?.trim() || FALLBACK_DEFAULT_SLIDES_URL;
  const envPresentationId = envSlidesUrl ? extractPresentationId(envSlidesUrl) : null;

  const builtinCatalog: StoredCatalog = {
    id: 'merci-catalog',
    title: process.env.DEFAULT_CATALOG_TITLE?.trim() || "Merci's Catalog",
    venue: process.env.DEFAULT_CATALOG_VENUE?.trim() || 'Merci Wedding & Event Decor',
    category: 'Catalog Dịch Vụ',
    description:
      'Bộ sưu tập trang trí gia tiên, tiệc cưới và sự kiện đặc biệt — Thành lập từ năm 2019 tại Tuy Hòa, Đắk Lắk.',
    sourceType: envPresentationId ? 'slides-public' : 'builtin',
    googleSlidesUrl: envPresentationId ? envSlidesUrl : '',
    presentationId: envPresentationId || '',
    pdfSource: envPresentationId ? 'slides' : 'builtin',
    pdfFilename: envPresentationId ? `${envPresentationId}.pdf` : 'merci1_71cdffa6.pdf',
    originalFilename: envPresentationId ? 'Google Slides' : 'merci1_71cdffa6.pdf',
    fileSize: envPresentationId ? 0 : getBuiltinPdfSize(),
    spreadMode: 'auto',
    updatedAt: new Date().toISOString(),
  };

  return {
    activeCatalogId: builtinCatalog.id,
    catalogs: [builtinCatalog],
  };
}

function normalizeStore(raw: Partial<CatalogStore>): CatalogStore | null {
  if (!Array.isArray(raw.catalogs) || raw.catalogs.length === 0) {
    return null;
  }
  const catalogs: StoredCatalog[] = raw.catalogs.map((item) => {
    const inferredSource: CatalogSourceType =
      item.sourceType === 'slides-public' || item.pdfSource === 'slides'
        ? 'slides-public'
        : item.sourceType === 'upload' || item.pdfSource === 'upload'
          ? 'upload'
          : 'builtin';
    return {
      ...item,
      sourceType: inferredSource,
      googleSlidesUrl: item.googleSlidesUrl || '',
      presentationId: item.presentationId || '',
    };
  });
  const activeId = catalogs.some((c) => c.id === raw.activeCatalogId)
    ? (raw.activeCatalogId as string)
    : catalogs[0].id;
  return {
    activeCatalogId: activeId,
    catalogs,
  };
}

function readDiskCatalogStore(): CatalogStore | null {
  try {
    if (!fs.existsSync(CATALOGS_FILE)) return null;
    const parsed = JSON.parse(fs.readFileSync(CATALOGS_FILE, 'utf8')) as Partial<CatalogStore>;
    return normalizeStore(parsed);
  } catch {
    return null;
  }
}

const DEFAULT_ADMIN_SALT = '9193f3df8dc2bcd4c6d6e7788cc0259c';
const DEFAULT_ADMIN_HASH =
  '945cc968913c76322534c1998e1a88287d5159b03135c0f6a1823cd443e82f8435b5f30397271f8af007d7ab3d1c71ad717e49ce8ee20d21265878195693819c';

function buildDefaultAdminCredential(): AdminCredentialFile {
  return {
    username: getEnvUsername(),
    salt: DEFAULT_ADMIN_SALT,
    hash: DEFAULT_ADMIN_HASH,
    claimedAt: '2026-01-01T00:00:00.000Z',
  };
}

function readDiskAdmin(): AdminCredentialFile | null {
  try {
    if (!fs.existsSync(ADMIN_FILE)) return null;
    const parsed = JSON.parse(fs.readFileSync(ADMIN_FILE, 'utf8')) as Partial<AdminCredentialFile>;
    if (
      typeof parsed.salt === 'string' &&
      typeof parsed.hash === 'string' &&
      typeof parsed.claimedAt === 'string'
    ) {
      return {
        username:
          typeof parsed.username === 'string' && parsed.username.trim()
            ? parsed.username.trim()
            : 'admin',
        salt: parsed.salt,
        hash: parsed.hash,
        claimedAt: parsed.claimedAt,
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function persistKvToPostgres(key: string, value: unknown): Promise<void> {
  if (!pgPool) return;
  try {
    await pgPool.query(
      `INSERT INTO app_kv (key, value, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [key, JSON.stringify(value)],
    );
  } catch (err) {
    console.error(`Failed to persist ${key} to PostgreSQL:`, err);
  }
}

async function initPersistence(): Promise<void> {
  ensureDirectories();

  const dbUrl = process.env.DATABASE_URL?.trim();
  if (dbUrl) {
    try {
      const pgModule = await import('pg');
      const PoolCtor = pgModule.Pool ?? pgModule.default?.Pool;
      if (!PoolCtor) {
        throw new Error('pg.Pool export unavailable');
      }
      const isLocal =
        dbUrl.includes('localhost') ||
        dbUrl.includes('127.0.0.1') ||
        dbUrl.includes('sslmode=disable');
      pgPool = new PoolCtor({
        connectionString: dbUrl,
        ssl: isLocal ? undefined : {rejectUnauthorized: false},
        max: 5,
      }) as PgPoolLike;
      await pgPool.query(`
        CREATE TABLE IF NOT EXISTS app_kv (
          key TEXT PRIMARY KEY,
          value JSONB NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      persistenceMode = 'postgres';

      const catRow = await pgPool.query('SELECT value FROM app_kv WHERE key = $1', ['catalogs']);
      if (catRow.rows.length > 0) {
        const normalized = normalizeStore(catRow.rows[0].value as Partial<CatalogStore>);
        if (normalized) {
          cachedStore = normalized;
          fs.writeFileSync(CATALOGS_FILE, JSON.stringify(normalized, null, 2), 'utf8');
        }
      }

      const adminRow = await pgPool.query('SELECT value FROM app_kv WHERE key = $1', ['admin']);
      if (adminRow.rows.length > 0 && adminRow.rows[0].value) {
        cachedAdmin = adminRow.rows[0].value as AdminCredentialFile;
        fs.writeFileSync(ADMIN_FILE, JSON.stringify(cachedAdmin, null, 2), 'utf8');
      }
    } catch (err) {
      console.error('PostgreSQL init failed, falling back to file storage:', err);
      pgPool = null;
      persistenceMode = process.env.DATA_DIR?.trim() ? 'disk' : 'local';
    }
  }

  if (!cachedStore) {
    const diskStore = readDiskCatalogStore();
    const explicitEnvSlides = process.env.DEFAULT_SLIDES_URL?.trim();
    const envPid = explicitEnvSlides ? extractPresentationId(explicitEnvSlides) : null;

    if (diskStore && envPid && !pgPool && !process.env.DATA_DIR?.trim()) {
      // Honor explicit DEFAULT_SLIDES_URL env var across stateless Render redeploys
      const idx = diskStore.catalogs.findIndex((c) => c.id === diskStore.activeCatalogId);
      const targetIdx = idx >= 0 ? idx : 0;
      diskStore.catalogs[targetIdx] = {
        ...diskStore.catalogs[targetIdx],
        sourceType: 'slides-public',
        googleSlidesUrl: explicitEnvSlides,
        presentationId: envPid,
        pdfSource: 'slides',
        pdfFilename: `${envPid}.pdf`,
        originalFilename: 'Google Slides',
        updatedAt: new Date().toISOString(),
      };
      cachedStore = diskStore;
    } else {
      cachedStore = diskStore ?? buildInitialCatalogStore();
    }

    fs.writeFileSync(CATALOGS_FILE, JSON.stringify(cachedStore, null, 2), 'utf8');
    if (pgPool) {
      await persistKvToPostgres('catalogs', cachedStore);
    }
  }

  if (!cachedAdmin) {
    cachedAdmin = readDiskAdmin();
    if (!cachedAdmin && !getEnvPasscode()) {
      cachedAdmin = buildDefaultAdminCredential();
      fs.writeFileSync(ADMIN_FILE, JSON.stringify(cachedAdmin, null, 2), 'utf8');
    }
    if (cachedAdmin && pgPool) {
      await persistKvToPostgres('admin', cachedAdmin);
    }
  }
}

function readCatalogStore(): CatalogStore {
  if (cachedStore) return cachedStore;
  const fromDisk = readDiskCatalogStore();
  cachedStore = fromDisk ?? buildInitialCatalogStore();
  ensureDirectories();
  fs.writeFileSync(CATALOGS_FILE, JSON.stringify(cachedStore, null, 2), 'utf8');
  return cachedStore;
}

async function saveCatalogStore(store: CatalogStore): Promise<void> {
  ensureDirectories();
  cachedStore = store;
  fs.writeFileSync(CATALOGS_FILE, JSON.stringify(store, null, 2), 'utf8');
  await persistKvToPostgres('catalogs', store);
}

function getEnvPasscode(): string {
  return process.env.ADMIN_PASSCODE?.trim() || '';
}

function getEnvUsername(): string {
  return process.env.ADMIN_USERNAME?.trim() || 'admin';
}

function readAdminCredential(): AdminCredentialFile | null {
  if (cachedAdmin) return cachedAdmin;
  cachedAdmin = readDiskAdmin() ?? buildDefaultAdminCredential();
  return cachedAdmin;
}

async function saveAdminCredential(username: string, password: string): Promise<void> {
  ensureDirectories();
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  const payload: AdminCredentialFile = {
    username: username.trim(),
    salt,
    hash,
    claimedAt: new Date().toISOString(),
  };
  cachedAdmin = payload;
  fs.writeFileSync(ADMIN_FILE, JSON.stringify(payload, null, 2), 'utf8');
  await persistKvToPostgres('admin', payload);
}

function timingSafeEqualsHexOrUtf8(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function verifyCredentials(username: string, password: string): boolean {
  const cleanUser = username.trim().toLowerCase();
  const envPass = getEnvPasscode();
  if (envPass.length > 0) {
    const uA = crypto.createHash('sha256').update(cleanUser).digest();
    const uB = crypto.createHash('sha256').update(getEnvUsername().toLowerCase()).digest();
    const pA = crypto.createHash('sha256').update(password).digest();
    const pB = crypto.createHash('sha256').update(envPass).digest();
    return timingSafeEqualsHexOrUtf8(uA, uB) && timingSafeEqualsHexOrUtf8(pA, pB);
  }
  const stored = readAdminCredential();
  if (!stored) return false;
  try {
    const uA = crypto.createHash('sha256').update(cleanUser).digest();
    const uB = crypto.createHash('sha256').update(stored.username.toLowerCase()).digest();
    const derived = crypto.scryptSync(password, stored.salt, 64);
    const expected = Buffer.from(stored.hash, 'hex');
    return timingSafeEqualsHexOrUtf8(uA, uB) && timingSafeEqualsHexOrUtf8(derived, expected);
  } catch {
    return false;
  }
}

function signAdminToken(username: string): string {
  const payload = Buffer.from(
    JSON.stringify({
      role: 'admin',
      username,
      exp: Date.now() + TOKEN_TTL_MS,
      nonce: crypto.randomBytes(8).toString('hex'),
    }),
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(payload)
    .digest('base64url');
  return `${payload}.${sig}`;
}

function decodeAdminToken(token: string): {role: string; username: string; exp: number} | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  if (!payload || !sig) return null;

  const expectedSig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(payload)
    .digest('base64url');

  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (!timingSafeEqualsHexOrUtf8(sigBuf, expectedBuf)) return null;

  try {
    const decoded = JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf8'),
    ) as {role?: string; username?: string; exp?: number};
    if (
      decoded.role === 'admin' &&
      typeof decoded.exp === 'number' &&
      decoded.exp > Date.now()
    ) {
      return {
        role: decoded.role,
        username: typeof decoded.username === 'string' ? decoded.username : 'admin',
        exp: decoded.exp,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function verifyAdminToken(token: string): boolean {
  return decodeAdminToken(token) !== null;
}

function extractBearerToken(req: Request): string | null {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) return null;
  return auth.slice(7).trim() || null;
}

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  const token = extractBearerToken(req);
  if (!token || !verifyAdminToken(token)) {
    res.status(401).json({error: 'Phiên quản trị không hợp lệ hoặc đã hết hạn.'});
    return;
  }
  next();
}

function sanitizePublicCatalog(catalog: StoredCatalog) {
  return {
    id: catalog.id,
    title: catalog.title,
    venue: catalog.venue,
    category: catalog.category,
    description: catalog.description,
    sourceType: catalog.sourceType,
    googleSlidesUrl: catalog.googleSlidesUrl || '',
    presentationId: catalog.presentationId || '',
    originalFilename: catalog.originalFilename,
    fileSize: catalog.fileSize,
    spreadMode: catalog.spreadMode,
    updatedAt: catalog.updatedAt,
  };
}

function slugifyId(input: string): string {
  const normalized = input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const suffix = crypto.randomBytes(2).toString('hex');
  return normalized ? `${normalized}-${suffix}` : `catalog-${suffix}`;
}

function normalizeSpreadMode(value: unknown): SpreadMode {
  if (value === 'single' || value === 'spread' || value === 'auto') {
    return value;
  }
  return 'auto';
}

function sanitizeText(value: unknown, maxLen: number, fallback = ''): string {
  if (typeof value !== 'string') return fallback;
  return value.trim().slice(0, maxLen) || fallback;
}

function isValidPdfBuffer(buffer: Buffer): boolean {
  if (!buffer || buffer.length < 8) return false;
  return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
}

function resolveCatalogPdfPath(catalog: StoredCatalog): string | null {
  if (catalog.pdfSource === 'builtin') {
    return fs.existsSync(BUILTIN_PDF_PATH) ? BUILTIN_PDF_PATH : null;
  }
  const safeName = path.basename(catalog.pdfFilename);
  const resolved = path.resolve(UPLOADS_DIR, safeName);
  if (!resolved.startsWith(UPLOADS_DIR + path.sep)) {
    return null;
  }
  return fs.existsSync(resolved) ? resolved : null;
}

function safelyRemoveUploadedPdf(catalog: StoredCatalog): void {
  if (catalog.pdfSource !== 'upload') return;
  const safeName = path.basename(catalog.pdfFilename);
  const resolved = path.resolve(UPLOADS_DIR, safeName);
  if (resolved.startsWith(UPLOADS_DIR + path.sep) && fs.existsSync(resolved)) {
    try {
      fs.unlinkSync(resolved);
    } catch {
      // Ignore cleanup errors
    }
  }
}

function cleanupStaleUploadSessions(): void {
  try {
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const entry of fs.readdirSync(TMP_UPLOADS_DIR)) {
      const fullPath = path.resolve(TMP_UPLOADS_DIR, entry);
      if (!fullPath.startsWith(TMP_UPLOADS_DIR + path.sep)) continue;
      const stat = fs.statSync(fullPath);
      if (stat.isDirectory() && stat.mtimeMs < cutoff) {
        fs.rmSync(fullPath, {recursive: true, force: true});
      }
    }
  } catch {
    // Ignore cleanup errors
  }
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_PDF_BYTES,
  },
});

async function startServer() {
  await initPersistence();
  readCatalogStore();

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({limit: '1mb'}));

  const inflightSlidesFetch = new Map<string, Promise<{filePath: string; size: number}>>();
  const SLIDES_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

  async function fetchAndStoreSlidesPdf(
    presentationId: string,
    cachePath: string,
  ): Promise<{filePath: string; size: number}> {
    const existingPromise = inflightSlidesFetch.get(presentationId);
    if (existingPromise) return existingPromise;

    const job = (async () => {
      const exportUrl = `https://docs.google.com/presentation/d/${encodeURIComponent(presentationId)}/export/pdf`;
      const upstream = await fetch(exportUrl, {
        redirect: 'follow',
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; MerciCatalogViewer/1.0)',
        },
      });
      if (!upstream.ok) {
        throw new Error(`UPSTREAM_${upstream.status}`);
      }
      const arrayBuf = await upstream.arrayBuffer();
      const buf = Buffer.from(arrayBuf);
      if (!isValidPdfBuffer(buf)) {
        throw new Error('NOT_PUBLIC_OR_INVALID_SLIDES');
      }
      if (buf.length > MAX_PDF_BYTES) {
        throw new Error('SLIDES_TOO_LARGE');
      }
      await fs.promises.writeFile(cachePath, buf);
      return {filePath: cachePath, size: buf.length};
    })();

    inflightSlidesFetch.set(presentationId, job);
    try {
      return await job;
    } finally {
      inflightSlidesFetch.delete(presentationId);
    }
  }

  // Fetch & cache Google Slides PDF export ("Anyone with the link can view")
  // Uses stale-while-revalidate so visitors get instant 0ms response from cached disk PDF
  async function ensureGoogleSlidesPdfCached(
    presentationId: string,
    forceRefresh = false,
  ): Promise<{filePath: string; size: number}> {
    if (!/^[a-zA-Z0-9_-]{10,160}$/.test(presentationId)) {
      throw new Error('INVALID_PRESENTATION_ID');
    }
    ensureDirectories();
    const cachePath = path.resolve(SLIDES_CACHE_DIR, `${presentationId}.pdf`);
    if (!cachePath.startsWith(SLIDES_CACHE_DIR + path.sep)) {
      throw new Error('INVALID_PATH');
    }

    if (!forceRefresh && fs.existsSync(cachePath)) {
      const stat = fs.statSync(cachePath);
      if (stat.size > 100) {
        const ageMs = Date.now() - stat.mtimeMs;
        if (ageMs >= SLIDES_CACHE_TTL_MS) {
          void fetchAndStoreSlidesPdf(presentationId, cachePath).catch(() => {});
        }
        return {filePath: cachePath, size: stat.size};
      }
    }

    return fetchAndStoreSlidesPdf(presentationId, cachePath);
  }

  // Instant healthcheck endpoint for Render & uptime monitors
  app.get('/api/health', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ok: true, persistenceMode, uptime: Math.round(process.uptime())});
  });

  // Admin status
  app.get('/api/admin/status', (req: Request, res: Response) => {
    const configuredViaEnv = getEnvPasscode().length > 0;
    const claimed = readAdminCredential() !== null;
    const token = extractBearerToken(req);
    const decoded = token ? decodeAdminToken(token) : null;
    res.json({
      configuredViaEnv,
      claimed,
      authenticated: decoded !== null,
      username: decoded ? decoded.username : undefined,
    });
  });

  // First-run admin account claim
  app.post('/api/admin/claim', async (req: Request, res: Response) => {
    if (getEnvPasscode().length > 0) {
      res.status(403).json({
        error: 'Mật khẩu quản trị đã được cấu hình từ biến môi trường.',
      });
      return;
    }
    if (readAdminCredential() !== null) {
      res.status(409).json({
        error: 'Tài khoản quản trị đã được thiết lập trước đó.',
      });
      return;
    }
    const rawUsername = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
    const password = req.body?.password;
    if (!/^[a-zA-Z0-9_.-]{3,40}$/.test(rawUsername)) {
      res.status(400).json({
        error: 'Tên đăng nhập cần từ 3–40 ký tự (chữ, số, ., _, -).',
      });
      return;
    }
    if (typeof password !== 'string' || password.length < 6 || password.length > 128) {
      res.status(400).json({
        error: 'Mật khẩu quản trị cần có ít nhất 6 ký tự.',
      });
      return;
    }
    await saveAdminCredential(rawUsername, password);
    const token = signAdminToken(rawUsername);
    res.status(201).json({token, username: rawUsername});
  });

  // Admin login
  app.post('/api/admin/login', (req: Request, res: Response) => {
    const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
    const password = req.body?.password;
    if (!username || typeof password !== 'string' || password.length === 0) {
      res.status(400).json({error: 'Vui lòng nhập đầy đủ tên đăng nhập và mật khẩu.'});
      return;
    }
    if (!verifyCredentials(username, password)) {
      res.status(401).json({error: 'Tên đăng nhập hoặc mật khẩu chưa chính xác.'});
      return;
    }
    const token = signAdminToken(username);
    res.json({token, username});
  });

  // Admin change password
  app.post('/api/admin/change-password', requireAdmin, async (req: Request, res: Response) => {
    if (getEnvPasscode().length > 0) {
      res.status(400).json({
        error:
          'Mật khẩu đang được cấu hình từ biến môi trường ADMIN_PASSCODE nên hãy đổi trong phần Environment Variables.',
      });
      return;
    }
    const stored = readAdminCredential();
    if (!stored) {
      res.status(404).json({error: 'Chưa có tài khoản quản trị được thiết lập.'});
      return;
    }

    const currentPassword = req.body?.currentPassword;
    const newPassword = req.body?.newPassword;

    if (
      typeof currentPassword !== 'string' ||
      !verifyCredentials(stored.username, currentPassword)
    ) {
      res.status(401).json({error: 'Mật khẩu hiện tại chưa chính xác.'});
      return;
    }
    if (typeof newPassword !== 'string' || newPassword.length < 6 || newPassword.length > 128) {
      res.status(400).json({error: 'Mật khẩu mới cần có từ 6 đến 128 ký tự.'});
      return;
    }

    await saveAdminCredential(stored.username, newPassword);
    res.json({ok: true, message: 'Đã đổi mật khẩu quản trị thành công.'});
  });

  // Public catalog list
  app.get('/api/catalogs', (_req: Request, res: Response) => {
    const store = readCatalogStore();
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      activeCatalogId: store.activeCatalogId,
      persistenceMode,
      catalogs: store.catalogs.map(sanitizePublicCatalog),
    });
  });

  // Admin: Save or create catalog from a Google Slides share URL
  app.post('/api/catalogs/slides', requireAdmin, async (req: Request, res: Response) => {
    const rawUrl =
      typeof req.body?.googleSlidesUrl === 'string' ? req.body.googleSlidesUrl.trim() : '';
    const presentationId = extractPresentationId(rawUrl);
    if (!presentationId) {
      res.status(400).json({
        error:
          'Đường dẫn Google Slides không hợp lệ. Vui lòng dán link dạng https://docs.google.com/presentation/d/.../edit',
      });
      return;
    }

    const normalizedUrl = rawUrl.startsWith('http')
      ? rawUrl
      : `https://docs.google.com/presentation/d/${presentationId}/edit`;

    let slideSize = 0;
    try {
      const result = await ensureGoogleSlidesPdfCached(presentationId, true);
      slideSize = result.size;
    } catch {
      res.status(400).json({
        error:
          'Không thể đọc file Google Slides này. Vui lòng vào Google Slides → Chia sẻ → chọn "Bất kỳ ai có đường liên kết đều có thể xem" rồi thử lại.',
      });
      return;
    }

    const mode = req.body?.mode === 'create' ? 'create' : 'replace';
    const store = readCatalogStore();

    if (mode === 'replace') {
      const catalogId = String(req.body?.catalogId || '');
      if (!/^[a-z0-9-]+$/.test(catalogId)) {
        res.status(400).json({error: 'Mã catalog không hợp lệ.'});
        return;
      }
      const idx = store.catalogs.findIndex((item) => item.id === catalogId);
      if (idx === -1) {
        res.status(404).json({error: 'Không tìm thấy catalog cần cập nhật.'});
        return;
      }
      const existing = store.catalogs[idx];
      safelyRemoveUploadedPdf(existing);

      const updated: StoredCatalog = {
        ...existing,
        title: sanitizeText(req.body?.title, 120, existing.title),
        venue: sanitizeText(req.body?.venue, 120, existing.venue),
        category: sanitizeText(req.body?.category, 80, existing.category),
        description:
          typeof req.body?.description === 'string'
            ? req.body.description.trim().slice(0, 400)
            : existing.description,
        spreadMode: req.body?.spreadMode
          ? normalizeSpreadMode(req.body.spreadMode)
          : existing.spreadMode,
        sourceType: 'slides-public',
        googleSlidesUrl: normalizedUrl,
        presentationId,
        pdfSource: 'slides',
        pdfFilename: `${presentationId}.pdf`,
        originalFilename: 'Google Slides',
        fileSize: slideSize,
        updatedAt: new Date().toISOString(),
      };

      store.catalogs[idx] = updated;
      store.activeCatalogId = updated.id;
      await saveCatalogStore(store);

      res.json({
        activeCatalogId: store.activeCatalogId,
        catalog: sanitizePublicCatalog(updated),
      });
      return;
    }

    const title = sanitizeText(req.body?.title, 120, 'Catalog Google Slides');
    const venue = sanitizeText(req.body?.venue, 120, 'Merci Wedding & Event Decor');
    const category = sanitizeText(req.body?.category, 80, 'Catalog Dịch Vụ');
    const description = sanitizeText(req.body?.description, 400, '');
    const spreadMode = normalizeSpreadMode(req.body?.spreadMode);

    const newCatalog: StoredCatalog = {
      id: slugifyId(title),
      title,
      venue,
      category,
      description,
      sourceType: 'slides-public',
      googleSlidesUrl: normalizedUrl,
      presentationId,
      pdfSource: 'slides',
      pdfFilename: `${presentationId}.pdf`,
      originalFilename: 'Google Slides',
      fileSize: slideSize,
      spreadMode,
      updatedAt: new Date().toISOString(),
    };

    store.catalogs.unshift(newCatalog);
    store.activeCatalogId = newCatalog.id;
    await saveCatalogStore(store);

    res.status(201).json({
      activeCatalogId: store.activeCatalogId,
      catalog: sanitizePublicCatalog(newCatalog),
    });
  });

  // Admin: Re-sync latest slides from Google Slides link
  app.post('/api/catalogs/:id/sync-slides', requireAdmin, async (req: Request, res: Response) => {
    const id = String(req.params.id || '');
    if (!/^[a-z0-9-]+$/.test(id)) {
      res.status(400).json({error: 'Mã catalog không hợp lệ.'});
      return;
    }
    const store = readCatalogStore();
    const idx = store.catalogs.findIndex((item) => item.id === id);
    if (idx === -1) {
      res.status(404).json({error: 'Không tìm thấy catalog.'});
      return;
    }
    const existing = store.catalogs[idx];
    if (!existing.presentationId) {
      res.status(400).json({error: 'Catalog này chưa gắn link Google Slides.'});
      return;
    }

    try {
      const result = await ensureGoogleSlidesPdfCached(existing.presentationId, true);
      const updated: StoredCatalog = {
        ...existing,
        fileSize: result.size,
        updatedAt: new Date().toISOString(),
      };
      store.catalogs[idx] = updated;
      await saveCatalogStore(store);
      res.json({
        activeCatalogId: store.activeCatalogId,
        catalog: sanitizePublicCatalog(updated),
      });
    } catch {
      res.status(400).json({
        error:
          'Không thể đồng bộ lại từ Google Slides. Hãy kiểm tra quyền chia sẻ công khai của link.',
      });
    }
  });

  // Google Slides public PDF metadata
  app.get('/api/slides/:presentationId/pdf-meta', async (req: Request, res: Response) => {
    const presentationId = String(req.params.presentationId || '');
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    try {
      const {size} = await ensureGoogleSlidesPdfCached(presentationId, forceRefresh);
      res.setHeader('Cache-Control', 'no-store');
      res.json({id: presentationId, size});
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg === 'INVALID_PRESENTATION_ID') {
        res.status(400).json({error: 'Mã Google Slides không hợp lệ.'});
        return;
      }
      res.status(400).json({
        error:
          'Không thể đọc Google Slides. Hãy bật quyền "Bất kỳ ai có đường liên kết đều có thể xem" trên file Google Slides.',
      });
    }
  });

  // Google Slides public PDF chunk (<= 4MB per request)
  app.get('/api/slides/:presentationId/pdf-chunk', async (req: Request, res: Response) => {
    const presentationId = String(req.params.presentationId || '');
    try {
      const {filePath, size} = await ensureGoogleSlidesPdfCached(presentationId, false);
      const start = Number(req.query.start);
      const end = Number(req.query.end);
      const maxChunk = 4 * 1024 * 1024;
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        end < start ||
        end >= size ||
        end - start + 1 > maxChunk
      ) {
        res.status(400).json({error: 'Phạm vi byte yêu cầu không hợp lệ.'});
        return;
      }

      const length = end - start + 1;
      const buffer = Buffer.allocUnsafe(length);
      const fh = await fs.promises.open(filePath, 'r');
      try {
        let totalRead = 0;
        while (totalRead < length) {
          const {bytesRead} = await fh.read(
            buffer,
            totalRead,
            length - totalRead,
            start + totalRead,
          );
          if (bytesRead <= 0) break;
          totalRead += bytesRead;
        }
        const hasVersion = typeof req.query.v === 'string' && req.query.v.length > 0;
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader(
          'Cache-Control',
          hasVersion ? 'public, max-age=31536000, immutable' : 'no-cache',
        );
        res.send(totalRead === length ? buffer : buffer.subarray(0, totalRead));
      } finally {
        await fh.close();
      }
    } catch {
      res.status(404).json({error: 'Không thể tải dữ liệu Google Slides.'});
    }
  });

  // Google Slides public PDF stream (<= 32MB)
  app.get('/api/slides/:presentationId/pdf', async (req: Request, res: Response) => {
    const presentationId = String(req.params.presentationId || '');
    try {
      const {filePath} = await ensureGoogleSlidesPdfCached(presentationId, false);
      const hasVersion = typeof req.query.v === 'string' && req.query.v.length > 0;
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'inline; filename="slides-catalog.pdf"');
      res.setHeader(
        'Cache-Control',
        hasVersion ? 'public, max-age=31536000, immutable' : 'no-cache',
      );
      res.sendFile(filePath);
    } catch {
      res.status(404).json({error: 'Không thể tải Google Slides.'});
    }
  });

  // Built-in / uploaded PDF metadata
  app.get('/api/catalogs/:id/pdf-meta', (req: Request, res: Response) => {
    const id = String(req.params.id || '');
    if (!/^[a-z0-9-]+$/.test(id)) {
      res.status(400).json({error: 'Mã catalog không hợp lệ.'});
      return;
    }
    const store = readCatalogStore();
    const catalog = store.catalogs.find((item) => item.id === id);
    if (!catalog) {
      res.status(404).json({error: 'Không tìm thấy catalog yêu cầu.'});
      return;
    }
    const filePath = resolveCatalogPdfPath(catalog);
    if (!filePath) {
      res.status(404).json({error: 'Không tìm thấy tệp PDF trên máy chủ.'});
      return;
    }
    const stat = fs.statSync(filePath);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      id: catalog.id,
      size: stat.size,
      originalFilename: catalog.originalFilename,
      updatedAt: catalog.updatedAt,
    });
  });

  // Built-in / uploaded PDF chunk
  app.get('/api/catalogs/:id/pdf-chunk', async (req: Request, res: Response) => {
    const id = String(req.params.id || '');
    if (!/^[a-z0-9-]+$/.test(id)) {
      res.status(400).json({error: 'Mã catalog không hợp lệ.'});
      return;
    }
    const store = readCatalogStore();
    const catalog = store.catalogs.find((item) => item.id === id);
    if (!catalog) {
      res.status(404).json({error: 'Không tìm thấy catalog yêu cầu.'});
      return;
    }
    const filePath = resolveCatalogPdfPath(catalog);
    if (!filePath) {
      res.status(404).json({error: 'Không tìm thấy tệp PDF trên máy chủ.'});
      return;
    }

    const stat = fs.statSync(filePath);
    const start = Number(req.query.start);
    const end = Number(req.query.end);
    const maxChunk = 4 * 1024 * 1024;

    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end < start ||
      end >= stat.size ||
      end - start + 1 > maxChunk
    ) {
      res.status(400).json({error: 'Phạm vi byte yêu cầu không hợp lệ.'});
      return;
    }

    const length = end - start + 1;
    const buffer = Buffer.allocUnsafe(length);
    const fh = await fs.promises.open(filePath, 'r');
    try {
      let totalRead = 0;
      while (totalRead < length) {
        const {bytesRead} = await fh.read(
          buffer,
          totalRead,
          length - totalRead,
          start + totalRead,
        );
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
      const hasVersion = typeof req.query.v === 'string' && req.query.v.length > 0;
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader(
        'Cache-Control',
        hasVersion ? 'public, max-age=31536000, immutable' : 'no-cache',
      );
      res.send(totalRead === length ? buffer : buffer.subarray(0, totalRead));
    } finally {
      await fh.close();
    }
  });

  // Built-in / uploaded PDF stream
  app.get('/api/catalogs/:id/pdf', (req: Request, res: Response) => {
    const id = String(req.params.id || '');
    if (!/^[a-z0-9-]+$/.test(id)) {
      res.status(400).json({error: 'Mã catalog không hợp lệ.'});
      return;
    }
    const store = readCatalogStore();
    const catalog = store.catalogs.find((item) => item.id === id);
    if (!catalog) {
      res.status(404).json({error: 'Không tìm thấy catalog yêu cầu.'});
      return;
    }
    const filePath = resolveCatalogPdfPath(catalog);
    if (!filePath) {
      res.status(404).json({error: 'Không tìm thấy tệp PDF trên máy chủ.'});
      return;
    }

    const downloadName = encodeURIComponent(catalog.originalFilename || `${catalog.id}.pdf`);
    const hasVersion = typeof req.query.v === 'string' && req.query.v.length > 0;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${downloadName}`);
    res.setHeader(
      'Cache-Control',
      hasVersion ? 'public, max-age=31536000, immutable' : 'no-cache',
    );
    res.sendFile(filePath);
  });

  // Chunked upload routes kept for legacy compatibility
  app.post('/api/uploads/init', requireAdmin, (req: Request, res: Response) => {
    cleanupStaleUploadSessions();
    const filename = sanitizeText(req.body?.filename, 140, 'catalog.pdf');
    const totalSize = Number(req.body?.totalSize);
    const totalChunks = Number(req.body?.totalChunks);

    if (!Number.isFinite(totalSize) || totalSize <= 0 || totalSize > MAX_PDF_BYTES) {
      res.status(400).json({error: 'Dung lượng tệp PDF phải lớn hơn 0 và tối đa 200 MB.'});
      return;
    }
    if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > 200) {
      res.status(400).json({error: 'Số phần tải lên không hợp lệ.'});
      return;
    }

    const uploadId = crypto.randomUUID();
    const sessionDir = path.resolve(TMP_UPLOADS_DIR, uploadId);
    if (!sessionDir.startsWith(TMP_UPLOADS_DIR + path.sep)) {
      res.status(400).json({error: 'Phiên tải lên không hợp lệ.'});
      return;
    }

    fs.mkdirSync(sessionDir, {recursive: true});
    fs.writeFileSync(
      path.resolve(sessionDir, 'meta.json'),
      JSON.stringify({filename, totalSize, totalChunks, createdAt: Date.now()}),
      'utf8',
    );
    res.json({uploadId});
  });

  app.post(
    '/api/uploads/:uploadId/chunk',
    requireAdmin,
    express.raw({type: 'application/octet-stream', limit: CHUNK_LIMIT_BYTES}),
    (req: Request, res: Response) => {
      const uploadId = String(req.params.uploadId || '');
      if (!/^[0-9a-f-]{36}$/i.test(uploadId)) {
        res.status(400).json({error: 'Mã phiên tải lên không hợp lệ.'});
        return;
      }
      const sessionDir = path.resolve(TMP_UPLOADS_DIR, uploadId);
      if (!sessionDir.startsWith(TMP_UPLOADS_DIR + path.sep) || !fs.existsSync(sessionDir)) {
        res.status(404).json({error: 'Phiên tải lên không tồn tại hoặc đã hết hạn.'});
        return;
      }
      const meta = JSON.parse(
        fs.readFileSync(path.resolve(sessionDir, 'meta.json'), 'utf8'),
      ) as {totalChunks: number};
      const index = Number(req.query.index);
      if (!Number.isInteger(index) || index < 0 || index >= meta.totalChunks) {
        res.status(400).json({error: 'Thứ tự mảnh dữ liệu không hợp lệ.'});
        return;
      }
      const chunkBuffer = req.body;
      if (!Buffer.isBuffer(chunkBuffer) || chunkBuffer.length === 0) {
        res.status(400).json({error: 'Dữ liệu tải lên trống.'});
        return;
      }
      if (index === 0 && !isValidPdfBuffer(chunkBuffer)) {
        fs.rmSync(sessionDir, {recursive: true, force: true});
        res.status(400).json({error: 'Tệp tải lên không đúng định dạng PDF hợp lệ.'});
        return;
      }
      fs.writeFileSync(path.resolve(sessionDir, `${index}.part`), chunkBuffer);
      res.json({ok: true, index});
    },
  );

  app.post('/api/uploads/:uploadId/commit', requireAdmin, async (req: Request, res: Response) => {
    const uploadId = String(req.params.uploadId || '');
    if (!/^[0-9a-f-]{36}$/i.test(uploadId)) {
      res.status(400).json({error: 'Mã phiên tải lên không hợp lệ.'});
      return;
    }
    const sessionDir = path.resolve(TMP_UPLOADS_DIR, uploadId);
    if (!sessionDir.startsWith(TMP_UPLOADS_DIR + path.sep) || !fs.existsSync(sessionDir)) {
      res.status(404).json({error: 'Phiên tải lên không tồn tại hoặc đã hết hạn.'});
      return;
    }

    try {
      const meta = JSON.parse(
        fs.readFileSync(path.resolve(sessionDir, 'meta.json'), 'utf8'),
      ) as {filename: string; totalSize: number; totalChunks: number};

      const newFilename = `${crypto.randomUUID()}.pdf`;
      const targetPath = path.resolve(UPLOADS_DIR, newFilename);
      const fd = fs.openSync(targetPath, 'w');
      let assembledBytes = 0;
      try {
        for (let i = 0; i < meta.totalChunks; i++) {
          const partBuf = fs.readFileSync(path.resolve(sessionDir, `${i}.part`));
          if (i === 0 && !isValidPdfBuffer(partBuf)) {
            throw new Error('INVALID_PDF_MAGIC');
          }
          fs.writeSync(fd, partBuf);
          assembledBytes += partBuf.length;
        }
      } finally {
        fs.closeSync(fd);
      }

      const mode = req.body?.mode === 'create' ? 'create' : 'replace';
      const store = readCatalogStore();

      if (mode === 'replace') {
        const catalogId = String(req.body?.catalogId || '');
        const idx = store.catalogs.findIndex((item) => item.id === catalogId);
        if (idx === -1) {
          fs.rmSync(targetPath, {force: true});
          res.status(404).json({error: 'Không tìm thấy catalog cần cập nhật.'});
          return;
        }
        const existing = store.catalogs[idx];
        safelyRemoveUploadedPdf(existing);
        const updated: StoredCatalog = {
          ...existing,
          title: sanitizeText(req.body?.title, 120, existing.title),
          venue: sanitizeText(req.body?.venue, 120, existing.venue),
          category: sanitizeText(req.body?.category, 80, existing.category),
          description:
            typeof req.body?.description === 'string'
              ? req.body.description.trim().slice(0, 400)
              : existing.description,
          spreadMode: req.body?.spreadMode
            ? normalizeSpreadMode(req.body.spreadMode)
            : existing.spreadMode,
          sourceType: 'upload',
          googleSlidesUrl: '',
          presentationId: '',
          pdfSource: 'upload',
          pdfFilename: newFilename,
          originalFilename: meta.filename,
          fileSize: assembledBytes,
          updatedAt: new Date().toISOString(),
        };
        store.catalogs[idx] = updated;
        store.activeCatalogId = updated.id;
        await saveCatalogStore(store);
        res.json({
          activeCatalogId: store.activeCatalogId,
          catalog: sanitizePublicCatalog(updated),
        });
        return;
      }

      const title = sanitizeText(req.body?.title, 120, 'Catalog Mới');
      const newCatalog: StoredCatalog = {
        id: slugifyId(title),
        title,
        venue: sanitizeText(req.body?.venue, 120, 'Merci Wedding & Event Decor'),
        category: sanitizeText(req.body?.category, 80, 'Catalog Dịch Vụ'),
        description: sanitizeText(req.body?.description, 400, ''),
        sourceType: 'upload',
        googleSlidesUrl: '',
        presentationId: '',
        pdfSource: 'upload',
        pdfFilename: newFilename,
        originalFilename: meta.filename,
        fileSize: assembledBytes,
        spreadMode: normalizeSpreadMode(req.body?.spreadMode),
        updatedAt: new Date().toISOString(),
      };
      store.catalogs.unshift(newCatalog);
      store.activeCatalogId = newCatalog.id;
      await saveCatalogStore(store);
      res.status(201).json({
        activeCatalogId: store.activeCatalogId,
        catalog: sanitizePublicCatalog(newCatalog),
      });
    } catch {
      res.status(500).json({error: 'Không thể hoàn tất lưu tệp PDF trên máy chủ.'});
    } finally {
      fs.rmSync(sessionDir, {recursive: true, force: true});
    }
  });

  // Admin: Update metadata or active catalog selection
  app.patch('/api/catalogs/:id', requireAdmin, async (req: Request, res: Response) => {
    const id = String(req.params.id || '');
    if (!/^[a-z0-9-]+$/.test(id)) {
      res.status(400).json({error: 'Mã catalog không hợp lệ.'});
      return;
    }

    const store = readCatalogStore();
    const idx = store.catalogs.findIndex((item) => item.id === id);
    if (idx === -1) {
      res.status(404).json({error: 'Không tìm thấy catalog.'});
      return;
    }

    const existing = store.catalogs[idx];
    const updated: StoredCatalog = {
      ...existing,
      title: sanitizeText(req.body?.title, 120, existing.title),
      venue: sanitizeText(req.body?.venue, 120, existing.venue),
      category: sanitizeText(req.body?.category, 80, existing.category),
      description:
        typeof req.body?.description === 'string'
          ? req.body.description.trim().slice(0, 400)
          : existing.description,
      spreadMode: req.body?.spreadMode
        ? normalizeSpreadMode(req.body.spreadMode)
        : existing.spreadMode,
      updatedAt: new Date().toISOString(),
    };

    store.catalogs[idx] = updated;
    if (req.body?.setActive === true) {
      store.activeCatalogId = updated.id;
    }
    await saveCatalogStore(store);

    res.json({
      activeCatalogId: store.activeCatalogId,
      catalog: sanitizePublicCatalog(updated),
    });
  });

  // Admin: Delete a catalog
  app.delete('/api/catalogs/:id', requireAdmin, async (req: Request, res: Response) => {
    const id = String(req.params.id || '');
    if (!/^[a-z0-9-]+$/.test(id)) {
      res.status(400).json({error: 'Mã catalog không hợp lệ.'});
      return;
    }

    const store = readCatalogStore();
    if (store.catalogs.length <= 1) {
      res.status(400).json({
        error: 'Cần giữ lại ít nhất 1 catalog để hiển thị cho khách xem.',
      });
      return;
    }

    const target = store.catalogs.find((item) => item.id === id);
    if (!target) {
      res.status(404).json({error: 'Không tìm thấy catalog.'});
      return;
    }

    safelyRemoveUploadedPdf(target);
    store.catalogs = store.catalogs.filter((item) => item.id !== id);
    if (store.activeCatalogId === id) {
      store.activeCatalogId = store.catalogs[0].id;
    }
    await saveCatalogStore(store);

    res.json({
      activeCatalogId: store.activeCatalogId,
      catalogs: store.catalogs.map(sanitizePublicCatalog),
    });
  });

  // Multer error handler
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err && typeof err === 'object' && 'code' in err) {
      const code = String((err as {code?: unknown}).code);
      if (code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({
          error: 'Dung lượng tệp PDF vượt quá giới hạn tối đa 200 MB.',
        });
        return;
      }
    }
    next(err);
  });

  app.all('/api/*', (_req: Request, res: Response) => {
    res.status(404).json({error: 'Không tìm thấy endpoint API.'});
  });

  if (process.env.NODE_ENV !== 'production') {
    const {createServer: createViteServer} = await import('vite');
    const vite = await createViteServer({
      server: {middlewareMode: true},
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(
      express.static(distDir, {
        index: false,
        setHeaders: (res, filePath) => {
          if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          } else if (filePath.endsWith(`${path.sep}sw.js`)) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          } else {
            res.setHeader('Cache-Control', 'public, max-age=3600');
          }
        },
      }),
    );
    app.get('*', (_req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `Catalog server listening on http://0.0.0.0:${PORT} (persistence=${persistenceMode})`,
    );
    // Pre-warm active Google Slides PDF cache in the background so the first visitor loads instantly
    const store = readCatalogStore();
    const active = store.catalogs.find((c) => c.id === store.activeCatalogId) ?? store.catalogs[0];
    if (active?.sourceType === 'slides-public' && active.presentationId) {
      void ensureGoogleSlidesPdfCached(active.presentationId, false).catch(() => {});
    }
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
