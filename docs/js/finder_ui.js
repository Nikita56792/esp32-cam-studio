/**
 * ESP32-CAM Studio — Dual-Pane Local Finder & ESP32 SD Card Manager
 *
 * Exports:
 *   - BrowserVault     : IndexedDB local fallback vault when Mac Local Bridge is offline
 *   - FinderController : Dual-pane manager (Left: Local Finder / Vault, Right: ESP32 SD Card)
 *                        Public methods: refreshAll(), refreshLocal(), refreshSd(),
 *                        syncFromStatus(sdStatus), getVault(), saveToVault(record)
 */

import { DEVICE_CONFIG } from './config.js';

const DEFAULT_BRIDGE_URL = DEVICE_CONFIG?.DEFAULT_BRIDGE_URL || 'http://127.0.0.1:8787';
const DEFAULT_PAIR_TOKEN = DEVICE_CONFIG?.PAIR_TOKEN || 'esp32cam-7f9d5c-school-9a4e2c7b';
const VAULT_DB_NAME = 'esp32cam_studio_vault';
const VAULT_DB_VERSION = 1;
const VAULT_STORE_NAME = 'files';
const DEFAULT_FOLDERS = ['/photos', '/videos', '/timelapses'];

const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'svg']);
const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'avi', 'mkv', 'm4v']);
const AUDIO_EXTS = new Set(['wav', 'mp3', 'ogg', 'm4a', 'aac', 'pcm']);
const TEXT_EXTS = new Set(['txt', 'json', 'log', 'csv', 'md', 'xml', 'ini', 'cfg']);

/* -------------------------------------------------------------------------- */
/*                               Utility Helpers                              */
/* -------------------------------------------------------------------------- */

function normalizePath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return '/';
  const cleaned = rawPath
    .replace(/\\/g, '/')
    .split('/')
    .filter((seg) => seg && seg !== '.' && seg !== '..');
  return cleaned.length ? '/' + cleaned.join('/') : '/';
}

function joinPath(base, name) {
  const cleanName = String(name || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!cleanName) return normalizePath(base);
  const normBase = normalizePath(base);
  return normBase === '/' ? `/${cleanName}` : `${normBase}/${cleanName}`;
}

function dirname(filePath) {
  const norm = normalizePath(filePath);
  if (norm === '/') return '/';
  const idx = norm.lastIndexOf('/');
  return idx <= 0 ? '/' : norm.slice(0, idx);
}

function basename(filePath) {
  const norm = normalizePath(filePath);
  if (norm === '/') return '/';
  const idx = norm.lastIndexOf('/');
  return norm.slice(idx + 1);
}

function getExtension(name) {
  const base = basename(name);
  const idx = base.lastIndexOf('.');
  return idx > 0 ? base.slice(idx + 1).toLowerCase() : '';
}

function getFileKind(name, isDir = false) {
  if (isDir) return 'dir';
  const ext = getExtension(name);
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (TEXT_EXTS.has(ext)) return 'text';
  return 'file';
}

function guessMime(name, fallback = 'application/octet-stream') {
  const ext = getExtension(name);
  const map = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    gif: 'image/gif',
    bmp: 'image/bmp',
    svg: 'image/svg+xml',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    avi: 'video/x-msvideo',
    mkv: 'video/x-matroska',
    wav: 'audio/wav',
    mp3: 'audio/mpeg',
    ogg: 'audio/ogg',
    json: 'application/json',
    txt: 'text/plain; charset=utf-8',
    log: 'text/plain; charset=utf-8',
    csv: 'text/csv; charset=utf-8',
  };
  return map[ext] || fallback;
}

function formatBytes(bytes) {
  if (bytes === null || bytes === undefined || Number.isNaN(Number(bytes))) return '—';
  const n = Number(bytes);
  if (n < 0) return '—';
  if (n < 1024) return `${n} Б`;
  const units = ['КБ', 'МБ', 'ГБ', 'ТБ'];
  let val = n / 1024;
  let u = 0;
  while (val >= 1024 && u < units.length - 1) {
    val /= 1024;
    u += 1;
  }
  return `${val.toFixed(val >= 100 ? 0 : val >= 10 ? 1 : 2)} ${units[u]}`;
}

function formatMb(mb) {
  const n = Number(mb);
  if (!Number.isFinite(n) || n < 0) return '0 МБ';
  if (n >= 1024) return `${(n / 1024).toFixed(2)} ГБ`;
  return `${n.toFixed(n >= 100 ? 0 : 1)} МБ`;
}

function normalizeTimestamp(raw) {
  if (!raw) return 0;
  if (raw instanceof Date) return raw.getTime();
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return 0;
  // POSIX mtime from ESP32/FATFS is in seconds (< 1e12), JS timestamps are in ms
  return num < 1e12 ? num * 1000 : num;
}

