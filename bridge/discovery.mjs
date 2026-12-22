import dgram from 'node:dgram';
import http from 'node:http';
import os from 'node:os';
import dns from 'node:dns';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';

export const DEVICE_ID = 'ESP32CAM-7F9D5C';
export const TARGET_MAC = '38:18:2B:7F:9D:5C';
export const PAIR_TOKEN = 'esp32cam-7f9d5c-school-9a4e2c7b';
export const UDP_PORT = 4210;
export const UDP_DISCOVER_PAYLOAD = 'DISCOVER_ESP32CAM';
export const MDNS_HOST = 'esp32cam-7f9d5c.local';
export const DEFAULT_BRIDGE_PORT = 8787;
export const CACHE_FILE = path.join(os.homedir(), '.esp32cam-7f9d5c.json');

const SUBNET_SCAN_CONCURRENCY = 48;
const SUBNET_SCAN_TIMEOUT_MS = 600;
const SUBNET_SCAN_MAX_HOSTS = 512;
const TARGETED_VERIFY_TIMEOUT_MS = 1800;
const BIND_TIMEOUT_MS = 2500;
const HEARTBEAT_INTERVAL_MS = 5000;
const HEARTBEAT_TIMEOUT_MS = 2000;
const HEARTBEAT_MAX_FAILURES = 3;
const RETRY_DISCOVERY_INTERVAL_MS = 12000;
const MAX_HTTP_BODY_BYTES = 65536;

// --- IPv4 & Network Helpers ---

function isValidIpv4(ip) {
  if (typeof ip !== 'string') return false;
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return false;
  for (let i = 0; i < 4; i++) {
    if (!/^\d{1,3}$/.test(parts[i])) return false;
    const n = Number(parts[i]);
    if (n < 0 || n > 255) return false;
  }
  return true;
}

function ipToInt(ip) {
  if (!isValidIpv4(ip)) return null;
  const parts = ip.trim().split('.');
  return (
    ((Number(parts[0]) << 24) |
      (Number(parts[1]) << 16) |
      (Number(parts[2]) << 8) |
      Number(parts[3])) >>>
    0
  );
}

function intToIp(num) {
  const u = num >>> 0;
  return `${(u >>> 24) & 255}.${(u >>> 16) & 255}.${(u >>> 8) & 255}.${u & 255}`;
}

function isPrivateIpv4(ip) {
  const n = ipToInt(ip);
  if (n === null) return false;
  const a = (n >>> 24) & 255;
  const b = (n >>> 16) & 255;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function isLinkLocalIpv4(ip) {
  return typeof ip === 'string' && ip.startsWith('169.254.');
}

function isUsableHostIpv4(ip) {
  if (!isValidIpv4(ip)) return false;
  const parts = ip.split('.').map(Number);
  if (parts[0] === 0 || parts[0] === 127 || parts[0] >= 224) return false;
  if (parts[0] === 169 && parts[1] === 254) return false;
  return true;
}

function normalizeMac(mac) {
  if (typeof mac !== 'string') return '';
  return mac.trim().toUpperCase();
}

function sanitizeManualIpInput(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  s = s.replace(/^https?:\/\//i, '');
  s = s.split('/')[0];
  s = s.split(':')[0];
  return s.trim();
}

function getActiveIpv4Interfaces() {
  const ifaces = os.networkInterfaces();
  const list = [];

  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!Array.isArray(addrs)) continue;
    for (const info of addrs) {
      if (!info || info.internal) continue;
      if (info.family !== 'IPv4' && info.family !== 4) continue;
      if (!isValidIpv4(info.address) || !isValidIpv4(info.netmask)) continue;

      const ipInt = ipToInt(info.address);
      const maskInt = ipToInt(info.netmask);
      const networkInt = (ipInt & maskInt) >>> 0;
      const broadcastInt = (networkInt | (~maskInt >>> 0)) >>> 0;

      // Score interfaces so primary Wi-Fi/Ethernet LAN interfaces come first
      let priority = 0;
      if (/^en\d+$/i.test(name)) priority += 100;
      if (name === 'en0') priority += 30;
      if (name === 'en1') priority += 15;
      if (isPrivateIpv4(info.address)) priority += 50;
      if (isLinkLocalIpv4(info.address)) priority -= 200;
      if (/^(utun|awdl|llw|anpi|ap|lo|gif|stf|bridge|docker|veth|tailscale)/i.test(name)) {
        priority -= 120;
      }

      list.push({
        name,
        address: info.address,
        netmask: info.netmask,
        ipInt,
        maskInt,
        networkInt,
        broadcastInt,
        broadcast: intToIp(broadcastInt),
        priority,
      });
    }
  }

  list.sort((a, b) => b.priority - a.priority);
  return list;
}

