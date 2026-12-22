import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import http from 'node:http';

export const DEFAULT_RECORDINGS_DIR = '/Users/nikitasyzdykov/Desktop/esp/recordings';

const MIME_TYPES = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mjpeg': 'video/x-motion-jpeg',
  '.mjpg': 'video/x-motion-jpeg',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.pcm': 'application/octet-stream',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
};

export function getMimeType(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

function makeHttpError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function parseHostPort(hostSpec, defaultPort = 80) {
  const cleaned = String(hostSpec || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '');
  if (!cleaned || /[\s@\\]/.test(cleaned)) {
    throw makeHttpError('Invalid ESP host/IP address', 400);
  }
  const colonIdx = cleaned.lastIndexOf(':');
  if (colonIdx > 0 && cleaned.indexOf(':') === colonIdx) {
    const host = cleaned.slice(0, colonIdx);
    const port = Number.parseInt(cleaned.slice(colonIdx + 1), 10);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw makeHttpError('Invalid ESP host:port', 400);
    }
    return { host, port };
  }
  return { host: cleaned, port: defaultPort };
}

function buildContentDisposition(disposition, filename) {
  const fallback = String(filename || 'download')
    .replace(/[\r\n"]/g, '_')
    .replace(/[^\x20-\x7E]/g, '_');
  const encoded = encodeURIComponent(String(filename || 'download'));
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

export class LocalFinder {
  constructor(recordingsDir = DEFAULT_RECORDINGS_DIR) {
    this.recordingsDir = path.resolve(recordingsDir || DEFAULT_RECORDINGS_DIR);
    fs.mkdirSync(this.recordingsDir, { recursive: true });
    this.rootReal = fs.realpathSync(this.recordingsDir);
  }

  /**
   * Resolves a user-supplied relative path strictly within recordingsDir.
   * Blocks null bytes, directory traversal (`..`), and symlink escapes.
   */
  resolveSafe(relPath = '/') {
    if (relPath === undefined || relPath === null || relPath === '') {
      return { absPath: this.rootReal, relPath: '/' };
    }

    const raw = String(relPath);
    if (raw.includes('\0')) {
      throw makeHttpError('Invalid path: null byte not allowed', 400);
    }

    // Normalize separators to POSIX and strip leading slashes so path.resolve stays rooted
    const posixNormalized = raw.replace(/\\/g, '/');
    const segments = posixNormalized.split('/');
    for (const seg of segments) {
      if (seg === '..') {
        throw makeHttpError('Path traversal denied', 403);
      }
    }

    const stripped = posixNormalized.replace(/^\/+/, '');
    const candidate = path.resolve(this.rootReal, stripped);

    // Lexical containment check
    const lexicalRel = path.relative(this.rootReal, candidate);
    if (lexicalRel.startsWith('..') || path.isAbsolute(lexicalRel)) {
      throw makeHttpError('Path traversal denied', 403);
    }

    // Realpath symlink escape check: verify candidate if it exists, otherwise nearest existing ancestor
    let probe = candidate;
    while (true) {
      if (fs.existsSync(probe)) {
        const realProbe = fs.realpathSync(probe);
        if (realProbe !== this.rootReal && !realProbe.startsWith(this.rootReal + path.sep)) {
          throw makeHttpError('Symlink escape denied', 403);
        }
        break;
      }
      const parent = path.dirname(probe);
      if (parent === probe) {
        break;
      }
      probe = parent;
    }

    const cleanRel =
      lexicalRel === '' ? '/' : '/' + lexicalRel.split(path.sep).join('/');

    return { absPath: candidate, relPath: cleanRel };
  }

  /**
   * Lists directory contents inside recordingsDir, sorted folders-first then newest-first.
   */
  async list(relPath = '/') {
    const { absPath, relPath: normRel } = this.resolveSafe(relPath);
    if (normRel === '/') {
      await fs.promises.mkdir(this.rootReal, { recursive: true });
    }

    let dirStat;
    try {
      dirStat = await fs.promises.stat(absPath);
    } catch (err) {
      if (err.code === 'ENOENT') {
        throw makeHttpError(`Directory not found: ${normRel}`, 404);
      }
      throw err;
    }

    if (!dirStat.isDirectory()) {
      throw makeHttpError(`Not a directory: ${normRel}`, 400);
    }

    const entries = await fs.promises.readdir(absPath, { withFileTypes: true });
    const items = [];

    for (const entry of entries) {
      // Skip macOS Finder metadata clutter
      if (entry.name === '.DS_Store' || entry.name.startsWith('._')) {
        continue;
      }

      const itemAbs = path.join(absPath, entry.name);
      try {
        const realItem = await fs.promises.realpath(itemAbs);
        if (realItem !== this.rootReal && !realItem.startsWith(this.rootReal + path.sep)) {
          continue;
        }
        const st = await fs.promises.stat(realItem);
        const isDir = st.isDirectory();
        const itemRel =
          normRel === '/' ? `/${entry.name}` : `${normRel}/${entry.name}`;
        items.push({
          name: entry.name,
          path: itemRel,
          is_dir: isDir,
          size: isDir ? 0 : st.size,
          mtime: Math.floor(st.mtimeMs),
          mime: isDir ? 'inode/directory' : getMimeType(entry.name),
        });
      } catch {
        // Ignore broken symlinks or transiently disappearing temp files
      }
    }

    items.sort((a, b) => {
      if (a.is_dir !== b.is_dir) {
        return a.is_dir ? -1 : 1;
      }
      if (b.mtime !== a.mtime) {
        return b.mtime - a.mtime;
      }
      return a.name.localeCompare(b.name);
    });

    return {
      ok: true,
      path: normRel,
      root: this.recordingsDir,
      items,
    };
  }

  /**
   * Serves a file with full HTTP Range support (206 Partial Content) and MIME types.
   */
  async serveFile(req, res, relPath, forceDownload = false) {
    const { absPath, relPath: normRel } = this.resolveSafe(relPath);

    let stat;
    try {
      stat = await fs.promises.stat(absPath);
    } catch (err) {
      if (err.code === 'ENOENT') {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: `File not found: ${normRel}` }));
        return;
      }
      throw err;
    }

    if (!stat.isFile()) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: `Not a file: ${normRel}` }));
      return;
    }

    const totalSize = stat.size;
    const filename = path.basename(absPath);
    const mime = getMimeType(filename);
    const etag = `"${totalSize}-${Math.floor(stat.mtimeMs)}"`;
    const lastModified = stat.mtime.toUTCString();
    const isHead = String(req.method || 'GET').toUpperCase() === 'HEAD';

    const baseHeaders = {
      'Content-Type': mime,
      'Accept-Ranges': 'bytes',
      ETag: etag,
      'Last-Modified': lastModified,
      'Cache-Control': 'no-cache',
    };

    if (forceDownload) {
      baseHeaders['Content-Disposition'] = buildContentDisposition('attachment', filename);
    }

    const rangeHeader = req.headers?.range;

    if (rangeHeader) {
      if (totalSize === 0) {
        res.writeHead(416, {
          ...baseHeaders,
          'Content-Range': 'bytes */0',
          'Content-Length': 0,
        });
        res.end();
        return;
      }

      const match = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim());
      if (!match) {
        res.writeHead(416, {
          ...baseHeaders,
          'Content-Range': `bytes */${totalSize}`,
          'Content-Length': 0,
        });
        res.end();
        return;
      }

      const startStr = match[1];
      const endStr = match[2];
      let start;
      let end;

      if (startStr === '' && endStr === '') {
        res.writeHead(416, {
          ...baseHeaders,
          'Content-Range': `bytes */${totalSize}`,
          'Content-Length': 0,
        });
        res.end();
        return;
      } else if (startStr === '') {
        // Suffix byte range: bytes=-N
        const suffixLen = Number.parseInt(endStr, 10);
        if (!Number.isFinite(suffixLen) || suffixLen <= 0) {
          res.writeHead(416, {
            ...baseHeaders,
            'Content-Range': `bytes */${totalSize}`,
            'Content-Length': 0,
          });
          res.end();
          return;
        }
        start = Math.max(0, totalSize - suffixLen);
        end = totalSize - 1;
      } else {
        start = Number.parseInt(startStr, 10);
        end = endStr === '' ? totalSize - 1 : Number.parseInt(endStr, 10);
        if (
          !Number.isFinite(start) ||
          !Number.isFinite(end) ||
          start < 0 ||
          start >= totalSize ||
          end < start
        ) {
          res.writeHead(416, {
            ...baseHeaders,
            'Content-Range': `bytes */${totalSize}`,
            'Content-Length': 0,
          });
          res.end();
          return;
        }
        if (end >= totalSize) {
          end = totalSize - 1;
        }
      }

      const chunkSize = end - start + 1;
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Content-Length': chunkSize,
      });

      if (isHead) {
        res.end();
        return;
      }

      await this._pipeFileToResponse(absPath, res, { start, end });
      return;
    }

    res.writeHead(200, {
      ...baseHeaders,
      'Content-Length': totalSize,
    });

    if (isHead || totalSize === 0) {
      res.end();
      return;
    }

    await this._pipeFileToResponse(absPath, res);
  }

  _pipeFileToResponse(absPath, res, streamOpts = {}) {
    return new Promise((resolve) => {
      const readStream = fs.createReadStream(absPath, streamOpts);
      let settled = false;

      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };

      const cleanup = () => {
        if (!readStream.destroyed) {
          readStream.destroy();
        }
        finish();
      };

      readStream.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Failed to read file' }));
        } else if (!res.writableEnded) {
          res.destroy();
        }
        finish();
      });

      res.on('close', cleanup);
      res.on('finish', finish);
      res.on('error', cleanup);

      readStream.pipe(res);
    });
  }

  /**
   * Deletes a file or directory inside recordingsDir (root deletion is forbidden).
   */
  async deletePath(relPath) {
    const { absPath, relPath: normRel } = this.resolveSafe(relPath);
    if (absPath === this.rootReal) {
      throw makeHttpError('Cannot delete root recordings directory', 403);
    }

    try {
      await fs.promises.lstat(absPath);
    } catch (err) {
      if (err.code === 'ENOENT') {
        throw makeHttpError(`Path not found: ${normRel}`, 404);
      }
      throw err;
    }

    await fs.promises.rm(absPath, { recursive: true, force: false });
    return { ok: true, deleted: normRel };
  }

  /**
   * Creates a directory (recursively) inside recordingsDir.
   */
  async mkdir(relPath) {
    const { absPath, relPath: normRel } = this.resolveSafe(relPath);
    if (normRel === '/') {
      return { ok: true, path: '/' };
    }
    await fs.promises.mkdir(absPath, { recursive: true });
    return { ok: true, path: normRel };
  }

  /**
   * Renames or moves a file or directory within recordingsDir.
   */
  async rename(fromRel, toRel) {
    const { absPath: fromAbs, relPath: normFrom } = this.resolveSafe(fromRel);
    const { absPath: toAbs, relPath: normTo } = this.resolveSafe(toRel);

    if (fromAbs === this.rootReal || toAbs === this.rootReal) {
      throw makeHttpError('Cannot rename root recordings directory', 403);
    }

    try {
      await fs.promises.lstat(fromAbs);
    } catch (err) {
      if (err.code === 'ENOENT') {
        throw makeHttpError(`Source path not found: ${normFrom}`, 404);
      }
      throw err;
    }

    if (fromAbs === toAbs) {
      return { ok: true, from: normFrom, to: normTo };
    }

    if (toAbs.startsWith(fromAbs + path.sep)) {
      throw makeHttpError('Cannot move a directory into itself', 400);
    }

    if (fs.existsSync(toAbs)) {
      throw makeHttpError(`Destination already exists: ${normTo}`, 409);
    }

    await fs.promises.mkdir(path.dirname(toAbs), { recursive: true });
    await fs.promises.rename(fromAbs, toAbs);
    return { ok: true, from: normFrom, to: normTo };
  }

  /**
   * Reveals a file or directory in macOS Finder via `open -R <absPath>`.
   */
  async revealInMacFinder(relPath = '/') {
    const { absPath, relPath: normRel } = this.resolveSafe(relPath);

    try {
      await fs.promises.stat(absPath);
    } catch (err) {
      if (err.code === 'ENOENT') {
        throw makeHttpError(`Path not found: ${normRel}`, 404);
      }
      throw err;
    }

    if (process.platform !== 'darwin') {
      throw makeHttpError('Reveal in Finder is only supported on macOS', 501);
    }

    await new Promise((resolve, reject) => {
      execFile('open', ['-R', absPath], (err) => {
        if (err) {
          reject(makeHttpError(`Failed to reveal in Finder: ${err.message}`, 500));
        } else {
          resolve();
        }
      });
    });

    return { ok: true, path: normRel, revealed: absPath };
  }

  /**
   * Streams an incoming HTTP request body safely to relPath using an atomic temp-file swap.
   */
  async saveUpload(req, relPath, options = {}) {
    const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : 2 * 1024 * 1024 * 1024;
    const { absPath, relPath: normRel } = this.resolveSafe(relPath);

    if (absPath === this.rootReal) {
      throw makeHttpError('Upload target must be a file path, not root directory', 400);
    }

    try {
      const existing = await fs.promises.stat(absPath);
      if (existing.isDirectory()) {
        throw makeHttpError(`Upload target is a directory: ${normRel}`, 400);
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        throw err;
      }
    }

    const parentDir = path.dirname(absPath);
    await fs.promises.mkdir(parentDir, { recursive: true });

    const tmpPath = path.join(
      parentDir,
      `.upload-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`
    );

    const bytesWritten = await this._streamToTempAndSwap(req, tmpPath, absPath, maxBytes);

    return {
      ok: true,
      path: normRel,
      name: path.basename(absPath),
      size: bytesWritten,
      mime: getMimeType(absPath),
    };
  }

  /**
   * Streams a file directly from the ESP32 SD card endpoint
   * `http://<espIp>:80/api/sd/download?path=...` into localFolder inside recordingsDir.
   */
  async syncFromSd(espIp, sdPath, localFolder = '/') {
    const { host, port } = parseHostPort(espIp, 80);

    const rawSdPath = String(sdPath || '').trim();
    if (!rawSdPath) {
      throw makeHttpError('Missing sdPath parameter', 400);
    }
    const normalizedSdPath = rawSdPath.startsWith('/') ? rawSdPath : `/${rawSdPath}`;
    const rawName = path.posix.basename(normalizedSdPath);
    const safeName = rawName.replace(/[\\/\0]/g, '_');
    if (!safeName || safeName === '.' || safeName === '..') {
      throw makeHttpError(`Invalid SD file path: ${sdPath}`, 400);
    }

    const folderInput =
      localFolder === undefined || localFolder === null || String(localFolder).trim() === ''
        ? '/'
        : String(localFolder);
    const { absPath: folderAbs, relPath: normFolder } = this.resolveSafe(folderInput);

    await fs.promises.mkdir(folderAbs, { recursive: true });

    const destRelInput =
      normFolder === '/' ? `/${safeName}` : `${normFolder}/${safeName}`;
    const { absPath: destAbs, relPath: destRel } = this.resolveSafe(destRelInput);

    const tmpPath = path.join(
      folderAbs,
      `.sdsync-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`
    );

    const reqPath = `/api/sd/download?path=${encodeURIComponent(normalizedSdPath)}`;

    const bytesWritten = await new Promise((resolve, reject) => {
      let settled = false;
      const fail = async (err) => {
        if (settled) return;
        settled = true;
        await fs.promises.unlink(tmpPath).catch(() => {});
        reject(err);
      };

      const request = http.get(
        {
          host,
          port,
          path: reqPath,
          timeout: 30000,
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            fail(
              makeHttpError(
                `ESP32 SD download failed with HTTP ${res.statusCode}`,
                res.statusCode === 404 ? 404 : 502
              )
            );
            return;
          }

          this._streamToTempAndSwap(res, tmpPath, destAbs, 2 * 1024 * 1024 * 1024)
            .then((bytes) => {
              if (!settled) {
                settled = true;
                resolve(bytes);
              }
            })
            .catch(fail);
        }
      );

      request.on('timeout', () => {
        request.destroy(makeHttpError('ESP32 SD download timed out', 504));
      });

      request.on('error', (err) => {
        fail(
          err.statusCode
            ? err
            : makeHttpError(`ESP32 SD download error: ${err.message}`, 502)
        );
      });
    });

    return {
      ok: true,
      sd_path: normalizedSdPath,
      path: destRel,
      name: safeName,
      size: bytesWritten,
      mime: getMimeType(destAbs),
    };
  }

  _streamToTempAndSwap(readable, tmpPath, finalPath, maxBytes) {
    return new Promise((resolve, reject) => {
      const ws = fs.createWriteStream(tmpPath);
      let bytes = 0;
      let settled = false;

      const fail = async (err) => {
        if (settled) return;
        settled = true;
        ws.destroy();
        await fs.promises.unlink(tmpPath).catch(() => {});
        reject(err);
      };

      readable.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          readable.unpipe(ws);
          readable.destroy();
          fail(makeHttpError('Upload exceeds maximum allowed file size', 413));
        }
      });

      readable.on('aborted', () => {
        fail(makeHttpError('Stream aborted before completion', 499));
      });

      readable.on('error', (err) => {
        fail(err);
      });

      ws.on('error', (err) => {
        fail(err);
      });

      ws.on('finish', async () => {
        if (settled) return;
        if ('complete' in readable && !readable.complete) {
          await fail(makeHttpError('Stream truncated before completion', 502));
          return;
        }
        try {
          await fs.promises.rename(tmpPath, finalPath);
          settled = true;
          resolve(bytes);
        } catch (err) {
          await fail(err);
        }
      });

      readable.pipe(ws);
    });
  }
}

export default LocalFinder;