function formatDate(raw) {
  const ts = normalizeTimestamp(raw);
  if (!ts) return '—';
  try {
    return new Intl.DateTimeFormat('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toLocaleString();
  }
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeSegment(name) {
  return String(name || '')
    .trim()
    .replace(/[\\/:"*?<>|]+/g, '_')
    .replace(/^\.+/, '');
}

function normalizeItem(raw, currentPath = '/') {
  const isDir = Boolean(
    raw.is_dir ?? raw.isDir ?? raw.type === 'dir' ?? raw.type === 'directory'
  );
  const rawName = raw.name || basename(raw.path || '');
  const fullPath = normalizePath(raw.path || joinPath(currentPath, rawName));
  return {
    name: rawName || basename(fullPath),
    path: fullPath,
    is_dir: isDir,
    size: isDir ? 0 : Number(raw.size ?? 0),
    mtime: normalizeTimestamp(raw.mtime ?? raw.modified ?? raw.updatedAt ?? raw.createdAt ?? 0),
    mime: raw.mime || (isDir ? 'inode/directory' : guessMime(rawName)),
    source: raw.source || '',
  };
}

function sortItems(items, sortKey = 'mtime-desc') {
  return [...items].sort((a, b) => {
    if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
    switch (sortKey) {
      case 'name-asc':
        return a.name.localeCompare(b.name, 'ru', { numeric: true, sensitivity: 'base' });
      case 'name-desc':
        return b.name.localeCompare(a.name, 'ru', { numeric: true, sensitivity: 'base' });
      case 'size-desc':
        return (b.size || 0) - (a.size || 0);
      case 'size-asc':
        return (a.size || 0) - (b.size || 0);
      case 'mtime-asc':
        return (a.mtime || 0) - (b.mtime || 0);
      case 'mtime-desc':
      default: {
        const diff = (b.mtime || 0) - (a.mtime || 0);
        return diff !== 0
          ? diff
          : a.name.localeCompare(b.name, 'ru', { numeric: true, sensitivity: 'base' });
      }
    }
  });
}

function fileIconSvg(kind) {
  switch (kind) {
    case 'dir':
      return `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>`;
    case 'image':
      return `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="M21 15l-5-5L5 20"/></svg>`;
    case 'video':
      return `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="5" width="15" height="14" rx="2"/><polygon points="17 9 22 6 22 18 17 15 17 9"/></svg>`;
    case 'audio':
      return `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`;
    default:
      return `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`;
  }
}

function triggerBrowserDownload(url, filename) {
  const a = document.createElement('a');
  a.href = url;
  if (filename) a.download = filename;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => a.remove(), 150);
}

/* -------------------------------------------------------------------------- */
/*                                BrowserVault                                */
/* -------------------------------------------------------------------------- */

/**
 * IndexedDB-backed local fallback vault used whenever the macOS Local Bridge
 * (http://127.0.0.1:8787) is offline, or for saving browser captures locally.
 */
export class BrowserVault {
  constructor(dbName = VAULT_DB_NAME) {
    this.dbName = dbName;
    this.db = null;
    this._opening = null;
    this._objectUrls = new Map(); // path -> blobUrl
    this._memoryFallback = null; // used only if IndexedDB is unavailable
  }

  static normalizePath(p) {
    return normalizePath(p);
  }

  static dirname(p) {
    return dirname(p);
  }

  static basename(p) {
    return basename(p);
  }

  async open() {
    if (this.db) return this.db;
    if (this._memoryFallback) return null;
    if (this._opening) return this._opening;

    this._opening = new Promise((resolve) => {
      if (typeof indexedDB === 'undefined') {
        this._memoryFallback = new Map();
        this._seedMemoryDefaults();
        resolve(null);
        return;
      }

      const req = indexedDB.open(this.dbName, VAULT_DB_VERSION);

      req.onupgradeneeded = (ev) => {
        const db = ev.target.result;
        if (!db.objectStoreNames.contains(VAULT_STORE_NAME)) {
          const store = db.createObjectStore(VAULT_STORE_NAME, { keyPath: 'path' });
          store.createIndex('folder', 'folder', { unique: false });
          store.createIndex('mtime', 'mtime', { unique: false });
        }
      };

      req.onsuccess = async () => {
        this.db = req.result;
        this.db.onversionchange = () => {
          this.db?.close();
          this.db = null;
        };
        try {
          await this._ensureDefaultFolders();
        } catch {
          // Ignore non-fatal seed errors
        }
        resolve(this.db);
      };

      req.onerror = () => {
        this._memoryFallback = new Map();
        this._seedMemoryDefaults();
        resolve(null);
      };
    });

    try {
      return await this._opening;
    } finally {
      this._opening = null;
    }
  }

  async init() {
    return this.open();
  }

  _seedMemoryDefaults() {
    const now = Date.now();
    for (const dir of DEFAULT_FOLDERS) {
      if (!this._memoryFallback.has(dir)) {
        this._memoryFallback.set(dir, {
          path: dir,
          name: basename(dir),
          folder: dirname(dir),
          is_dir: true,
          size: 0,
          mime: 'inode/directory',
          mtime: now,
          blob: null,
          source: 'vault',
        });
      }
    }
  }

  async _ensureDefaultFolders() {
    for (const dir of DEFAULT_FOLDERS) {
      const existing = await this._getRaw(dir);
      if (!existing) {
        await this._putRaw({
          path: dir,
          name: basename(dir),
          folder: dirname(dir),
          is_dir: true,
          size: 0,
          mime: 'inode/directory',
          mtime: Date.now(),
          blob: null,
          source: 'vault',
        });
      }
    }
  }

  async _tx(mode, fn) {
    await this.open();
    if (this._memoryFallback) {
      return fn(null);
    }
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(VAULT_STORE_NAME, mode);
      const store = tx.objectStore(VAULT_STORE_NAME);
      let result;
      try {
        result = fn(store, tx);
      } catch (err) {
        reject(err);
        return;
      }
      if (result && typeof result.then === 'function') {
        result.then(resolve, reject);
        return;
      }
      if (result && 'onsuccess' in result) {
        result.onsuccess = () => resolve(result.result);
        result.onerror = () => reject(result.error);
      } else {
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
      }
    });
  }

  async _getRaw(path) {
    const norm = normalizePath(path);
    return this._tx('readonly', (store) => {
      if (!store) return this._memoryFallback.get(norm) || null;
      return store.get(norm);
    });
  }

  async _putRaw(record) {
    return this._tx('readwrite', (store) => {
      if (!store) {
        this._memoryFallback.set(record.path, record);
        return record;
      }
      return store.put(record);
    });
  }

  async _getAllRaw() {
    return this._tx('readonly', (store) => {
      if (!store) return Array.from(this._memoryFallback.values());
      return store.getAll();
    });
  }

  async _ensureParentFolders(filePath) {
    const parent = dirname(filePath);
    if (parent === '/') return;
    const parts = parent.split('/').filter(Boolean);
    let current = '';
    for (const seg of parts) {
      current += `/${seg}`;
      const existing = await this._getRaw(current);
      if (!existing) {
        await this._putRaw({
          path: current,
          name: seg,
          folder: dirname(current),
          is_dir: true,
          size: 0,
          mime: 'inode/directory',
          mtime: Date.now(),
          blob: null,
          source: 'vault',
        });
      }
    }
  }

  /**
   * Lists directory items in the same response shape as Bridge GET /local/finder.
   */
  async list(folderPath = '/') {
    const norm = normalizePath(folderPath);
    await this.open();

    let records = [];
    if (this._memoryFallback) {
      records = Array.from(this._memoryFallback.values()).filter((r) => r.folder === norm);
    } else {
      records = await this._tx('readonly', (store) => {
        const idx = store.index('folder');
        return idx.getAll(norm);
      });
    }

    const items = (records || []).map((r) => ({
      name: r.name,
      path: r.path,
      is_dir: Boolean(r.is_dir),
      size: r.is_dir ? 0 : Number(r.size || r.blob?.size || 0),
      mtime: normalizeTimestamp(r.mtime),
      mime: r.mime || (r.is_dir ? 'inode/directory' : guessMime(r.name)),
      source: r.source || 'vault',
    }));

    return {
      ok: true,
      path: norm,
      mode: 'vault',
      items: sortItems(items, 'mtime-desc'),
    };
  }

  async listAll() {
    const all = (await this._getAllRaw()) || [];
    return all.map((r) => ({
      name: r.name,
      path: r.path,
      folder: r.folder,
      is_dir: Boolean(r.is_dir),
      size: r.is_dir ? 0 : Number(r.size || r.blob?.size || 0),
      mtime: normalizeTimestamp(r.mtime),
      mime: r.mime || guessMime(r.name),
      source: r.source || 'vault',
    }));
  }

  async get(path) {
    return this._getRaw(path);
  }

  async getBlob(path) {
    const rec = await this._getRaw(path);
    return rec?.blob || null;
  }

  async getObjectUrl(path) {
    const norm = normalizePath(path);
    if (this._objectUrls.has(norm)) {
      return this._objectUrls.get(norm);
    }
    const blob = await this.getBlob(norm);
    if (!blob) return null;
    const url = URL.createObjectURL(blob);
    this._objectUrls.set(norm, url);
    return url;
  }

  revokeUrl(path) {
    const norm = normalizePath(path);
    const existing = this._objectUrls.get(norm);
    if (existing) {
      URL.revokeObjectURL(existing);
      this._objectUrls.delete(norm);
    }
  }

  revokeAllUrls() {
    for (const url of this._objectUrls.values()) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }
    this._objectUrls.clear();
  }

  /**
   * Saves a Blob/File/ArrayBuffer into IndexedDB Vault.
   * Supports:
   *   save('/photos/img.jpg', blob, meta?)
   *   save({ path, folder, name, blob, mime, source })
   */
  async save(pathOrRecord, maybeBlob = null, meta = {}) {
    await this.open();
    let targetPath;
    let data;
    let extra = meta || {};

    if (pathOrRecord && typeof pathOrRecord === 'object' && !(pathOrRecord instanceof Blob)) {
      const rec = pathOrRecord;
      targetPath = rec.path
        ? normalizePath(rec.path)
        : joinPath(rec.folder || '/photos', rec.name || `file_${Date.now()}.bin`);
      data = rec.blob ?? rec.data ?? maybeBlob;
      extra = { ...rec, ...extra };
    } else {
      targetPath = normalizePath(pathOrRecord);
      data = maybeBlob;
    }

    if (targetPath === '/') {
      throw new Error('Некорректный путь файла');
    }

    const name = basename(targetPath);
    const mime = extra.mime || extra.type || data?.type || guessMime(name);
    let blob;
    if (data instanceof Blob) {
      blob = data;
    } else if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
      blob = new Blob([data], { type: mime });
    } else if (typeof data === 'string') {
      blob = new Blob([data], { type: mime });
    } else {
      blob = new Blob([], { type: mime });
    }

    await this._ensureParentFolders(targetPath);

    const record = {
      path: targetPath,
      name,
      folder: dirname(targetPath),
      is_dir: false,
      size: blob.size,
      mime,
      mtime: normalizeTimestamp(extra.mtime || extra.createdAt) || Date.now(),
      blob,
      source: extra.source || 'vault',
    };

    this.revokeUrl(targetPath);
    await this._putRaw(record);

    return {
      name: record.name,
      path: record.path,
      is_dir: false,
      size: record.size,
      mtime: record.mtime,
      mime: record.mime,
      source: record.source,
    };
  }

  async saveFile(folder, filename, blob, meta = {}) {
    return this.save(joinPath(folder || '/photos', filename), blob, meta);
  }

  async put(pathOrRecord, maybeBlob, meta) {
    return this.save(pathOrRecord, maybeBlob, meta);
  }

  async addFile(folder, filename, blob, meta = {}) {
    return this.saveFile(folder, filename, blob, meta);
  }

  async mkdir(dirPath) {
    const norm = normalizePath(dirPath);
    if (norm === '/') return { ok: true, path: '/' };
    await this.open();
    await this._ensureParentFolders(norm);
    const existing = await this._getRaw(norm);
    if (!existing) {
      await this._putRaw({
        path: norm,
        name: basename(norm),
        folder: dirname(norm),
        is_dir: true,
        size: 0,
        mime: 'inode/directory',
        mtime: Date.now(),
        blob: null,
        source: 'vault',
      });
    }
    return { ok: true, path: norm };
  }

  async delete(targetPath) {
    const norm = normalizePath(targetPath);
    if (norm === '/') throw new Error('Нельзя удалить корневую папку');
    await this.open();

    const all = (await this._getAllRaw()) || [];
    const prefix = `${norm}/`;
    const toRemove = all
      .filter((r) => r.path === norm || r.path.startsWith(prefix))
      .map((r) => r.path);

    for (const p of toRemove) {
      this.revokeUrl(p);
    }

    await this._tx('readwrite', (store) => {
      if (!store) {
        for (const p of toRemove) this._memoryFallback.delete(p);
        return true;
      }
      for (const p of toRemove) {
        store.delete(p);
      }
      return true;
    });

    return { ok: true, deleted: toRemove.length };
  }

  async remove(targetPath) {
    return this.delete(targetPath);
  }

  async rename(fromPath, toPath) {
    const fromNorm = normalizePath(fromPath);
    const toNorm = normalizePath(toPath);
    if (fromNorm === toNorm) return { ok: true, path: toNorm };
    await this.open();

    const all = (await this._getAllRaw()) || [];
    const prefix = `${fromNorm}/`;
    const affected = all.filter((r) => r.path === fromNorm || r.path.startsWith(prefix));
    if (!affected.length) throw new Error('Файл не найден');

    await this._ensureParentFolders(toNorm);

    await this._tx('readwrite', (store) => {
      for (const rec of affected) {
        const newPath = rec.path === fromNorm ? toNorm : `${toNorm}${rec.path.slice(fromNorm.length)}`;
        const updated = {
          ...rec,
          path: newPath,
          name: basename(newPath),
          folder: dirname(newPath),
          mtime: Date.now(),
        };
        this.revokeUrl(rec.path);
        if (!store) {
          this._memoryFallback.delete(rec.path);
          this._memoryFallback.set(newPath, updated);
        } else {
          store.delete(rec.path);
          store.put(updated);
        }
      }
      return true;
    });

    return { ok: true, path: toNorm };
  }

  async getStats() {
    const all = (await this._getAllRaw()) || [];
    let files = 0;
    let folders = 0;
    let totalBytes = 0;
    for (const r of all) {
      if (r.is_dir) {
        folders += 1;
      } else {
        files += 1;
        totalBytes += Number(r.size || r.blob?.size || 0);
      }
    }
    return { files, folders, totalBytes };
  }

  async clear() {
    await this.open();
    this.revokeAllUrls();
    await this._tx('readwrite', (store) => {
      if (!store) {
        this._memoryFallback.clear();
        return true;
      }
      return store.clear();
    });
    if (this._memoryFallback) {
      this._seedMemoryDefaults();
    } else {
      await this._ensureDefaultFolders();
    }
    return { ok: true };
  }
}