function buildSubnetScanTargets(interfaces) {
  const seen = new Set();
  const ownIps = new Set(interfaces.map((i) => i.address));
  const targets = [];

  const addHost = (ip) => {
    if (!ip || ownIps.has(ip) || seen.has(ip)) return;
    seen.add(ip);
    targets.push(ip);
  };

  // Prioritize active non-link-local, non-tunnel LAN interfaces
  const scanIfaces = interfaces.filter(
    (i) => !isLinkLocalIpv4(i.address) && !/^(utun|awdl|llw|anpi|lo|gif|stf)/i.test(i.name)
  );
  const effectiveIfaces = scanIfaces.length > 0 ? scanIfaces : interfaces;

  for (const iface of effectiveIfaces) {
    const totalAddrs = (iface.broadcastInt - iface.networkInt) >>> 0;
    const hostCount = totalAddrs > 1 ? totalAddrs - 1 : 0;
    if (hostCount === 0) continue;

    // Determine the range to scan, capped at SUBNET_SCAN_MAX_HOSTS (512) per interface.
    // Handles /24 (254 hosts), /23 (510 hosts), and larger subnets (e.g. school /22 or /16)
    // by scanning the /23 window around the Mac's own IP, starting with the Mac's own /24 first.
    let rangeStart;
    let rangeEnd;
    if (hostCount <= SUBNET_SCAN_MAX_HOSTS) {
      rangeStart = (iface.networkInt + 1) >>> 0;
      rangeEnd = (iface.broadcastInt - 1) >>> 0;
    } else {
      const mask23 = 0xfffffe00 >>> 0;
      const net23 = (iface.ipInt & mask23) >>> 0;
      const bcast23 = (net23 | (~mask23 >>> 0)) >>> 0;
      rangeStart = (net23 + 1) >>> 0;
      rangeEnd = (bcast23 - 1) >>> 0;
    }

    const ownSlash24 = (iface.ipInt & 0xffffff00) >>> 0;
    const same24 = [];
    const other24 = [];

    const span = (rangeEnd - rangeStart) >>> 0;
    const maxIter = Math.min(span + 1, SUBNET_SCAN_MAX_HOSTS + 4);
    for (let offset = 0; offset < maxIter; offset++) {
      const addr = (rangeStart + offset) >>> 0;
      if (addr === iface.networkInt || addr === iface.broadcastInt) continue;
      if (((addr & 0xffffff00) >>> 0) === ownSlash24) {
        same24.push(intToIp(addr));
      } else {
        other24.push(intToIp(addr));
      }
      if (same24.length + other24.length >= SUBNET_SCAN_MAX_HOSTS) break;
    }

    for (const ip of same24) addHost(ip);
    for (const ip of other24) addHost(ip);
  }

  return targets;
}

// --- Low-level HTTP JSON Helpers (zero external deps) ---

function httpRequestJson({
  host,
  port = 80,
  method = 'GET',
  path: reqPath = '/',
  headers = {},
  body = null,
  timeoutMs = 1500,
  signal = null,
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted'));
      return;
    }

    let settled = false;
    let payloadBuf = null;
    const reqHeaders = {
      Accept: 'application/json',
      Connection: 'close',
      ...headers,
    };

    if (body !== null && body !== undefined) {
      payloadBuf = Buffer.isBuffer(body)
        ? body
        : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
      if (!reqHeaders['Content-Type']) {
        reqHeaders['Content-Type'] = 'application/json';
      }
      reqHeaders['Content-Length'] = String(payloadBuf.length);
    }

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      if (err) reject(err);
      else resolve(value);
    };

    const req = http.request(
      {
        host,
        port,
        method,
        path: reqPath,
        headers: reqHeaders,
        agent: false,
      },
      (res) => {
        const chunks = [];
        let totalBytes = 0;

        res.on('data', (chunk) => {
          totalBytes += chunk.length;
          if (totalBytes > MAX_HTTP_BODY_BYTES) {
            res.destroy();
            req.destroy();
            finish(new Error('Response body too large'));
            return;
          }
          chunks.push(chunk);
        });

        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          finish(null, {
            statusCode: res.statusCode || 0,
            headers: res.headers,
            text,
            json,
          });
        });

        res.on('error', (err) => finish(err));
      }
    );

    const onAbort = () => {
      req.destroy(new Error('Aborted'));
      finish(new Error('Aborted'));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const hardTimer = setTimeout(() => {
      req.destroy(new Error('ETIMEDOUT'));
      finish(new Error('ETIMEDOUT'));
    }, timeoutMs + 50);

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('ETIMEDOUT'));
      finish(new Error('ETIMEDOUT'));
    });

    req.on('error', (err) => finish(err));

    if (payloadBuf) {
      req.write(payloadBuf);
    }
    req.end();
  });
}

