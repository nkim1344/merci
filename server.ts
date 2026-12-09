import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import express from 'express';
import type {NextFunction, Request, Response} from 'express';
import multer from 'multer';

dotenv.config();

const PORT = 3000;
const DATA_DIR = path.resolve(process.cwd(), 'data');
const UPLOADS_DIR = path.resolve(DATA_DIR, 'uploads');
const TMP_UPLOADS_DIR = path.resolve(DATA_DIR, 'tmp');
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

interface StoredCatalog {
  id: string;
  title: string;
  venue: string;
  category: string;
  description: string;
  pdfSource: 'builtin' | 'upload';
  pdfFilename: string;
  originalFilename: string;
  fileSize: number;
  spreadMode: SpreadMode;
  updatedAt: string;
}

interface CatalogStore {
  activeCatalogId: string;
  publicBaseUrl?: string;
  catalogs: StoredCatalog[];
}

interface AdminCredentialFile {
  username: string;
  salt: string;
  hash: string;
  claimedAt: string;
}

function ensureDirectories(): void {
  fs.mkdirSync(DATA_DIR, {recursive: true});
  fs.mkdirSync(UPLOADS_DIR, {recursive: true});
  fs.mkdirSync(TMP_UPLOADS_DIR, {recursive: true});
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

function getEnvPasscode(): string {
  return process.env.ADMIN_PASSCODE?.trim() || '';
}

function getEnvUsername(): string {
  return process.env.ADMIN_USERNAME?.trim() || 'admin';
}

function readAdminCredential(): AdminCredentialFile | null {
  try {
    if (!fs.existsSync(ADMIN_FILE)) return null;
    const raw = fs.readFileSync(ADMIN_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Partial<AdminCredentialFile>;
    if (
      typeof parsed.salt === 'string' &&
      typeof parsed.hash === 'string' &&
      typeof parsed.claimedAt === 'string'
    ) {
      return {
        username: typeof parsed.username === 'string' && parsed.username.trim()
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

function saveAdminCredential(username: string, password: string): void {
  ensureDirectories();
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  const payload: AdminCredentialFile = {
    username: username.trim(),
    salt,
    hash,
    claimedAt: new Date().toISOString(),
  };
  fs.writeFileSync(ADMIN_FILE, JSON.stringify(payload, null, 2), 'utf8');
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

function getBuiltinPdfSize(): number {
  try {
    return fs.statSync(BUILTIN_PDF_PATH).size;
  } catch {
    return 0;
  }
}

function readCatalogStore(): CatalogStore {
  ensureDirectories();
  if (!fs.existsSync(CATALOGS_FILE)) {
    const initialStore: CatalogStore = {
      activeCatalogId: 'merci-catalog',
      catalogs: [
        {
          id: 'merci-catalog',
          title: "Merci's Catalog",
          venue: 'Merci Wedding & Event Decor',
          category: 'Catalog Dịch Vụ',
          description:
            'Bộ sưu tập trang trí gia tiên, tiệc cưới và sự kiện đặc biệt — Thành lập từ năm 2019 tại Tuy Hòa, Đắk Lắk.',
          pdfSource: 'builtin',
          pdfFilename: 'merci1_71cdffa6.pdf',
          originalFilename: 'merci1_71cdffa6.pdf',
          fileSize: getBuiltinPdfSize(),
          spreadMode: 'auto',
          updatedAt: new Date().toISOString(),
        },
      ],
    };
    fs.writeFileSync(CATALOGS_FILE, JSON.stringify(initialStore, null, 2), 'utf8');
    return initialStore;
  }

  try {
    const raw = fs.readFileSync(CATALOGS_FILE, 'utf8');
    const parsed = JSON.parse(raw) as CatalogStore;
    if (Array.isArray(parsed.catalogs) && parsed.catalogs.length > 0) {
      return parsed;
    }
  } catch {
    // Re-seed below if corrupted
  }

  const fallbackStore: CatalogStore = {
    activeCatalogId: 'merci-catalog',
    catalogs: [
      {
        id: 'merci-catalog',
        title: "Merci's Catalog",
        venue: 'Merci Wedding & Event Decor',
        category: 'Catalog Dịch Vụ',
        description:
          'Bộ sưu tập trang trí gia tiên, tiệc cưới và sự kiện đặc biệt.',
        pdfSource: 'builtin',
        pdfFilename: 'merci1_71cdffa6.pdf',
        originalFilename: 'merci1_71cdffa6.pdf',
        fileSize: getBuiltinPdfSize(),
        spreadMode: 'auto',
        updatedAt: new Date().toISOString(),
      },
    ],
  };
  fs.writeFileSync(CATALOGS_FILE, JSON.stringify(fallbackStore, null, 2), 'utf8');
  return fallbackStore;
}

function saveCatalogStore(store: CatalogStore): void {
  ensureDirectories();
  fs.writeFileSync(CATALOGS_FILE, JSON.stringify(store, null, 2), 'utf8');
}

function sanitizePublicCatalog(catalog: StoredCatalog) {
  return {
    id: catalog.id,
    title: catalog.title,
    venue: catalog.venue,
    category: catalog.category,
    description: catalog.description,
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

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_PDF_BYTES,
  },
});

async function startServer() {
  ensureDirectories();
  readCatalogStore();

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({limit: '1mb'}));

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

  // First-run admin account claim (when env passcode is not set)
  app.post('/api/admin/claim', (req: Request, res: Response) => {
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
    saveAdminCredential(rawUsername, password);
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
  app.post('/api/admin/change-password', requireAdmin, (req: Request, res: Response) => {
    if (getEnvPasscode().length > 0) {
      res.status(400).json({
        error: 'Mật khẩu đang được cấu hình từ biến môi trường ADMIN_PASSCODE nên không thể đổi tại đây.',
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

    if (typeof currentPassword !== 'string' || !verifyCredentials(stored.username, currentPassword)) {
      res.status(401).json({error: 'Mật khẩu hiện tại chưa chính xác.'});
      return;
    }
    if (typeof newPassword !== 'string' || newPassword.length < 6 || newPassword.length > 128) {
      res.status(400).json({error: 'Mật khẩu mới cần có từ 6 đến 128 ký tự.'});
      return;
    }

    saveAdminCredential(stored.username, newPassword);
    res.json({ok: true, message: 'Đã đổi mật khẩu quản trị thành công.'});
  });

  // Public catalog list (read-only)
  app.get('/api/catalogs', (_req: Request, res: Response) => {
    const store = readCatalogStore();
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      activeCatalogId: store.activeCatalogId,
      publicBaseUrl: store.publicBaseUrl || '',
      catalogs: store.catalogs.map(sanitizePublicCatalog),
    });
  });

  // Admin: Save public base URL for QR & share links
  app.patch('/api/settings', requireAdmin, (req: Request, res: Response) => {
    const rawUrl = typeof req.body?.publicBaseUrl === 'string' ? req.body.publicBaseUrl.trim() : '';
    let normalized = '';
    if (rawUrl.length > 0) {
      try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          res.status(400).json({error: 'URL công khai phải bắt đầu bằng https:// hoặc http://.'});
          return;
        }
        normalized = parsed.origin;
      } catch {
        res.status(400).json({error: 'URL công khai không đúng định dạng.'});
        return;
      }
    }

    const store = readCatalogStore();
    store.publicBaseUrl = normalized;
    saveCatalogStore(store);
    res.json({publicBaseUrl: normalized});
  });

  // Public PDF metadata (exact byte size for chunked/range streaming)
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

  // Public PDF byte chunk (max 4MB per request to stay below Cloud Run 32MB response cap)
  app.get('/api/catalogs/:id/pdf-chunk', (req: Request, res: Response) => {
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
    const fd = fs.openSync(filePath, 'r');
    try {
      let totalRead = 0;
      while (totalRead < length) {
        const bytesRead = fs.readSync(
          fd,
          buffer,
          totalRead,
          length - totalRead,
          start + totalRead,
        );
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.send(totalRead === length ? buffer : buffer.subarray(0, totalRead));
    } finally {
      fs.closeSync(fd);
    }
  });

  // Public PDF stream for viewer & guest share links (<= 32MB)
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
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${downloadName}`);
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(filePath);
  });

  // Admin: Initialize chunked PDF upload (bypasses 32MB proxy body limits)
  app.post('/api/uploads/init', requireAdmin, (req: Request, res: Response) => {
    cleanupStaleUploadSessions();
    const filename = sanitizeText(req.body?.filename, 140, 'catalog.pdf');
    const totalSize = Number(req.body?.totalSize);
    const totalChunks = Number(req.body?.totalChunks);

    if (!Number.isFinite(totalSize) || totalSize <= 0 || totalSize > MAX_PDF_BYTES) {
      res.status(400).json({
        error: 'Dung lượng tệp PDF phải lớn hơn 0 và tối đa 200 MB.',
      });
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

  // Admin: Receive one binary chunk (<= 8MB)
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

      const metaPath = path.resolve(sessionDir, 'meta.json');
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
        totalChunks: number;
      };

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

      const partPath = path.resolve(sessionDir, `${index}.part`);
      if (!partPath.startsWith(sessionDir + path.sep)) {
        res.status(400).json({error: 'Đường dẫn mảnh dữ liệu không hợp lệ.'});
        return;
      }

      fs.writeFileSync(partPath, chunkBuffer);
      res.json({ok: true, index});
    },
  );

  // Admin: Assemble chunks and save/update catalog
  app.post('/api/uploads/:uploadId/commit', requireAdmin, (req: Request, res: Response) => {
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

      for (let i = 0; i < meta.totalChunks; i++) {
        const partPath = path.resolve(sessionDir, `${i}.part`);
        if (!fs.existsSync(partPath)) {
          res.status(400).json({error: `Thiếu phần dữ liệu số ${i + 1}. Vui lòng tải lại.`});
          return;
        }
      }

      const newFilename = `${crypto.randomUUID()}.pdf`;
      const targetPath = path.resolve(UPLOADS_DIR, newFilename);
      if (!targetPath.startsWith(UPLOADS_DIR + path.sep)) {
        res.status(400).json({error: 'Đường dẫn lưu tệp không hợp lệ.'});
        return;
      }

      const fd = fs.openSync(targetPath, 'w');
      let assembledBytes = 0;
      try {
        for (let i = 0; i < meta.totalChunks; i++) {
          const partPath = path.resolve(sessionDir, `${i}.part`);
          const partBuf = fs.readFileSync(partPath);
          if (i === 0 && !isValidPdfBuffer(partBuf)) {
            throw new Error('INVALID_PDF_MAGIC');
          }
          fs.writeSync(fd, partBuf);
          assembledBytes += partBuf.length;
        }
      } finally {
        fs.closeSync(fd);
      }

      if (assembledBytes !== meta.totalSize) {
        fs.rmSync(targetPath, {force: true});
        res.status(400).json({error: 'Kích thước tệp sau khi ghép không khớp. Vui lòng thử lại.'});
        return;
      }

      const mode = req.body?.mode === 'create' ? 'create' : 'replace';
      const store = readCatalogStore();

      if (mode === 'replace') {
        const catalogId = String(req.body?.catalogId || '');
        if (!/^[a-z0-9-]+$/.test(catalogId)) {
          fs.rmSync(targetPath, {force: true});
          res.status(400).json({error: 'Mã catalog không hợp lệ.'});
          return;
        }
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
          pdfSource: 'upload',
          pdfFilename: newFilename,
          originalFilename: meta.filename,
          fileSize: assembledBytes,
          updatedAt: new Date().toISOString(),
        };

        store.catalogs[idx] = updated;
        store.activeCatalogId = updated.id;
        saveCatalogStore(store);

        res.json({
          activeCatalogId: store.activeCatalogId,
          catalog: sanitizePublicCatalog(updated),
        });
        return;
      }

      const title = sanitizeText(req.body?.title, 120, 'Catalog Mới');
      const venue = sanitizeText(req.body?.venue, 120, 'Hospitality & Dining');
      const category = sanitizeText(req.body?.category, 80, 'Menu & Catalog');
      const description = sanitizeText(req.body?.description, 400, '');
      const spreadMode = normalizeSpreadMode(req.body?.spreadMode);
      const makeActive = req.body?.setActive !== false && req.body?.setActive !== 'false';

      const newCatalog: StoredCatalog = {
        id: slugifyId(title),
        title,
        venue,
        category,
        description,
        pdfSource: 'upload',
        pdfFilename: newFilename,
        originalFilename: meta.filename,
        fileSize: assembledBytes,
        spreadMode,
        updatedAt: new Date().toISOString(),
      };

      store.catalogs.unshift(newCatalog);
      if (makeActive) {
        store.activeCatalogId = newCatalog.id;
      }
      saveCatalogStore(store);

      res.status(201).json({
        activeCatalogId: store.activeCatalogId,
        catalog: sanitizePublicCatalog(newCatalog),
      });
    } catch (err) {
      if (err instanceof Error && err.message === 'INVALID_PDF_MAGIC') {
        res.status(400).json({error: 'Tệp tải lên không đúng định dạng PDF hợp lệ.'});
        return;
      }
      res.status(500).json({error: 'Không thể hoàn tất lưu tệp PDF trên máy chủ.'});
    } finally {
      fs.rmSync(sessionDir, {recursive: true, force: true});
    }
  });

  // Admin: Create a new catalog with PDF
  app.post(
    '/api/catalogs',
    requireAdmin,
    upload.single('pdf'),
    (req: Request, res: Response) => {
      if (!req.file) {
        res.status(400).json({error: 'Vui lòng chọn tệp PDF để tải lên.'});
        return;
      }
      if (!isValidPdfBuffer(req.file.buffer)) {
        res.status(400).json({error: 'Tệp tải lên không đúng định dạng PDF hợp lệ.'});
        return;
      }

      const title = sanitizeText(req.body?.title, 120, 'Catalog Mới');
      const venue = sanitizeText(req.body?.venue, 120, 'Hospitality & Dining');
      const category = sanitizeText(req.body?.category, 80, 'Menu & Catalog');
      const description = sanitizeText(req.body?.description, 400, '');
      const spreadMode = normalizeSpreadMode(req.body?.spreadMode);
      const makeActive = req.body?.setActive === 'true' || req.body?.setActive === true;

      const filename = `${crypto.randomUUID()}.pdf`;
      const targetPath = path.resolve(UPLOADS_DIR, filename);
      if (!targetPath.startsWith(UPLOADS_DIR + path.sep)) {
        res.status(400).json({error: 'Đường dẫn lưu tệp không hợp lệ.'});
        return;
      }

      fs.writeFileSync(targetPath, req.file.buffer);
      const id = slugifyId(title);
      const originalFilename = sanitizeText(
        Buffer.from(req.file.originalname || 'catalog.pdf', 'latin1').toString('utf8'),
        140,
        'catalog.pdf',
      );

      const newCatalog: StoredCatalog = {
        id,
        title,
        venue,
        category,
        description,
        pdfSource: 'upload',
        pdfFilename: filename,
        originalFilename,
        fileSize: req.file.size,
        spreadMode,
        updatedAt: new Date().toISOString(),
      };

      const store = readCatalogStore();
      store.catalogs.unshift(newCatalog);
      if (makeActive) {
        store.activeCatalogId = newCatalog.id;
      }
      saveCatalogStore(store);

      res.status(201).json({
        activeCatalogId: store.activeCatalogId,
        catalog: sanitizePublicCatalog(newCatalog),
      });
    },
  );

  // Admin: Replace/update PDF file on an existing catalog
  app.post(
    '/api/catalogs/:id/pdf',
    requireAdmin,
    upload.single('pdf'),
    (req: Request, res: Response) => {
      const id = String(req.params.id || '');
      if (!/^[a-z0-9-]+$/.test(id)) {
        res.status(400).json({error: 'Mã catalog không hợp lệ.'});
        return;
      }
      if (!req.file) {
        res.status(400).json({error: 'Vui lòng chọn tệp PDF mới.'});
        return;
      }
      if (!isValidPdfBuffer(req.file.buffer)) {
        res.status(400).json({error: 'Tệp tải lên không đúng định dạng PDF hợp lệ.'});
        return;
      }

      const store = readCatalogStore();
      const idx = store.catalogs.findIndex((item) => item.id === id);
      if (idx === -1) {
        res.status(404).json({error: 'Không tìm thấy catalog cần cập nhật.'});
        return;
      }

      const existing = store.catalogs[idx];
      const newFilename = `${crypto.randomUUID()}.pdf`;
      const targetPath = path.resolve(UPLOADS_DIR, newFilename);
      if (!targetPath.startsWith(UPLOADS_DIR + path.sep)) {
        res.status(400).json({error: 'Đường dẫn lưu tệp không hợp lệ.'});
        return;
      }

      fs.writeFileSync(targetPath, req.file.buffer);
      safelyRemoveUploadedPdf(existing);

      const originalFilename = sanitizeText(
        Buffer.from(req.file.originalname || 'catalog.pdf', 'latin1').toString('utf8'),
        140,
        'catalog.pdf',
      );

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
        pdfSource: 'upload',
        pdfFilename: newFilename,
        originalFilename,
        fileSize: req.file.size,
        updatedAt: new Date().toISOString(),
      };

      store.catalogs[idx] = updated;
      saveCatalogStore(store);

      res.json({
        activeCatalogId: store.activeCatalogId,
        catalog: sanitizePublicCatalog(updated),
      });
    },
  );

  // Admin: Update metadata or active catalog selection
  app.patch('/api/catalogs/:id', requireAdmin, (req: Request, res: Response) => {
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
    saveCatalogStore(store);

    res.json({
      activeCatalogId: store.activeCatalogId,
      catalog: sanitizePublicCatalog(updated),
    });
  });

  // Admin: Delete a catalog
  app.delete('/api/catalogs/:id', requireAdmin, (req: Request, res: Response) => {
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
    saveCatalogStore(store);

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
        maxAge: '7d',
      }),
    );
    app.get('*', (_req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Catalog server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