/* -------------------------------------------------------------------------- */
/*                              FinderController                              */
/* -------------------------------------------------------------------------- */

export class FinderController {
  /**
   * Supports both:
   *   new FinderController(transport, options)
   *   new FinderController({ transport, toast, vault, ... })
   */
  constructor(transportOrOptions = {}, maybeOptions = {}) {
    const isOptionsObj =
      transportOrOptions &&
      typeof transportOrOptions === 'object' &&
      ('transport' in transportOrOptions ||
        'toast' in transportOrOptions ||
        'onToast' in transportOrOptions ||
        'vault' in transportOrOptions);

    const opts = isOptionsObj ? transportOrOptions : maybeOptions || {};
    this.transport = isOptionsObj ? transportOrOptions.transport || null : transportOrOptions || null;
    this.onToast = opts.toast || opts.onToast || opts.notify || null;
    this.vault = opts.vault instanceof BrowserVault ? opts.vault : new BrowserVault();
    this.pairToken =
      opts.pairToken ||
      this.transport?.pairToken ||
      this.transport?.token ||
      DEFAULT_PAIR_TOKEN;

    // Left pane state (Local Mac Finder / IndexedDB BrowserVault fallback)
    this.localPath = '/';
    this.localItems = [];
    this.localMode = 'vault'; // 'bridge' | 'vault'
    this.localLoading = false;
    this.localSort = 'mtime-desc';

    // Right pane state (ESP32 SD Card)
    this.sdPath = '/';
    this.sdItems = [];
    this.sdStatus = {
      mounted: false,
      card_type: 'NONE',
      total_mb: 0,
      used_mb: 0,
      free_mb: 0,
      recording: false,
      timelapse_active: false,
    };
    this.sdLoading = false;
    this.sdSort = 'mtime-desc';
    this._wasSdMounted = false;
    this._lastBridgeConnected = null;
    this._lastEspConnected = null;
    this._sdActionBusy = false;

    // Preview modal state
    this.previewState = null; // { pane: 'local'|'sd', item, url }
    this._previewBlobUrl = null;
    this._boundListeners = [];
    this._initialized = false;

    this._bindWhenReady();
  }

  /* ---------------------------- Public API ---------------------------- */

  getVault() {
    return this.vault;
  }

  /**
   * Direct helper used by RecorderController when saving browser captures into IndexedDB Vault.
   */
  async saveToVault(recordOrPath, maybeBlob = null, meta = {}) {
    const saved = await this.vault.save(recordOrPath, maybeBlob, meta);
    if (this.localMode === 'vault') {
      await this.refreshLocal();
    }
    return saved;
  }

  async refreshAll() {
    await Promise.allSettled([this.refreshLocal(), this.refreshSd()]);
  }

  async refreshLocal(targetPath = null) {
    if (typeof targetPath === 'string') {
      this.localPath = normalizePath(targetPath);
    }
    this.localLoading = true;
    this._setPaneLoading('local', true);

    if (this._isBridgeConnected()) {
      try {
        const res = await this._bridgeJson(
          `/local/finder?path=${encodeURIComponent(this.localPath)}`
        );
        const rawItems = res?.items || res?.entries || res?.files || [];
        this.localMode = 'bridge';
        this.localPath = normalizePath(res?.path || this.localPath);
        this.localItems = sortItems(
          rawItems.map((it) => normalizeItem(it, this.localPath)),
          this.localSort
        );
        this.localLoading = false;
        this._renderLocal();
        return { mode: 'bridge', path: this.localPath, items: this.localItems };
      } catch (err) {
        if (!this._isNetworkFailure(err)) {
          this.localLoading = false;
          this._renderLocalError(err.message || 'Ошибка чтения локальной папки');
          this._toast(`Локальный Finder: ${err.message}`, 'error');
          return { mode: 'bridge', path: this.localPath, items: [], error: err };
        }
        // Network error -> fall through seamlessly to IndexedDB BrowserVault
      }
    }

    try {
      this.localMode = 'vault';
      await this.vault.open();
      const res = await this.vault.list(this.localPath);
      this.localPath = normalizePath(res.path || this.localPath);
      this.localItems = sortItems(
        (res.items || []).map((it) => normalizeItem(it, this.localPath)),
        this.localSort
      );
      this.localLoading = false;
      this._renderLocal();
      return { mode: 'vault', path: this.localPath, items: this.localItems };
    } catch (err) {
      this.localLoading = false;
      this._renderLocalError(err.message || 'Ошибка чтения IndexedDB Vault');
      return { mode: 'vault', path: this.localPath, items: [], error: err };
    }
  }

  async refreshSd(targetPath = null, { includeStatus = true } = {}) {
    if (typeof targetPath === 'string') {
      this.sdPath = normalizePath(targetPath);
    }
    this.sdLoading = true;
    this._setPaneLoading('sd', true);

    if (includeStatus) {
      try {
        const statusRes = await this._espJson('/api/sd/status');
        if (statusRes) {
          this.syncFromStatus(statusRes.sd || statusRes, { autoRefreshOnMount: false });
        }
      } catch {
        // Proceed to list attempt or display offline state below
      }
    }

    try {
      const res = await this._espJson(
        `/api/sd/list?path=${encodeURIComponent(this.sdPath)}`
      );
      if (res && res.ok === false && res.error) {
        throw new Error(res.error);
      }
      const rawItems = res?.items || res?.entries || res?.files || [];
      this.sdPath = normalizePath(res?.path || this.sdPath);
      this.sdItems = sortItems(
        rawItems.map((it) => normalizeItem(it, this.sdPath)),
        this.sdSort
      );
      this.sdLoading = false;
      this._renderSd();
      return { path: this.sdPath, items: this.sdItems };
    } catch (err) {
      this.sdLoading = false;
      this.sdItems = [];
      const msg = !this._isEspConnected()
        ? 'Нет подключения к ESP32-CAM. Ожидание авто-сопряжения…'
        : !this.sdStatus.mounted
          ? 'SD-карта не смонтирована. Нажмите «Монтировать».'
          : err.message || 'Ошибка чтения SD-карты';
      this._renderSdError(msg);
      return { path: this.sdPath, items: [], error: err };
    }
  }