// --- Serial Auto-Reader Helper ---

function listUsbSerialDevices() {
  try {
    const entries = fs.readdirSync('/dev');
    const primary = [];
    const secondary = [];
    for (const name of entries) {
      if (/^cu\.usbserial-/i.test(name)) {
        primary.push(`/dev/${name}`);
      } else if (/^cu\.(SLAB_USBtoUART|wchusbserial)/i.test(name)) {
        secondary.push(`/dev/${name}`);
      }
    }
    return [...primary, ...secondary];
  } catch {
    return [];
  }
}

function readSerialPortSnippet(devicePath, durationSec = 1.1) {
  return new Promise((resolve) => {
    const pyScript = [
      'import os, sys, time, select, termios',
      'dev = sys.argv[1]',
      'dur = float(sys.argv[2])',
      'fd = None',
      'try:',
      '    fd = os.open(dev, os.O_RDONLY | os.O_NONBLOCK | os.O_NOCTTY)',
      '    attrs = termios.tcgetattr(fd)',
      '    attrs[0] = 0',
      '    attrs[1] = 0',
      '    attrs[2] = (attrs[2] & ~(termios.PARENB | termios.CSTOPB | termios.CSIZE | termios.HUPCL)) | termios.CS8 | termios.CREAD | termios.CLOCAL',
      '    attrs[3] = 0',
      '    attrs[4] = termios.B115200',
      '    attrs[5] = termios.B115200',
      '    termios.tcsetattr(fd, termios.TCSANOW, attrs)',
      '    end = time.monotonic() + dur',
      '    buf = bytearray()',
      '    while time.monotonic() < end and len(buf) < 8192:',
      '        rem = max(0.05, min(0.25, end - time.monotonic()))',
      '        r, _, _ = select.select([fd], [], [], rem)',
      '        if not r:',
      '            continue',
      '        try:',
      '            chunk = os.read(fd, 1024)',
      '            if not chunk:',
      '                break',
      '            buf.extend(chunk)',
      '            if b"ESP32CAM-7F9D5C" in buf and (b"http://" in buf or b"\\"ip\\"" in buf):',
      '                break',
      '        except BlockingIOError:',
      '            pass',
      '    sys.stdout.write(buf.decode("utf-8", errors="ignore"))',
      'except Exception:',
      '    pass',
      'finally:',
      '    if fd is not None:',
      '        try:',
      '            os.close(fd)',
      '        except Exception:',
      '            pass',
    ].join('\n');

    execFile(
      'python3',
      ['-c', pyScript, devicePath, String(durationSec)],
      { timeout: Math.ceil(durationSec * 1000) + 900, killSignal: 'SIGKILL', maxBuffer: 32768 },
      (err, stdout) => {
        if (!err && stdout) {
          resolve(stdout);
          return;
        }
        // Silent fs non-blocking fallback if python3 is unavailable
        if (err && err.code === 'ENOENT') {
          try {
            const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0);
            const fd = fs.openSync(devicePath, flags);
            try {
              const buf = Buffer.alloc(4096);
              const bytes = fs.readSync(fd, buf, 0, buf.length, null);
              resolve(bytes > 0 ? buf.subarray(0, bytes).toString('utf8') : '');
            } finally {
              fs.closeSync(fd);
            }
          } catch {
            resolve('');
          }
          return;
        }
        resolve('');
      }
    );
  });
}

function extractCandidateIpsFromText(text) {
  if (!text || typeof text !== 'string') return [];
  const priority = [];
  const general = [];
  const seen = new Set();

  const pushIp = (ip, highPriority = false) => {
    if (!isUsableHostIpv4(ip) || seen.has(ip)) return;
    seen.add(ip);
    if (highPriority) priority.push(ip);
    else general.push(ip);
  };

  // High-priority patterns: explicit URL or IP field
  for (const m of text.matchAll(/https?:\/\/(\d{1,3}(?:\.\d{1,3}){3})/gi)) {
    pushIp(m[1], true);
  }
  for (const m of text.matchAll(/(?:"ip"|ip\s*[:=])\s*"?(\d{1,3}(?:\.\d{1,3}){3})"?/gi)) {
    pushIp(m[1], true);
  }
  // General IPv4 addresses in output
  for (const m of text.matchAll(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/g)) {
    pushIp(m[1], false);
  }

  return [...priority, ...general];
}

// --- DiscoveryManager ---