  /**
   * Synchronizes Right Pane SD status badge, card type, #sdStorageBar, and #sdStorageText
   * from /api/status or /api/sd/status telemetry.
   */
  syncFromStatus(sdStatus, { autoRefreshOnMount = true } = {}) {
    if (!sdStatus || typeof sdStatus !== 'object') return;
    const s = sdStatus.sd && typeof sdStatus.sd === 'object' ? sdStatus.sd : sdStatus;

    const mounted = Boolean(s.mounted);
    const totalMb =
      s.total_mb !== undefined
        ? Number(s.total_mb)
        : s.total_bytes !== undefined
          ? Number(s.total_bytes) / (1024 * 1024)
          : 0;
    const usedMb =
      s.used_mb !== undefined
        ? Number(s.used_mb)
        : s.used_bytes !== undefined
          ? Number(s.used_bytes) / (1024 * 1024)
          : 0;
    const freeMb =
      s.free_mb !== undefined ? Number(s.free_mb) : Math.max(0, totalMb - usedMb);

    this.sdStatus = {
      ...this.sdStatus,
      ...s,
      mounted,
      card_type: s.card_type || (mounted ? 'SD' : 'NONE'),
      total_mb: Number.isFinite(totalMb) ? totalMb : 0,
      used_mb: Number.isFinite(usedMb) ? usedMb : 0,
      free_mb: Number.isFinite(freeMb) ? freeMb : 0,
    };

    this._renderSdStatus();

    if (autoRefreshOnMount && mounted && !this._wasSdMounted && !this.sdLoading) {
      this.refreshSd(this.sdPath, { includeStatus: false });
    }
    this._wasSdMounted = mounted;
  }

  destroy() {
    for (const { el, type, fn, opts } of this._boundListeners) {
      el.removeEventListener(type, fn, opts);
    }
    this._boundListeners = [];
    this._revokePreviewUrl();
    this.vault.revokeAllUrls();
  }

  /* ------------------------- Transport Helpers ------------------------ */

  _getBridgeBaseUrl() {
    const t = this.transport;
    if (!t) return DEFAULT_BRIDGE_URL;
    if (typeof t.getState === 'function') {
      const st = t.getState();
      if (st?.bridgeUrl) return String(st.bridgeUrl).replace(/\/+$/, '');
    }
    if (typeof t.getBridgeUrl === 'function') {
      const u = t.getBridgeUrl();
      if (u) return String(u).replace(/\/+$/, '');
    }
    if (typeof t.bridgeUrl === 'string' && t.bridgeUrl) {
      return t.bridgeUrl.replace(/\/+$/, '');
    }
    return DEFAULT_BRIDGE_URL;
  }

  _isBridgeConnected() {
    const t = this.transport;
    if (!t) return false;
    if (typeof t.isBridgeConnected === 'function') return Boolean(t.isBridgeConnected());
    if (typeof t.isBridgeConnected === 'boolean') return t.isBridgeConnected;
    if (typeof t.getState === 'function') return Boolean(t.getState()?.bridgeConnected);
    if (typeof t.bridgeConnected === 'boolean') return t.bridgeConnected;
    return t.mode === 'bridge';
  }

  _isEspConnected() {
    const t = this.transport;
    if (!t) return false;
    if (typeof t.isEspConnected === 'function') return Boolean(t.isEspConnected());
    if (typeof t.getState === 'function') return Boolean(t.getState()?.espConnected);
    return true;
  }

  _getPairToken() {
    return (
      this.transport?.pairToken ||
      this.transport?.token ||
      this.pairToken ||
      DEFAULT_PAIR_TOKEN
    );
  }

  _buildLocalFileUrl(filePath, download = false) {
    const norm = normalizePath(filePath);
    if (this.transport && typeof this.transport.getLocalFileUrl === 'function') {
      const u = this.transport.getLocalFileUrl(norm, download);
      if (u) return u;
    }
    const base = this._getBridgeBaseUrl();
    return `${base}/local/file?path=${encodeURIComponent(norm)}${download ? '&download=1' : ''}`;
  }

  _buildSdDownloadUrl(sdPath, download = false) {
    const norm = normalizePath(sdPath);
    if (this.transport && typeof this.transport.getSdDownloadUrl === 'function') {
      const u = this.transport.getSdDownloadUrl(norm, download);
      if (u) return u;
    }
    const base = this._getBridgeBaseUrl();
    return `${base}/esp/api/sd/download?path=${encodeURIComponent(norm)}${download ? '&download=1' : ''}`;
  }

  async _bridgeJson(path, options = {}) {
    const cleanPath = path.startsWith('/') ? path : `/${path}`;
    const t = this.transport;
    if (t && typeof t.bridgeJson === 'function') {
      const data = await t.bridgeJson(cleanPath, options);
      if (data && data.ok === false) {
        throw new Error(data.error || data.message || 'Bridge error');
      }
      return data || {};
    }
    const resp =
      t && typeof t.bridgeFetch === 'function'
        ? await t.bridgeFetch(cleanPath, options)
        : await fetch(`${this._getBridgeBaseUrl()}${cleanPath}`, options);

    const text = await resp.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    if (!resp.ok || data.ok === false) {
      throw new Error(data.error || data.message || `HTTP ${resp.status}`);
    }
    return data;
  }

  async _espFetch(path, options = {}) {
    const cleanPath = path.startsWith('/') ? path : `/${path}`;
    const headers = {
      'X-Pair-Token': this._getPairToken(),
      ...(options.headers || {}),
    };
    const mergedOpts = { ...options, headers };
    const t = this.transport;
    if (t && typeof t.espFetch === 'function') {
      return t.espFetch(cleanPath, mergedOpts);
    }
    return fetch(`${this._getBridgeBaseUrl()}/esp${cleanPath}`, mergedOpts);
  }

  async _espJson(path, options = {}) {
    const cleanPath = path.startsWith('/') ? path : `/${path}`;
    const t = this.transport;
    if (t && typeof t.espJson === 'function') {
      const data = await t.espJson(cleanPath, options);
      if (data && data.ok === false) {
        throw new Error(data.error || data.message || 'ESP32 API error');
      }
      return data || {};
    }
    const resp = await this._espFetch(cleanPath, options);
    const text = await resp.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    if (!resp.ok || data.ok === false) {
      throw new Error(data.error || data.message || `HTTP ${resp.status}`);
    }
    return data;
  }

  _isNetworkFailure(err) {
    if (!err) return false;
    const msg = String(err.message || err).toLowerCase();
    return (
      err.name === 'TypeError' ||
      err.name === 'TimeoutError' ||
      msg.includes('failed to fetch') ||
      msg.includes('networkerror') ||
      msg.includes('load failed') ||
      msg.includes('not connected') ||
      msg.includes('econnrefused')
    );
  }

  /* --------------------------- DOM Wiring ----------------------------- */

  _el(...selectors) {
    if (typeof document === 'undefined') return null;
    for (const sel of selectors) {
      if (!sel) continue;
      const found =
        sel.startsWith('#') || sel.startsWith('.') || sel.startsWith('[')
          ? document.querySelector(sel)
          : document.getElementById(sel);
      if (found) return found;
    }
    return null;
  }

  _on(el, type, fn, opts) {
    if (!el) return;
    el.addEventListener(type, fn, opts);
    this._boundListeners.push({ el, type, fn, opts });
  }

  _bindWhenReady() {
    if (typeof document === 'undefined') return;
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => this._initDom(), { once: true });
    } else {
      this._initDom();
    }
  }

  _initDom() {
    if (this._initialized) return;
    this._initialized = true;

    this._bindLocalControls();
    this._bindSdControls();
    this._bindPreviewModal();
    this._bindFormatModal();
    this._bindTransportEvents();
    this._renderSdStatus();
  }

  _bindTransportEvents() {
    const t = this.transport;
    if (!t || typeof t.addEventListener !== 'function') return;

    this._on(t, 'state', (ev) => {
      const st = ev?.detail;
      if (!st) return;

      const bridgeNow = Boolean(st.bridgeConnected);
      const espNow = Boolean(st.espConnected);

      if (st.latestStatus?.sd) {
        this.syncFromStatus(st.latestStatus.sd);
      }

      if (this._lastBridgeConnected !== bridgeNow) {
        this._lastBridgeConnected = bridgeNow;
        this.refreshLocal();
      }
      if (this._lastEspConnected !== espNow) {
        this._lastEspConnected = espNow;
        if (espNow) {
          this.refreshSd();
        } else {
          this._renderSdStatus();
        }
      }
    });

    this._on(t, 'event', (ev) => {
      const detail = ev?.detail;
      if (!detail || typeof detail !== 'object') return;
      const sdObj = detail.data?.sd || detail.esp_status?.sd || detail.status?.sd || detail.sd;
      if (sdObj && typeof sdObj === 'object') {
        this.syncFromStatus(sdObj);
      }
    });
  }

  _bindLocalControls() {
    this._on(this._el('#btnLocalRefresh'), 'click', () => this.refreshLocal());
    this._on(this._el('#btnLocalMkdir'), 'click', () => this._handleLocalMkdir());

    const uploadBtn = this._el('#btnLocalUpload');
    const uploadInput = this._el('#localUploadInput');
    if (uploadBtn) {
      this._on(uploadBtn, 'click', () => {
        if (uploadInput) {
          uploadInput.value = '';
          uploadInput.click();
        } else {
          const dyn = document.createElement('input');
          dyn.type = 'file';
          dyn.multiple = true;
          dyn.onchange = () => {
            if (dyn.files?.length) this._handleLocalUpload(dyn.files);
          };
          dyn.click();
        }
      });
    }
    if (uploadInput) {
      this._on(uploadInput, 'change', () => {
        if (uploadInput.files?.length) {
          this._handleLocalUpload(uploadInput.files);
          uploadInput.value = '';
        }
      });
    }

    // "Открыть в Finder" / reveal current folder in macOS Finder
    this._on(
      this._el('#btnLocalOpenFolder'),
      'click',
      () => this._revealInFinder(this.localPath)
    );

    const localCrumb = this._el('#localBreadcrumb');
    if (localCrumb) {
      this._on(localCrumb, 'click', (e) => {
        const btn = e.target.closest('[data-path]');
        if (!btn) return;
        this.refreshLocal(btn.dataset.path);
      });
    }

    const localList = this._el('#localFileList');
    if (localList) {
      this._on(localList, 'click', (e) => this._handleLocalListClick(e));

      // Drag-and-drop file upload straight into Local Finder / Vault
      this._on(localList, 'dragover', (e) => {
        e.preventDefault();
        localList.classList.add('finder-drop-active');
      });
      this._on(localList, 'dragleave', () => {
        localList.classList.remove('finder-drop-active');
      });
      this._on(localList, 'drop', (e) => {
        e.preventDefault();
        localList.classList.remove('finder-drop-active');
        if (e.dataTransfer?.files?.length) {
          this._handleLocalUpload(e.dataTransfer.files);
        }
      });
    }
  }

  _bindSdControls() {
    this._on(this._el('#btnSdRefresh'), 'click', () => this.refreshSd());
    this._on(this._el('#btnSdMount'), 'click', () => this.mountSd());
    this._on(this._el('#btnSdFormat'), 'click', () => this._openFormatModal());

    const sdCrumb = this._el('#sdBreadcrumb');
    if (sdCrumb) {
      this._on(sdCrumb, 'click', (e) => {
        const btn = e.target.closest('[data-path]');
        if (!btn) return;
        this.refreshSd(btn.dataset.path, { includeStatus: false });
      });
    }

    const sdList = this._el('#sdFileList');
    if (sdList) {
      this._on(sdList, 'click', (e) => this._handleSdListClick(e));
    }
  }

  _bindPreviewModal() {
    const modal = this._el('#previewModal');
    if (!modal) return;

    this._on(modal, 'click', (e) => {
      if (
        e.target === modal ||
        e.target.closest('#previewCloseBtn, [data-close-modal], .modal-close')
      ) {
        this.closePreview();
      }
    });

    this._on(document, 'keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (this.previewState) {
        this.closePreview();
      } else {
        const fmtModal = this._el('#formatModal');
        if (fmtModal && !fmtModal.classList.contains('hidden')) {
          this._closeFormatModal();
        }
      }
    });
  }

  _bindFormatModal() {
    const modal = this._el('#formatModal');
    if (!modal) return;

    const input = modal.querySelector('#formatConfirmInput');
    const confirmBtn = modal.querySelector('#btnConfirmFormat');
    const cancelBtn = modal.querySelector('#btnCancelFormat');

    const updateBtn = () => {
      if (!confirmBtn || !input) return;
      confirmBtn.disabled = input.value.trim() !== 'FORMAT_SD' || this._sdActionBusy;
    };

    if (input) {
      this._on(input, 'input', updateBtn);
      this._on(input, 'keydown', (e) => {
        if (e.key === 'Enter' && input.value.trim() === 'FORMAT_SD' && !this._sdActionBusy) {
          e.preventDefault();
          this.formatSd();
        }
      });
    }

    if (confirmBtn) {
      confirmBtn.disabled = true;
      this._on(confirmBtn, 'click', () => this.formatSd());
    }

    if (cancelBtn) {
      this._on(cancelBtn, 'click', () => {
        if (!this._sdActionBusy) this._closeFormatModal();
      });
    }

    this._on(modal, 'click', (e) => {
      if (e.target === modal && !this._sdActionBusy) {
        this._closeFormatModal();
      }
    });
  }

  /* ------------------------ Local Pane Actions ------------------------ */

  async _handleLocalListClick(e) {
    const actBtn = e.target.closest('[data-action]');
    const row = e.target.closest('[data-path]');
    if (!row) return;

    const item = this.localItems.find((it) => it.path === row.dataset.path);
    if (!item) return;

    if (actBtn) {
      e.stopPropagation();
      const action = actBtn.dataset.action;
      if (action === 'preview') await this.openPreview('local', item);
      else if (action === 'download') await this._downloadLocalItem(item);
      else if (action === 'reveal') await this._revealInFinder(item.path);
      else if (action === 'delete') await this._deleteLocalItem(item);
      else if (action === 'open-dir') await this.refreshLocal(item.path);
      return;
    }

    if (item.is_dir) {
      await this.refreshLocal(item.path);
    } else {
      await this.openPreview('local', item);
    }
  }

  async _handleLocalMkdir() {
    const raw = window.prompt('Имя новой папки (Локальный Finder):', '');
    if (!raw) return;
    const safe = sanitizeSegment(raw);
    if (!safe) {
      this._toast('Некорректное имя папки', 'warning');
      return;
    }
    const targetPath = joinPath(this.localPath, safe);

    try {
      if (this.localMode === 'bridge' && this._isBridgeConnected()) {
        await this._bridgeJson('/local/mkdir', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: targetPath }),
        });
      } else {
        await this.vault.mkdir(targetPath);
      }
      this._toast(`Папка «${safe}» создана`, 'success');
      await this.refreshLocal();
    } catch (err) {
      this._toast(`Не удалось создать папку: ${err.message}`, 'error');
    }
  }

  async _handleLocalUpload(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;

    let uploaded = 0;
    let failed = 0;

    for (const file of files) {
      const safeName = sanitizeSegment(file.name) || `upload_${Date.now()}.bin`;
      const targetPath = joinPath(this.localPath, safeName);
      try {
        if (this.localMode === 'bridge' && this._isBridgeConnected()) {
          await this._bridgeJson(
            `/local/upload?path=${encodeURIComponent(targetPath)}`,
            {
              method: 'POST',
              headers: { 'Content-Type': file.type || 'application/octet-stream' },
              body: file,
              timeoutMs: 60000,
            }
          );
        } else {
          await this.vault.save(targetPath, file, {
            mime: file.type || guessMime(safeName),
            source: 'upload',
          });
        }
        uploaded += 1;
      } catch {
        failed += 1;
      }
    }

    if (uploaded > 0) {
      this._toast(
        failed ? `Загружено: ${uploaded}, ошибок: ${failed}` : `Загружено файлов: ${uploaded}`,
        failed ? 'warning' : 'success'
      );
    } else if (failed > 0) {
      this._toast('Ошибка загрузки файлов', 'error');
    }
    await this.refreshLocal();
  }

  async _downloadLocalItem(item) {
    if (!item || item.is_dir) return;
    try {
      if (this.localMode === 'bridge' && this._isBridgeConnected()) {
        triggerBrowserDownload(this._buildLocalFileUrl(item.path, true), item.name);
      } else {
        const blob = await this.vault.getBlob(item.path);
        if (!blob) throw new Error('Файл не найден в IndexedDB Vault');
        const url = URL.createObjectURL(blob);
        triggerBrowserDownload(url, item.name);
        setTimeout(() => URL.revokeObjectURL(url), 5000);
      }
    } catch (err) {
      this._toast(`Ошибка скачивания: ${err.message}`, 'error');
    }
  }

  async _revealInFinder(targetPath) {
    if (this.localMode !== 'bridge' || !this._isBridgeConnected()) {
      this._toast('«Показать в Finder» работает при подключённом Mac Bridge', 'warning');
      return;
    }
    try {
      await this._bridgeJson('/local/reveal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: normalizePath(targetPath) }),
      });
      this._toast('Показано в macOS Finder', 'success');
    } catch (err) {
      this._toast(`Не удалось открыть Finder: ${err.message}`, 'error');
    }
  }

  async _deleteLocalItem(item) {
    if (!item) return false;
    const label = item.is_dir ? `папку «${item.name}»` : `файл «${item.name}»`;
    if (!window.confirm(`Удалить ${label} из локального хранилища?`)) {
      return false;
    }
    try {
      if (this.localMode === 'bridge' && this._isBridgeConnected()) {
        await this._bridgeJson(`/local/file?path=${encodeURIComponent(item.path)}`, {
          method: 'DELETE',
        });
      } else {
        await this.vault.delete(item.path);
      }
      this._toast(`Удалено: ${item.name}`, 'success');
      await this.refreshLocal();
      return true;
    } catch (err) {
      this._toast(`Ошибка удаления: ${err.message}`, 'error');
      return false;
    }
  }

  /* ------------------------- SD Pane Actions -------------------------- */

  async _handleSdListClick(e) {
    const actBtn = e.target.closest('[data-action]');
    const row = e.target.closest('[data-path]');
    if (!row) return;

    const item = this.sdItems.find((it) => it.path === row.dataset.path);
    if (!item) return;

    if (actBtn) {
      e.stopPropagation();
      const action = actBtn.dataset.action;
      if (action === 'preview') await this.openPreview('sd', item);
      else if (action === 'download') this._downloadSdItem(item);
      else if (action === 'sync') await this._syncSdItemToLocal(item, actBtn);
      else if (action === 'delete') await this._deleteSdItem(item);
      else if (action === 'open-dir') await this.refreshSd(item.path, { includeStatus: false });
      return;
    }

    if (item.is_dir) {
      await this.refreshSd(item.path, { includeStatus: false });
    } else {
      await this.openPreview('sd', item);
    }
  }

  _downloadSdItem(item) {
    if (!item || item.is_dir) return;
    triggerBrowserDownload(this._buildSdDownloadUrl(item.path, true), item.name);
  }

  _inferLocalTargetFolder(sdItem) {
    if (this.localPath && this.localPath !== '/') {
      return this.localPath;
    }
    const p = sdItem.path.toLowerCase();
    if (p.startsWith('/timelapses/')) return '/timelapses';
    if (p.startsWith('/videos/')) return '/videos';
    if (p.startsWith('/photos/')) return '/photos';
    const kind = getFileKind(sdItem.name);
    if (kind === 'video') return '/videos';
    if (kind === 'image') return '/photos';
    return '/photos';
  }

  async _syncSdItemToLocal(item, triggerBtn = null) {
    if (!item || item.is_dir) return;
    const localFolder = this._inferLocalTargetFolder(item);

    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.dataset.origText = triggerBtn.textContent;
      triggerBtn.textContent = '…';
    }

    try {
      if (this._isBridgeConnected()) {
        const res = await this._bridgeJson('/local/sync-from-sd', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sd_path: item.path,
            local_folder: localFolder,
          }),
          timeoutMs: 120000,
        });
        const savedPath = res.local_path || res.path || joinPath(localFolder, item.name);
        this._toast(`Выгружено в локальный Finder: ${basename(savedPath)}`, 'success');
      } else {
        const resp = await this._espFetch(
          `/api/sd/download?path=${encodeURIComponent(item.path)}`,
          { timeoutMs: 120000 }
        );
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const blob = await resp.blob();
        const destPath = joinPath(localFolder, item.name);
        await this.vault.save(destPath, blob, {
          mime: blob.type || guessMime(item.name),
          mtime: item.mtime || Date.now(),
          source: 'sd-sync',
        });
        this._toast(`Сохранено в IndexedDB Vault: ${destPath}`, 'success');
      }

      await this.refreshLocal();
    } catch (err) {
      this._toast(`Ошибка выгрузки с SD: ${err.message}`, 'error');
    } finally {
      if (triggerBtn) {
        triggerBtn.disabled = false;
        if (triggerBtn.dataset.origText !== undefined) {
          triggerBtn.textContent = triggerBtn.dataset.origText;
        }
      }
    }
  }

  async _deleteSdItem(item) {
    if (!item) return false;
    const label = item.is_dir ? `папку «${item.name}»` : `файл «${item.name}»`;
    if (!window.confirm(`Удалить ${label} с SD-карты ESP32?`)) {
      return false;
    }
    try {
      await this._espJson(`/api/sd/file?path=${encodeURIComponent(item.path)}`, {
        method: 'DELETE',
      });
      this._toast(`Удалено с SD: ${item.name}`, 'success');
      await this.refreshSd(this.sdPath, { includeStatus: true });
      return true;
    } catch (err) {
      this._toast(`Ошибка удаления с SD: ${err.message}`, 'error');
      return false;
    }
  }

  async mountSd() {
    if (this._sdActionBusy) return;
    this._sdActionBusy = true;
    const btn = this._el('#btnSdMount');
    if (btn) btn.disabled = true;

    try {
      const res = await this._espJson('/api/sd/mount', { method: 'POST' });
      const sd = res.sd || res;
      this.syncFromStatus(sd, { autoRefreshOnMount: false });
      this.sdPath = '/';
      if (sd.mounted !== false) {
        this._toast('SD-карта смонтирована (1-bit SD_MMC)', 'success');
        await this.refreshSd('/', { includeStatus: false });
      } else {
        this._toast('SD-карта не обнаружена в слоте ESP32-CAM', 'warning');
        this._renderSdError('SD-карта не обнаружена');
      }
    } catch (err) {
      this._toast(`Ошибка монтирования SD: ${err.message}`, 'error');
    } finally {
      this._sdActionBusy = false;
      if (btn) btn.disabled = false;
    }
  }

  /* --------------------- Safe FAT32 Format Modal ---------------------- */

  _openFormatModal() {
    const modal = this._el('#formatModal');
    if (!modal) return;
    const input = modal.querySelector('#formatConfirmInput');
    const confirmBtn = modal.querySelector('#btnConfirmFormat');
    let statusEl = modal.querySelector('.format-status-msg');
    if (!statusEl) {
      statusEl = document.createElement('div');
      statusEl.className = 'format-status-msg';
      modal.querySelector('.modal-body')?.appendChild(statusEl);
    }

    if (input) {
      input.value = '';
      input.disabled = false;
    }
    if (confirmBtn) {
      confirmBtn.disabled = true;
      if (confirmBtn.dataset.origText) {
        confirmBtn.textContent = confirmBtn.dataset.origText;
      }
    }
    statusEl.textContent = '';

    modal.classList.remove('hidden');
    if (input) setTimeout(() => input.focus(), 40);
  }

  _closeFormatModal() {
    const modal = this._el('#formatModal');
    if (modal) modal.classList.add('hidden');
  }

  async formatSd() {
    if (this._sdActionBusy) return;
    const modal = this._el('#formatModal');
    const input = modal?.querySelector('#formatConfirmInput');
    const confirmBtn = modal?.querySelector('#btnConfirmFormat');
    const statusEl = modal?.querySelector('.format-status-msg');

    if (!input || input.value.trim() !== 'FORMAT_SD') {
      if (statusEl) statusEl.textContent = 'Введите точно FORMAT_SD для подтверждения.';
      return;
    }

    this._sdActionBusy = true;
    if (confirmBtn) {
      confirmBtn.disabled = true;
      confirmBtn.dataset.origText = confirmBtn.dataset.origText || confirmBtn.textContent;
      confirmBtn.textContent = 'Форматирование FAT32…';
    }
    input.disabled = true;
    if (statusEl) {
      statusEl.textContent =
        'Форматирование SD-карты в FAT32… Не отключайте питание ESP32-CAM.';
    }

    try {
      const token = this._getPairToken();
      const res = await this._espJson('/api/sd/format', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Pair-Token': token,
        },
        body: JSON.stringify({
          confirm: 'FORMAT_SD',
          token,
        }),
        timeoutMs: 60000,
      });

      this._toast('SD-карта успешно отформатирована в FAT32', 'success');
      if (res.sd) {
        this.syncFromStatus(res.sd, { autoRefreshOnMount: false });
      }
      this.sdPath = '/';
      this._closeFormatModal();
      await this.refreshSd('/', { includeStatus: true });
    } catch (err) {
      const msg = err.message || 'Ошибка форматирования SD-карты';
      if (statusEl) statusEl.textContent = `Ошибка: ${msg}`;
      this._toast(`Форматирование SD: ${msg}`, 'error');
    } finally {
      this._sdActionBusy = false;
      input.disabled = false;
      if (confirmBtn) {
        if (confirmBtn.dataset.origText) {
          confirmBtn.textContent = confirmBtn.dataset.origText;
        }
        confirmBtn.disabled = input.value.trim() !== 'FORMAT_SD';
      }
    }
  }

  /* --------------------------- Preview Modal -------------------------- */

  async openPreview(pane, item) {
    if (!item || item.is_dir) return;
    const modal = this._el('#previewModal');
    if (!modal) return;
    this._revokePreviewUrl();

    const titleEl = modal.querySelector('#previewTitle');
    const bodyEl = modal.querySelector('#previewBody');
    const downloadEl = modal.querySelector('#previewDownloadBtn');

    if (titleEl) titleEl.textContent = item.name;

    let mediaUrl = '';
    let downloadUrl = '';

    try {
      if (pane === 'local') {
        if (this.localMode === 'bridge' && this._isBridgeConnected()) {
          mediaUrl = this._buildLocalFileUrl(item.path, false);
          downloadUrl = this._buildLocalFileUrl(item.path, true);
        } else {
          const blob = await this.vault.getBlob(item.path);
          if (!blob) throw new Error('Файл не найден в IndexedDB Vault');
          mediaUrl = URL.createObjectURL(blob);
          this._previewBlobUrl = mediaUrl;
          downloadUrl = mediaUrl;
        }
      } else {
        mediaUrl = this._buildSdDownloadUrl(item.path, false);
        downloadUrl = this._buildSdDownloadUrl(item.path, true);
      }
    } catch (err) {
      this._toast(`Ошибка предпросмотра: ${err.message}`, 'error');
      return;
    }

    this.previewState = { pane, item, url: mediaUrl };

    if (downloadEl) {
      downloadEl.href = downloadUrl;
      downloadEl.setAttribute('download', item.name);
    }

    if (bodyEl) {
      const kind = getFileKind(item.name);
      const ext = getExtension(item.name);
      const sourceLabel =
        pane === 'sd'
          ? 'SD-карта ESP32'
          : this.localMode === 'bridge'
            ? 'Локальный Finder (Mac)'
            : 'IndexedDB Vault';

      bodyEl.innerHTML = '';

      if (kind === 'image') {
        const img = document.createElement('img');
        img.src = mediaUrl;
        img.alt = item.name;
        bodyEl.appendChild(img);
      } else if (kind === 'video') {
        const video = document.createElement('video');
        video.controls = true;
        video.playsInline = true;
        video.preload = 'metadata';
        video.src = mediaUrl;
        bodyEl.appendChild(video);

        if (ext === 'avi') {
          const note = document.createElement('div');
          note.className = 'preview-note';
          note.textContent =
            'MJPEG AVI может не поддерживаться встроенным видеоплеером браузера — скачайте файл или выгрузите его в локальный Finder.';
          bodyEl.appendChild(note);
        }
      } else if (kind === 'audio') {
        const audio = document.createElement('audio');
        audio.controls = true;
        audio.src = mediaUrl;
        bodyEl.appendChild(audio);
      } else if (kind === 'text') {
        const pre = document.createElement('pre');
        pre.className = 'preview-text-pre';
        pre.textContent = 'Загрузка содержимого…';
        bodyEl.appendChild(pre);
        fetch(mediaUrl)
          .then((r) => r.text())
          .then((txt) => {
            pre.textContent =
              txt.length > 65536 ? `${txt.slice(0, 65536)}\n… (обрезано)` : txt;
          })
          .catch(() => {
            pre.textContent = 'Не удалось загрузить текстовый файл.';
          });
      } else {
        const box = document.createElement('div');
        box.className = 'empty-state';
        box.innerHTML = `Предпросмотр для <strong>${escapeHtml(item.name)}</strong> недоступен (${escapeHtml(formatBytes(item.size))}).`;
        bodyEl.appendChild(box);
      }

      const metaBar = document.createElement('div');
      metaBar.className = 'preview-meta-bar';
      metaBar.textContent = `${sourceLabel} · ${item.path} · ${formatBytes(item.size)} · ${formatDate(item.mtime)}`;
      bodyEl.appendChild(metaBar);
    }

    modal.classList.remove('hidden');
  }

  closePreview() {
    const modal = this._el('#previewModal');
    if (modal) {
      modal.querySelectorAll('video, audio').forEach((media) => {
        try {
          media.pause();
          media.removeAttribute('src');
          media.load();
        } catch {
          // ignore
        }
      });
      modal.classList.add('hidden');
    }
    this._revokePreviewUrl();
    this.previewState = null;
  }

  _revokePreviewUrl() {
    if (this._previewBlobUrl) {
      try {
        URL.revokeObjectURL(this._previewBlobUrl);
      } catch {
        // ignore
      }
      this._previewBlobUrl = null;
    }
  }

  /* ---------------------------- Rendering ----------------------------- */

  _setPaneLoading(pane, isLoading) {
    const listEl = this._el(pane === 'local' ? '#localFileList' : '#sdFileList');
    if (!listEl) return;
    listEl.classList.toggle('is-loading', Boolean(isLoading));
    if (isLoading && !listEl.children.length) {
      listEl.innerHTML = `<div class="empty-state">Загрузка…</div>`;
    }
  }

  _renderBreadcrumbs(container, currentPath, rootLabel) {
    if (!container) return;
    const norm = normalizePath(currentPath);
    const parts = norm === '/' ? [] : norm.split('/').filter(Boolean);
    const crumbs = [{ label: rootLabel, path: '/' }];
    let acc = '';
    for (const seg of parts) {
      acc += `/${seg}`;
      crumbs.push({ label: seg, path: acc });
    }

    container.innerHTML = crumbs
      .map((c, idx) => {
        const isCurrent = idx === crumbs.length - 1;
        const sep = idx > 0 ? `<span class="crumb-sep">/</span>` : '';
        return `${sep}<button type="button" class="crumb-btn${isCurrent ? ' is-current' : ''}" data-path="${escapeHtml(c.path)}">${escapeHtml(c.label)}</button>`;
      })
      .join('');
  }

  _renderLocalHeader() {
    const modeBadge = this._el('#localFinderModeBadge');
    if (modeBadge) {
      if (this.localMode === 'bridge') {
        modeBadge.textContent = 'Mac Bridge';
        modeBadge.className = 'pill is-cyan mono';
      } else {
        modeBadge.textContent = 'BrowserVault (IDB)';
        modeBadge.className = 'pill is-amber mono';
      }
    }

    const revealBtn = this._el('#btnLocalOpenFolder');
    if (revealBtn) {
      revealBtn.disabled = this.localMode !== 'bridge';
      revealBtn.title =
        this.localMode === 'bridge'
          ? 'Показать текущую папку в macOS Finder'
          : 'Доступно при подключённом Mac Bridge';
    }

    this._renderBreadcrumbs(
      this._el('#localBreadcrumb'),
      this.localPath,
      this.localMode === 'bridge' ? 'recordings' : 'Vault'
    );
  }

  _renderLocal() {
    this._renderLocalHeader();
    const listEl = this._el('#localFileList');
    if (!listEl) return;
    listEl.classList.remove('is-loading');

    if (!this.localItems.length) {
      listEl.innerHTML = `<div class="empty-state">${
        this.localMode === 'bridge'
          ? 'Папка пуста. Сделайте снимок, запись или перетащите файлы сюда.'
          : 'IndexedDB BrowserVault пуст. Сделайте снимок или выгрузите файлы с SD-карты.'
      }</div>`;
      return;
    }

    const isBridge = this.localMode === 'bridge';

    listEl.innerHTML = this.localItems
      .map((item) => {
        const kind = getFileKind(item.name, item.is_dir);
        const ext = getExtension(item.name);

        let thumbHtml;
        if (kind === 'image' && isBridge) {
          const thumbUrl = this._buildLocalFileUrl(item.path, false);
          thumbHtml = `<img class="finder-thumb" src="${escapeHtml(thumbUrl)}" alt="${escapeHtml(item.name)}" loading="lazy">`;
        } else if (kind === 'image' && !isBridge) {
          thumbHtml = `<img class="finder-thumb" data-vault-thumb="${escapeHtml(item.path)}" alt="${escapeHtml(item.name)}" loading="lazy">`;
        } else {
          thumbHtml = `${fileIconSvg(kind)}${!item.is_dir && ext ? `<span class="finder-ext-badge">${escapeHtml(ext)}</span>` : ''}`;
        }

        const actionsHtml = item.is_dir
          ? `
            <button type="button" class="btn btn-sm btn-ghost" data-action="open-dir" title="Открыть папку">Открыть</button>
            ${isBridge ? `<button type="button" class="btn btn-sm btn-ghost" data-action="reveal" title="Показать в Finder">Finder</button>` : ''}
            <button type="button" class="btn btn-sm btn-danger" data-action="delete" title="Удалить">✕</button>
          `
          : `
            <button type="button" class="btn btn-sm btn-ghost" data-action="preview" title="Предпросмотр">👁</button>
            <button type="button" class="btn btn-sm btn-ghost" data-action="download" title="Скачать">⬇</button>
            ${isBridge ? `<button type="button" class="btn btn-sm" data-action="reveal" title="Показать в Finder">Finder</button>` : ''}
            <button type="button" class="btn btn-sm btn-danger" data-action="delete" title="Удалить">✕</button>
          `;

        return `
          <div class="file-row" data-path="${escapeHtml(item.path)}" data-dir="${item.is_dir ? '1' : '0'}">
            <div class="file-main">
              <div class="finder-thumb-wrap is-${kind}">${thumbHtml}</div>
              <div class="file-info">
                <div class="file-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</div>
                <div class="file-meta">${item.is_dir ? 'Папка' : escapeHtml(formatBytes(item.size))} · ${escapeHtml(formatDate(item.mtime))}</div>
              </div>
            </div>
            <div class="file-actions">${actionsHtml}</div>
          </div>
        `;
      })
      .join('');

    if (!isBridge) {
      this._hydrateVaultThumbnails(listEl);
    }
  }

  _renderLocalError(message) {
    this._renderLocalHeader();
    const listEl = this._el('#localFileList');
    if (listEl) {
      listEl.classList.remove('is-loading');
      listEl.innerHTML = `<div class="empty-state">${escapeHtml(message)}</div>`;
    }
  }

  async _hydrateVaultThumbnails(listEl) {
    const imgs = listEl.querySelectorAll('img[data-vault-thumb]');
    for (const img of imgs) {
      const path = img.dataset.vaultThumb;
      try {
        const url = await this.vault.getObjectUrl(path);
        if (url && img.isConnected) {
          img.src = url;
        }
      } catch {
        // ignore broken thumbnail cleanly
      }
    }
  }

  _renderSdStatus() {
    const { mounted, card_type, total_mb, used_mb, free_mb, recording, timelapse_active } =
      this.sdStatus;

    const statusBadge = this._el('#sdStatusBadge');
    if (statusBadge) {
      if (mounted && recording) {
        statusBadge.textContent = `Запись · ${card_type || 'SD'}`;
        statusBadge.className = 'pill is-crimson mono';
      } else if (mounted && timelapse_active) {
        statusBadge.textContent = `Таймлапс · ${card_type || 'SD'}`;
        statusBadge.className = 'pill is-amber mono';
      } else if (mounted) {
        statusBadge.textContent = `Смонтирована · ${card_type || 'SD'}`;
        statusBadge.className = 'pill is-emerald mono';
      } else {
        statusBadge.textContent = 'Не смонтирована';
        statusBadge.className = 'pill mono';
      }
    }

    const pct =
      mounted && total_mb > 0 ? Math.min(100, Math.max(0, (used_mb / total_mb) * 100)) : 0;

    const barEl = this._el('#sdStorageBar');
    if (barEl) {
      if (barEl.tagName === 'PROGRESS') {
        barEl.max = 100;
        barEl.value = pct;
      } else {
        barEl.style.width = `${pct.toFixed(1)}%`;
      }
      barEl.classList.toggle('storage-warn', pct >= 80 && pct < 92);
      barEl.classList.toggle('storage-danger', pct >= 92);
    }

    const textEl = this._el('#sdStorageText');
    if (textEl) {
      if (mounted && total_mb > 0) {
        textEl.textContent = `${formatMb(used_mb)} / ${formatMb(total_mb)} (${pct.toFixed(1)}%) · свободно ${formatMb(free_mb)}`;
      } else if (mounted) {
        textEl.textContent = `Смонтирована (${card_type || 'SD'})`;
      } else {
        textEl.textContent = 'SD-карта не смонтирована';
      }
    }

    const fmtBtn = this._el('#btnSdFormat');
    if (fmtBtn) {
      fmtBtn.disabled = Boolean(recording || timelapse_active);
    }
  }

  _renderSd() {
    this._renderSdStatus();
    this._renderBreadcrumbs(this._el('#sdBreadcrumb'), this.sdPath, 'SD');

    const listEl = this._el('#sdFileList');
    if (!listEl) return;
    listEl.classList.remove('is-loading');

    if (!this.sdItems.length) {
      listEl.innerHTML = `<div class="empty-state">${
        this.sdStatus.mounted
          ? 'Папка на SD-карте пуста.'
          : 'SD-карта не смонтирована. Нажмите «Монтировать».'
      }</div>`;
      return;
    }

    const syncTitle = this._isBridgeConnected()
      ? 'Выгрузить в локальный Finder'
      : 'Сохранить в IndexedDB Vault';

    listEl.innerHTML = this.sdItems
      .map((item) => {
        const kind = getFileKind(item.name, item.is_dir);
        const ext = getExtension(item.name);
        const iconHtml = `${fileIconSvg(kind)}${!item.is_dir && ext ? `<span class="finder-ext-badge">${escapeHtml(ext)}</span>` : ''}`;

        const actionsHtml = item.is_dir
          ? `
            <button type="button" class="btn btn-sm btn-ghost" data-action="open-dir" title="Открыть папку">Открыть</button>
            <button type="button" class="btn btn-sm btn-danger" data-action="delete" title="Удалить с SD">✕</button>
          `
          : `
            <button type="button" class="btn btn-sm btn-ghost" data-action="preview" title="Предпросмотр">👁</button>
            <button type="button" class="btn btn-sm btn-ghost" data-action="download" title="Скачать с SD">⬇</button>
            <button type="button" class="btn btn-sm" data-action="sync" title="${escapeHtml(syncTitle)}">⬅ В Finder</button>
            <button type="button" class="btn btn-sm btn-danger" data-action="delete" title="Удалить с SD">✕</button>
          `;

        return `
          <div class="file-row" data-path="${escapeHtml(item.path)}" data-dir="${item.is_dir ? '1' : '0'}">
            <div class="file-main">
              <div class="finder-thumb-wrap is-${kind}">${iconHtml}</div>
              <div class="file-info">
                <div class="file-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</div>
                <div class="file-meta">${item.is_dir ? 'Папка' : escapeHtml(formatBytes(item.size))} · ${escapeHtml(formatDate(item.mtime))}</div>
              </div>
            </div>
            <div class="file-actions">${actionsHtml}</div>
          </div>
        `;
      })
      .join('');
  }

  _renderSdError(message) {
    this._renderSdStatus();
    this._renderBreadcrumbs(this._el('#sdBreadcrumb'), this.sdPath, 'SD');
    const listEl = this._el('#sdFileList');
    if (listEl) {
      listEl.classList.remove('is-loading');
      listEl.innerHTML = `<div class="empty-state">${escapeHtml(message)}</div>`;
    }
  }

  /* --------------------------- Notifications -------------------------- */

  _toast(message, type = 'info') {
    if (typeof this.onToast === 'function') {
      try {
        this.onToast(message, type);
        return;
      } catch {
        // fallback below
      }
    }
    if (typeof window !== 'undefined' && typeof window.showToast === 'function') {
      window.showToast(message, type);
      return;
    }
    const container = this._el('#toastContainer');
    if (container) {
      const el = document.createElement('div');
      el.className = `toast ${type}`;
      el.textContent = message;
      container.appendChild(el);
      setTimeout(() => el.remove(), 3800);
      return;
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('studio:toast', { detail: { message, type } }));
    }
  }
}

export default FinderController;