export class DiscoveryManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.deviceId = options.deviceId || DEVICE_ID;
    this.targetMac = normalizeMac(options.targetMac || TARGET_MAC);
    this.pairToken = options.pairToken || PAIR_TOKEN;
    this.udpPort = options.udpPort || UDP_PORT;
    this.mdnsHost = options.mdnsHost || MDNS_HOST;
    this.bridgePort = options.bridgePort || DEFAULT_BRIDGE_PORT;
    this.httpPort = options.httpPort || 80;
    this.cacheFile = options.cacheFile || CACHE_FILE;

    this._started = false;
    this._udpSocket = null;
    this._udpBoundPort = null;
    this._heartbeatTimer = null;
    this._heartbeatInFlight = false;
    this._retryTimer = null;

    this._activeDiscoveryPromise = null;
    this._activeDiscoveryAbort = null;
    this._pendingVerifications = new Map();
    this._pairLock = false;

    this._state = {
      connected: false,
      paired: false,
      discovering: false,
      ip: null,
      mac: null,
      device_id: this.deviceId,
      target_mac: this.targetMac,
      method: null,
      last_seen_ms: null,
      rssi: null,
      ssid: null,
      bssid: null,
      hostname: this.mdnsHost.replace(/\.local$/i, ''),
      firmware: null,
      stream_port: 81,
      audio_ws_path: '/ws/audio',
      consecutive_failures: 0,
      last_error: null,
      last_discovery_ms: null,
      identity: null,
    };
  }

  getMacIp(targetIp = null) {
    const interfaces = getActiveIpv4Interfaces();
    if (interfaces.length === 0) return '127.0.0.1';

    const matchIp = targetIp || this._state.ip;
    if (matchIp && isValidIpv4(matchIp)) {
      const targetInt = ipToInt(matchIp);
      const sameSubnet = interfaces.find(
        (i) => ((i.ipInt & i.maskInt) >>> 0) === ((targetInt & i.maskInt) >>> 0)
      );
      if (sameSubnet) return sameSubnet.address;
    }

    return interfaces[0].address;
  }

  getState() {
    return {
      ...this._state,
      mac_ip: this.getMacIp(this._state.ip),
      identity: this._state.identity ? { ...this._state.identity } : null,
    };
  }

  start() {
    if (this._started) return this.getState();
    this._started = true;

    this._startUdpListener();
    this._startHeartbeatLoop();
    this._startDisconnectedRetryLoop();

    // Kick off immediate 4-method discovery in the background
    this.discoverNow().catch(() => {});

    return this.getState();
  }

  stop() {
    this._started = false;

    if (this._activeDiscoveryAbort) {
      this._activeDiscoveryAbort.abort();
      this._activeDiscoveryAbort = null;
    }

    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }

    if (this._retryTimer) {
      clearInterval(this._retryTimer);
      this._retryTimer = null;
    }

    if (this._udpSocket) {
      try {
        this._udpSocket.close();
      } catch {
        // Ignore close errors
      }
      this._udpSocket = null;
      this._udpBoundPort = null;
    }

    this._pendingVerifications.clear();
  }

  // --- Cache Persistence (~/.esp32cam-7f9d5c.json) ---

  _loadCache() {
    try {
      if (!fs.existsSync(this.cacheFile)) return null;
      const raw = fs.readFileSync(this.cacheFile, 'utf8');
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object') return null;
      if (data.device_id !== this.deviceId) return null;
      if (normalizeMac(data.mac) !== this.targetMac) return null;
      if (!isValidIpv4(data.ip)) return null;
      return data;
    } catch {
      return null;
    }
  }

  _saveCache(entry) {
    try {
      const payload = JSON.stringify(
        {
          device_id: this.deviceId,
          mac: this.targetMac,
          ip: entry.ip,
          method: entry.method,
          bridge_host: entry.bridge_host,
          bridge_port: this.bridgePort,
          paired_at: new Date().toISOString(),
          last_seen_ms: entry.last_seen_ms || Date.now(),
        },
        null,
        2
      );
      const tmpPath = `${this.cacheFile}.tmp.${process.pid}`;
      fs.writeFileSync(tmpPath, payload, { mode: 0o600 });
      fs.renameSync(tmpPath, this.cacheFile);
    } catch {
      try {
        fs.writeFileSync(
          this.cacheFile,
          JSON.stringify(
            {
              device_id: this.deviceId,
              mac: this.targetMac,
              ip: entry.ip,
              method: entry.method,
              bridge_host: entry.bridge_host,
              bridge_port: this.bridgePort,
              paired_at: new Date().toISOString(),
              last_seen_ms: entry.last_seen_ms || Date.now(),
            },
            null,
            2
          ),
          { mode: 0o600 }
        );
      } catch {
        // Non-fatal if home directory is read-only
      }
    }
  }

  // --- Strict Identity Verification & Exclusive Pairing ---

  async _fetchIdentity(ip, timeoutMs = TARGETED_VERIFY_TIMEOUT_MS, signal = null) {
    const res = await httpRequestJson({
      host: ip,
      port: this.httpPort,
      method: 'GET',
      path: '/api/identity',
      timeoutMs,
      signal,
    });
    if (res.statusCode !== 200 || !res.json || typeof res.json !== 'object') {
      return { ok: false, reason: `HTTP ${res.statusCode || 'ERR'} invalid identity response` };
    }
    const data = res.json;
    const gotId = typeof data.device_id === 'string' ? data.device_id.trim() : '';
    const gotMac = normalizeMac(data.mac);

    if (gotId !== this.deviceId || gotMac !== this.targetMac) {
      return {
        ok: false,
        rejected: true,
        reason: `Device mismatch: expected ${this.deviceId} (${this.targetMac}), got ${gotId || 'unknown'} (${gotMac || 'unknown'})`,
      };
    }

    return { ok: true, identity: data };
  }

  async _bindWithDevice(ip, macIp, signal = null) {
    const body = {
      token: this.pairToken,
      bridge_host: macIp,
      bridge_port: this.bridgePort,
    };
    const headers = {
      'Content-Type': 'application/json',
      'X-Pair-Token': this.pairToken,
    };

    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await httpRequestJson({
          host: ip,
          port: this.httpPort,
          method: 'POST',
          path: '/api/pair/bind',
          headers,
          body,
          timeoutMs: BIND_TIMEOUT_MS,
          signal,
        });
        if (res.statusCode >= 200 && res.statusCode < 300) {
          if (res.json && res.json.ok === false) {
            return { ok: false, reason: res.json.error || 'Pair token rejected by device' };
          }
          return { ok: true, response: res.json || { ok: true, paired: true } };
        }
        lastErr = new Error(`Pair bind returned HTTP ${res.statusCode}`);
        if (res.statusCode === 401 || res.statusCode === 403) {
          break;
        }
      } catch (err) {
        lastErr = err;
        if (signal?.aborted) break;
      }
    }

    return { ok: false, reason: lastErr ? lastErr.message : 'Pair bind failed' };
  }

  async verifyCandidate(ip, method = 'unknown', options = {}) {
    if (!isValidIpv4(ip)) return null;

    const timeoutMs = options.timeoutMs || TARGETED_VERIFY_TIMEOUT_MS;
    const signal = options.signal || null;
    const forceBind = Boolean(options.forceBind);

    // Deduplicate concurrent verification attempts for the exact same IP
    const existing = this._pendingVerifications.get(ip);
    if (existing && !forceBind) {
      return existing;
    }

    const run = (async () => {
      try {
        const check = await this._fetchIdentity(ip, timeoutMs, signal);
        if (!check.ok) {
          if (options.returnDetails) {
            return { ok: false, rejected: Boolean(check.rejected), error: check.reason };
          }
          return null;
        }

        const identity = check.identity;
        const alreadyPairedSameIp =
          this._state.connected && this._state.paired && this._state.ip === ip;

        // Avoid redundant bind calls when already paired to the same IP (unless forced)
        if (alreadyPairedSameIp && !forceBind) {
          this._applyIdentityUpdate(ip, identity, this._state.method || method);
          if (this._activeDiscoveryAbort && !this._activeDiscoveryAbort.signal.aborted) {
            this._activeDiscoveryAbort.abort();
          }
          return options.returnDetails ? { ok: true, identity } : identity;
        }

        // Prevent two different discovery methods from racing the bind/emit step
        if (this._pairLock && !forceBind) {
          return options.returnDetails ? { ok: true, identity } : identity;
        }

        this._pairLock = true;
        try {
          const macIp = this.getMacIp(ip);
          const bindResult = await this._bindWithDevice(ip, macIp, null);
          if (!bindResult.ok) {
            this._state.last_error = bindResult.reason;
            if (options.returnDetails) {
              return { ok: false, error: bindResult.reason };
            }
            return null;
          }

          const now = Date.now();
          this._state.connected = true;
          this._state.paired = true;
          this._state.ip = ip;
          this._state.mac = this.targetMac;
          this._state.device_id = this.deviceId;
          this._state.method = method;
          this._state.last_seen_ms = now;
          this._state.consecutive_failures = 0;
          this._state.last_error = null;
          this._applyIdentityFields(identity);

          this._saveCache({
            ip,
            method,
            bridge_host: macIp,
            last_seen_ms: now,
          });

          // Abort any remaining parallel subnet probes immediately on match
          if (this._activeDiscoveryAbort && !this._activeDiscoveryAbort.signal.aborted) {
            this._activeDiscoveryAbort.abort();
          }

          const snapshot = this.getState();
          this.emit('paired', snapshot);
          this.emit('status', snapshot);

          return options.returnDetails ? { ok: true, identity } : identity;
        } finally {
          this._pairLock = false;
        }
      } catch (err) {
        if (options.returnDetails) {
          return { ok: false, error: err?.message || 'Verification failed' };
        }
        return null;
      } finally {
        if (this._pendingVerifications.get(ip) === run) {
          this._pendingVerifications.delete(ip);
        }
      }
    })();

    if (!forceBind) {
      this._pendingVerifications.set(ip, run);
    }
    return run;
  }

  _applyIdentityFields(identity) {
    if (!identity || typeof identity !== 'object') return;
    if (typeof identity.rssi === 'number') this._state.rssi = identity.rssi;
    if (typeof identity.ssid === 'string') this._state.ssid = identity.ssid;
    if (typeof identity.bssid === 'string') this._state.bssid = identity.bssid;
    if (typeof identity.hostname === 'string') this._state.hostname = identity.hostname;
    if (typeof identity.firmware === 'string') this._state.firmware = identity.firmware;
    if (typeof identity.stream_port === 'number') this._state.stream_port = identity.stream_port;
    if (typeof identity.audio_ws_path === 'string') {
      this._state.audio_ws_path = identity.audio_ws_path;
    }
    this._state.identity = { ...identity };
  }

  _applyIdentityUpdate(ip, identity, method) {
    this._state.connected = true;
    this._state.ip = ip;
    this._state.method = method;
    this._state.last_seen_ms = Date.now();
    this._state.consecutive_failures = 0;
    this._state.last_error = null;
    this._applyIdentityFields(identity);
    this.emit('status', this.getState());
  }

  // --- Manual IP Override (still enforces exclusive device_id & MAC) ---

  async setManualIp(ip) {
    const cleanIp = sanitizeManualIpInput(ip);
    if (!isValidIpv4(cleanIp)) {
      const error = `Invalid IPv4 address: "${ip}"`;
      this._state.last_error = error;
      return { ok: false, error, esp: this.getState() };
    }

    const res = await this.verifyCandidate(cleanIp, 'manual', {
      timeoutMs: 2500,
      forceBind: true,
      returnDetails: true,
    });

    if (res && res.ok) {
      return { ok: true, esp: this.getState() };
    }

    const error = res?.error || `Failed to verify ${this.deviceId} at ${cleanIp}`;
    this._state.last_error = error;
    this.emit('status', this.getState());
    return { ok: false, error, esp: this.getState() };
  }

  // --- Method 1: UDP Beacon Listener + Active Broadcast (Port 4210) ---

  _startUdpListener() {
    if (this._udpSocket) return;

    const createAndBind = (port) => {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });

      sock.on('error', (err) => {
        if (err && err.code === 'EADDRINUSE' && port === this.udpPort) {
          try {
            sock.close();
          } catch {
            // Ignore
          }
          if (this._udpSocket === sock) {
            this._udpSocket = null;
            this._udpBoundPort = null;
            createAndBind(0);
          }
        }
      });

      sock.on('listening', () => {
        try {
          sock.setBroadcast(true);
        } catch {
          // Ignore if broadcast flag cannot be set
        }
        try {
          this._udpBoundPort = sock.address().port;
        } catch {
          this._udpBoundPort = port;
        }
      });

      sock.on('message', (msg, rinfo) => {
        this._handleUdpMessage(msg, rinfo);
      });

      this._udpSocket = sock;
      try {
        sock.bind(port);
      } catch {
        // Handled by error event
      }
    };

    createAndBind(this.udpPort);
  }

  _handleUdpMessage(msg, rinfo) {
    const text = msg.toString('utf8').trim();
    if (!text || text === UDP_DISCOVER_PAYLOAD) return;

    const ownIps = new Set(getActiveIpv4Interfaces().map((i) => i.address));
    if (rinfo?.address && ownIps.has(rinfo.address)) return;

    const candidates = new Set();

    // Try JSON beacon first
    let parsed = null;
    if (text.startsWith('{') && text.endsWith('}')) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }

    if (parsed && typeof parsed === 'object') {
      if (parsed.device_id && String(parsed.device_id).trim() !== this.deviceId) return;
      if (parsed.mac && normalizeMac(parsed.mac) !== this.targetMac) return;
      if (isValidIpv4(parsed.ip)) candidates.add(parsed.ip);
      if (rinfo?.address && isValidIpv4(rinfo.address)) candidates.add(rinfo.address);
    } else {
      // Plain text / delimited beacon: pre-filter if another device ID is present
      const hasTargetId = text.includes(this.deviceId);
      const hasTargetMac = text.toUpperCase().includes(this.targetMac);
      const mentionsOtherEsp = /ESP32CAM-[0-9A-F]{6}/i.test(text) && !hasTargetId;
      if (mentionsOtherEsp) return;

      for (const ip of extractCandidateIpsFromText(text)) {
        candidates.add(ip);
      }
      if ((hasTargetId || hasTargetMac) && rinfo?.address && isValidIpv4(rinfo.address)) {
        candidates.add(rinfo.address);
      }
    }

    for (const ip of candidates) {
      // Always strictly verify via /api/identity before pairing!
      this.verifyCandidate(ip, 'udp', { timeoutMs: TARGETED_VERIFY_TIMEOUT_MS }).catch(() => {});
    }
  }

  _sendUdpBroadcastProbe() {
    if (!this._udpSocket) {
      this._startUdpListener();
    }
    const sock = this._udpSocket;
    if (!sock) return;

    const payload = Buffer.from(UDP_DISCOVER_PAYLOAD, 'utf8');
    const targets = new Set(['255.255.255.255']);

    for (const iface of getActiveIpv4Interfaces()) {
      if (iface.broadcast && !isLinkLocalIpv4(iface.address)) {
        targets.add(iface.broadcast);
      }
    }

    for (const addr of targets) {
      try {
        sock.send(payload, 0, payload.length, this.udpPort, addr, () => {
          // Ignore per-interface send errors (e.g. ENETUNREACH / EHOSTUNREACH)
        });
      } catch {
        // Ignore synchronous send errors
      }
    }
  }

  async _discoverViaUdp(signal) {
    if (signal.aborted) return null;
    this._sendUdpBroadcastProbe();

    // Wait briefly and send a second burst in case the first UDP packet dropped
    await new Promise((resolve) => {
      const t1 = setTimeout(() => {
        if (!signal.aborted) this._sendUdpBroadcastProbe();
      }, 450);
      const t2 = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, 1400);
      const onAbort = () => {
        clearTimeout(t1);
        clearTimeout(t2);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });

    return this._state.connected ? this._state.ip : null;
  }

  // --- Method 2: USB Serial Auto-Reader ---

  async _discoverViaSerial(signal) {
    // Disabled by default on macOS because opening /dev/cu.usbserial-* asserts DTR/RTS
    // on CH340 ESP32-CAM-MB adapters and resets the board mid-Wi-Fi handshake.
    // Opt-in with BRIDGE_SERIAL_PROBE=1 when using a non-auto-reset FTDI cable.
    if (process.env.BRIDGE_SERIAL_PROBE !== '1' || signal.aborted) return null;
    const devices = listUsbSerialDevices();
    if (devices.length === 0) return null;

    for (const dev of devices) {
      if (signal.aborted) return null;
      const snippet = await readSerialPortSnippet(dev, 1.1);
      if (!snippet || signal.aborted) continue;

      const ips = extractCandidateIpsFromText(snippet);
      for (const ip of ips) {
        if (signal.aborted) return null;
        const verified = await this.verifyCandidate(ip, 'serial', {
          timeoutMs: TARGETED_VERIFY_TIMEOUT_MS,
          signal,
        });
        if (verified) return ip;
      }
    }

    return null;
  }

  // --- Method 3: mDNS Resolve ---

  async _discoverViaMdns(signal) {
    if (signal.aborted) return null;
    try {
      const lookupPromise = dns.promises.lookup(this.mdnsHost, { family: 4, all: true });
      const results = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('mDNS timeout')), 2000);
        const onAbort = () => {
          clearTimeout(timer);
          reject(new Error('Aborted'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        lookupPromise.then(
          (val) => {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            resolve(val);
          },
          (err) => {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            reject(err);
          }
        );
      });

      const addrs = Array.isArray(results) ? results.map((r) => r.address) : [];
      for (const ip of new Set(addrs)) {
        if (signal.aborted) return null;
        const verified = await this.verifyCandidate(ip, 'mdns', {
          timeoutMs: TARGETED_VERIFY_TIMEOUT_MS,
          signal,
        });
        if (verified) return ip;
      }
    } catch {
      // mDNS blocked or unavailable on school router — silent fallback
    }
    return null;
  }

  // --- Method 4: Fast Parallel Subnet Probe Scanner ---

  async _discoverViaSubnetScan(signal) {
    if (signal.aborted) return null;
    const interfaces = getActiveIpv4Interfaces();
    const targets = buildSubnetScanTargets(interfaces);
    if (targets.length === 0) return null;

    let cursor = 0;
    let foundIp = null;

    const worker = async () => {
      while (!signal.aborted && !foundIp) {
        const idx = cursor++;
        if (idx >= targets.length) break;
        const ip = targets[idx];
        const verified = await this.verifyCandidate(ip, 'subnet', {
          timeoutMs: SUBNET_SCAN_TIMEOUT_MS,
          signal,
        });
        if (verified) {
          foundIp = ip;
          break;
        }
      }
    };

    const workerCount = Math.min(SUBNET_SCAN_CONCURRENCY, targets.length);
    const workers = [];
    for (let i = 0; i < workerCount; i++) {
      workers.push(worker());
    }
    await Promise.all(workers);

    return foundIp;
  }

  // --- Fast Cache / Known IP Check ---

  async _discoverViaCache(signal) {
    if (signal.aborted) return null;
    const candidates = [];
    const cached = this._loadCache();
    if (cached?.ip) candidates.push(cached.ip);
    if (this._state.ip && !candidates.includes(this._state.ip)) {
      candidates.push(this._state.ip);
    }

    for (const ip of candidates) {
      if (signal.aborted) return null;
      const verified = await this.verifyCandidate(ip, 'cache', {
        timeoutMs: 500,
        signal,
      });
      if (verified) return ip;
    }
    return null;
  }

  // --- Orchestrated 4-Method Simultaneous Discovery ---

  async discoverNow() {
    if (this._activeDiscoveryPromise) {
      return this._activeDiscoveryPromise;
    }

    const abortController = new AbortController();
    const { signal } = abortController;
    this._activeDiscoveryAbort = abortController;
    this._state.discovering = true;
    this._state.last_discovery_ms = Date.now();
    this.emit('status', this.getState());

    const run = (async () => {
      try {
        // Fast check cached IP first (typically <100ms on LAN); if it misses, run all 4 methods simultaneously
        const cachedMatch = await this._discoverViaCache(signal);
        if (cachedMatch || signal.aborted) {
          return this.getState();
        }

        // Launch ALL 4 discovery methods simultaneously
        await Promise.allSettled([
          this._discoverViaUdp(signal),
          this._discoverViaSerial(signal),
          this._discoverViaMdns(signal),
          this._discoverViaSubnetScan(signal),
        ]);

        return this.getState();
      } finally {
        if (this._activeDiscoveryAbort === abortController) {
          this._activeDiscoveryAbort = null;
        }
        this._activeDiscoveryPromise = null;
        this._state.discovering = false;
        this.emit('status', this.getState());
      }
    })();

    this._activeDiscoveryPromise = run;
    return run;
  }

  // --- Background 5s Heartbeat & Auto-Recovery ---

  _startHeartbeatLoop() {
    if (this._heartbeatTimer) return;

    this._heartbeatTimer = setInterval(() => {
      if (!this._started || this._heartbeatInFlight) return;
      if (!this._state.connected || !this._state.ip) return;

      this._runHeartbeat().catch(() => {});
    }, HEARTBEAT_INTERVAL_MS);
  }

  async _runHeartbeat() {
    this._heartbeatInFlight = true;
    const ip = this._state.ip;

    try {
      const check = await this._fetchIdentity(ip, HEARTBEAT_TIMEOUT_MS);
      if (check.ok) {
        this._state.consecutive_failures = 0;
        this._state.last_seen_ms = Date.now();
        this._state.last_error = null;
        this._applyIdentityFields(check.identity);
        this.emit('status', this.getState());
        return;
      }

      this._handleHeartbeatFailure(check.reason || 'Heartbeat identity mismatch');
    } catch (err) {
      this._handleHeartbeatFailure(err?.message || 'Heartbeat timeout');
    } finally {
      this._heartbeatInFlight = false;
    }
  }

  _handleHeartbeatFailure(reason) {
    this._state.consecutive_failures += 1;
    this._state.last_error = reason;

    if (this._state.consecutive_failures >= HEARTBEAT_MAX_FAILURES) {
      this._state.connected = false;
      this._state.paired = false;
      const snapshot = this.getState();
      this.emit('disconnected', snapshot);
      this.emit('status', snapshot);

      // Immediately re-run discovery on disconnect
      if (this._started) {
        this.discoverNow().catch(() => {});
      }
    } else {
      this.emit('status', this.getState());
    }
  }

  _startDisconnectedRetryLoop() {
    if (this._retryTimer) return;

    this._retryTimer = setInterval(() => {
      if (!this._started) return;
      if (this._state.connected || this._state.discovering) return;
      this.discoverNow().catch(() => {});
    }, RETRY_DISCOVERY_INTERVAL_MS);
  }
}

export default DiscoveryManager;
