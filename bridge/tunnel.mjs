/**
 * Mac Bridge Outbound Reverse-Tunnel Manager (Cloudflare Quick Tunnel + GitHub Gist Rendezvous)
 *
 * Bypasses School Wi-Fi AP/Client Isolation (L2 ARP isolation) & VPN routing automatically:
 * 1. Launches `cloudflared tunnel --url http://127.0.0.1:8787` to get a free public TLS endpoint.
 * 2. Publishes ONLY the non-secret tunnel URL to the public GitHub Gist via local `gh gist edit`.
 * 3. Accepts the exclusive WSS uplink `/ws/esp-uplink` from ESP32CAM-7F9D5C (38:18:2B:7F:9D:5C).
 * 4. Multiplexes live MJPEG frames (0x01), HTTP RPC requests/responses (0x02), and HW-508 PCM audio (0x03).
 */

import { spawn, execFile } from 'node:child_process';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const RENDEZVOUS_GIST_ID = '8df27e7b80d28db234fd9dbb0ad0c1f6';

const FRAME_TYPE_JPEG = 0x01;
const FRAME_TYPE_RPC_RESP = 0x02;
const FRAME_TYPE_AUDIO_PCM = 0x03;

export class TunnelManager extends EventEmitter {
  constructor({ bridgePort = 8787, deviceId, targetMac, pairToken }) {
    super();
    this.bridgePort = bridgePort;
    this.deviceId = deviceId;
    this.targetMac = targetMac.toUpperCase();
    this.pairToken = pairToken;

    this.tunnelUrl = null;
    this._cfProc = null;
    this._stopping = false;
    this._espWs = null;
    this._streamWanted = false;
    this._nextReqId = 1;
    this._pendingRpcs = new Map();
    this._udpSocket = null;
    this._udpAuthedPeers = new Map();
    this._udpFrames = new Map();
    this._lastUdpFrameId = 0;
    this._lastUdpPacketAt = 0;
    this._livenessTimer = null;

    this.espInfo = {
      connected: false,
      ip: null,
      mac: this.targetMac,
      device_id: this.deviceId,
      ssid: null,
      bssid: null,
      rssi: null,
      firmware: null,
      last_seen_ms: null,
    };
  }

  start() {
    this._startUdpVideoReceiver();
    this._startLivenessWatchdog();
    if (process.env.BRIDGE_DISABLE_TUNNEL === '1') {
      console.log('[Tunnel] Cloudflared disabled via BRIDGE_DISABLE_TUNNEL=1');
      return;
    }
    this._stopping = false;
    this._spawnCloudflared();
  }

  _startLivenessWatchdog() {
    if (this._livenessTimer) return;
    this._livenessTimer = setInterval(() => {
      if (!this._espWs || !this.espInfo.connected) return;
      const age = Date.now() - (this.espInfo.last_seen_ms || 0);
      if (age > 14000) {
        console.warn(`[Tunnel] ESP32 uplink stale (${Math.round(age / 1000)}s without heartbeat) — closing zombie socket`);
        const dead = this._espWs;
        this._espWs = null;
        this.espInfo.connected = false;
        this._rejectAllRpcs('ESP32 uplink timed out');
        try { dead.close(1001, 'Heartbeat timeout'); } catch {}
        try { dead.socket?.destroy(); } catch {}
        this.emit('status', this.getEspState());
      }
    }, 4000);
    this._livenessTimer.unref?.();
  }

  _startUdpVideoReceiver() {
    if (this._udpSocket) return;
    const udpPort = Number(process.env.UDP_VIDEO_PORT || 8788);
    const sock = dgram.createSocket('udp4');
    this._udpSocket = sock;

    sock.on('error', (err) => {
      console.warn(`[Tunnel-UDP] Socket error: ${err.message}`);
    });

    sock.on('message', (msg, rinfo) => {
      if (msg.length < 4) return;
      const peerKey = `${rinfo.address}:${rinfo.port}`;

      // Handshake: "E3HI" + PAIR_TOKEN -> reply "E3OK"
      if (msg[0] === 0x45 && msg[1] === 0x33 && msg[2] === 0x48 && msg[3] === 0x49) {
        const token = msg.subarray(4).toString('utf8').trim();
        if (token === this.pairToken) {
          const wasKnown = this._udpAuthedPeers.has(peerKey);
          this._udpAuthedPeers.set(peerKey, Date.now());
          // Reset frame-ID watermark on new NAT peer or after idle gap (handles ESP32 reboot!)
          if (!wasKnown || (Date.now() - this._lastUdpPacketAt > 2000)) {
            this._lastUdpFrameId = 0;
            this._udpFrames.clear();
          }
          const ack = Buffer.from('E3OK');
          sock.send(ack, rinfo.port, rinfo.address);
        }
        return;
      }

      // Video chunk: "E3VF" (4B) + frameId (4B BE) + chunkIdx (1B) + totalChunks (1B) + tag (2B) + data
      if (msg.length >= 13 && msg[0] === 0x45 && msg[1] === 0x33 && msg[2] === 0x56 && msg[3] === 0x46) {
        const tag = msg.readUInt16BE(10);
        if (tag !== 0x9a4e) return;
        const now = Date.now();
        const authedAt = this._udpAuthedPeers.get(peerKey);
        if (!authedAt && !this.isEspConnected()) return;
        this._udpAuthedPeers.set(peerKey, now);

        const frameId = msg.readUInt32BE(4);
        const chunkIdx = msg[8];
        const totalChunks = msg[9];
        if (totalChunks === 0 || totalChunks > 64 || chunkIdx >= totalChunks) return;

        // If ESP32 rebooted and restarted frameId from 1 (or >1.5s since last UDP packet), reset watermark!
        if (
          (this._lastUdpPacketAt > 0 && now - this._lastUdpPacketAt > 1500) ||
          (frameId < 16 && this._lastUdpFrameId > 32)
        ) {
          this._lastUdpFrameId = 0;
          this._udpFrames.clear();
        }
        this._lastUdpPacketAt = now;
        if (frameId <= this._lastUdpFrameId && this._lastUdpFrameId - frameId < 100000) return;

        let entry = this._udpFrames.get(frameId);
        if (!entry) {
          entry = {
            total: totalChunks,
            received: 0,
            parts: new Array(totalChunks),
            createdAt: now,
          };
          this._udpFrames.set(frameId, entry);
          // Prune stale incomplete frames
          if (this._udpFrames.size > 6) {
            for (const [fid, f] of this._udpFrames.entries()) {
              if (fid < frameId - 4 || now - f.createdAt > 350) {
                this._udpFrames.delete(fid);
              }
            }
          }
        }

        if (!entry.parts[chunkIdx]) {
          entry.parts[chunkIdx] = Buffer.from(msg.subarray(12));
          entry.received++;
        }

        if (entry.received === entry.total) {
          this._udpFrames.delete(frameId);
          this._lastUdpFrameId = frameId;
          const jpeg = Buffer.concat(entry.parts);
          if (jpeg.length > 4 && jpeg[0] === 0xff && jpeg[1] === 0xd8) {
            this.espInfo.last_seen_ms = now;
            this.emit('frame', jpeg);
          }
        }
      }
    });

    sock.bind(udpPort, '0.0.0.0', () => {
      console.log(`[Tunnel-UDP] Turbo video receiver listening on UDP 0.0.0.0:${udpPort}`);
    });
  }

  stop() {
    this._stopping = true;
    if (this._livenessTimer) {
      clearInterval(this._livenessTimer);
      this._livenessTimer = null;
    }
    if (this._udpSocket) {
      try { this._udpSocket.close(); } catch {}
      this._udpSocket = null;
    }
    if (this._espWs) {
      try { this._espWs.close(1001, 'Bridge shutdown'); } catch {}
      this._espWs = null;
    }
    if (this._cfProc) {
      try { this._cfProc.kill('SIGTERM'); } catch {}
      this._cfProc = null;
    }
    this._rejectAllRpcs('Bridge shutting down');
  }

  isEspConnected() {
    return Boolean(this._espWs && this._espWs.isOpen && this.espInfo.connected);
  }

  getEspState() {
    return {
      connected: this.isEspConnected(),
      paired: this.isEspConnected(),
      discovering: false,
      ip: this.espInfo.ip,
      mac: this.espInfo.mac,
      device_id: this.espInfo.device_id,
      target_mac: this.targetMac,
      method: this.isEspConnected() ? 'wss-tunnel' : null,
      last_seen_ms: this.espInfo.last_seen_ms,
      rssi: this.espInfo.rssi,
      ssid: this.espInfo.ssid,
      bssid: this.espInfo.bssid,
      hostname: 'esp32cam-7f9d5c',
      firmware: this.espInfo.firmware || '2.0.0',
      stream_port: 81,
      audio_ws_path: '/ws/audio',
      tunnel_url: this.tunnelUrl,
    };
  }

  setStreamWanted(wanted, forceSend = false) {
    const next = Boolean(wanted);
    if (!forceSend && this._streamWanted === next && !next) return;
    this._streamWanted = next;
    if (this._espWs && this._espWs.isOpen) {
      this._espWs.sendJson({ t: 'stream', on: next });
    }
  }

  pushAudioPcm(buf) {
    if (!this.isEspConnected() || !buf || buf.length === 0) return false;
    const out = Buffer.allocUnsafe(1 + buf.length);
    out[0] = FRAME_TYPE_AUDIO_PCM;
    buf.copy(out, 1);
    return this._espWs.sendBinary(out);
  }

  stopAudio() {
    if (!this.isEspConnected()) return false;
    return this._espWs.sendJson({ t: 'audio_stop' });
  }

  /**
   * Forward an HTTP request to ESP32 over the WSS uplink.
   * Returns { statusCode, contentType, body: Buffer } or streams directly into `res` if provided.
   */
  proxyHttp(method, reqPath, bodyStr = '', { timeoutMs = 25000, res = null, corsHeaders = {} } = {}) {
    return new Promise((resolve, reject) => {
      if (!this.isEspConnected()) {
        reject(Object.assign(new Error('ESP32 WSS tunnel not connected'), { statusCode: 503 }));
        return;
      }

      const id = this._nextReqId++;
      if (this._nextReqId > 0x7fffffff) this._nextReqId = 1;

      const timer = setTimeout(() => {
        this._pendingRpcs.delete(id);
        reject(Object.assign(new Error(`ESP32 tunnel RPC timeout (${reqPath})`), { statusCode: 504 }));
      }, timeoutMs);

      this._pendingRpcs.set(id, {
        id,
        res,
        corsHeaders,
        headersSent: false,
        chunks: [],
        statusCode: 200,
        contentType: 'application/json',
        timer,
        resolve,
        reject,
      });

      const sent = this._espWs.sendJson({
        t: 'req',
        id,
        method,
        path: reqPath,
        body: bodyStr || '',
      });

      if (!sent) {
        clearTimeout(timer);
        this._pendingRpcs.delete(id);
        reject(Object.assign(new Error('Failed to send RPC over WSS tunnel'), { statusCode: 502 }));
      }
    });
  }

  /**
   * Handle authenticated `/ws/esp-uplink` connection from ESP32-CAM.
   */
  attachEspWebSocket(ws, url) {
    const devId = url.searchParams.get('device_id') || '';
    const mac = (url.searchParams.get('mac') || '').toUpperCase();
    const token = url.searchParams.get('token') || '';

    if (devId !== this.deviceId || mac !== this.targetMac || token !== this.pairToken) {
      console.warn(`[Tunnel] Rejected unauthorized uplink: id=${devId} mac=${mac}`);
      ws.close(1008, 'Unauthorized device');
      return false;
    }

    if (this._espWs && this._espWs !== ws) {
      try { this._espWs.close(1000, 'Replaced by newer uplink'); } catch {}
    }

    this._espWs = ws;
    this.espInfo.connected = true;
    this.espInfo.last_seen_ms = Date.now();
    // Reset UDP frame watermark on every new ESP32 uplink so post-reboot frames #1..N are never dropped!
    this._lastUdpFrameId = 0;
    this._udpFrames.clear();
    console.log(`[Tunnel] ESP32CAM-7F9D5C (${mac}) connected via WSS Reverse-Tunnel!`);

    if (this._streamWanted) {
      ws.sendJson({ t: 'stream', on: true });
    }

    ws.onMessage = ({ opcode, data }) => {
      this.espInfo.last_seen_ms = Date.now();

      if (opcode === 0x02 && data.length >= 2) {
        const frameType = data[0];
        if (frameType === FRAME_TYPE_JPEG) {
          const jpeg = data.subarray(1);
          this.emit('frame', jpeg);
        } else if (frameType === FRAME_TYPE_RPC_RESP && data.length >= 9) {
          this._handleRpcChunk(data);
        }
        return;
      }

      if (opcode === 0x01) {
        try {
          const msg = JSON.parse(data.toString('utf8'));
          if (msg.t === 'hello') {
            this.espInfo.ip = msg.ip || this.espInfo.ip;
            this.espInfo.ssid = msg.ssid || this.espInfo.ssid;
            this.espInfo.bssid = msg.bssid || this.espInfo.bssid;
            this.espInfo.rssi = typeof msg.rssi === 'number' ? msg.rssi : this.espInfo.rssi;
            this.espInfo.firmware = msg.firmware || this.espInfo.firmware;
            // Reply with lightweight heartbeat ACK so ESP32 detects half-open NAT drops within 16s
            ws.sendJson({ t: 'ack', ts: Date.now() });
            this.emit('status', this.getEspState());
          }
        } catch {
          // ignore non-JSON
        }
      }
    };

    ws.onClose = () => {
      if (this._espWs === ws) {
        this._espWs = null;
        this.espInfo.connected = false;
        this._rejectAllRpcs('ESP32 WSS uplink disconnected');
        console.log('[Tunnel] ESP32CAM-7F9D5C uplink disconnected.');
        this.emit('status', this.getEspState());
      }
    };

    this.emit('status', this.getEspState());
    return true;
  }

  _handleRpcChunk(buf) {
    const reqId = buf.readUInt32BE(1);
    const statusCode = buf.readUInt16BE(5);
    const isFinal = (buf[7] & 1) !== 0;
    const ctLen = buf[8];
    if (buf.length < 9 + ctLen) return;
    const contentType = buf.subarray(9, 9 + ctLen).toString('utf8') || 'application/octet-stream';
    const bodyChunk = buf.subarray(9 + ctLen);

    const pending = this._pendingRpcs.get(reqId);
    if (!pending) return;

    pending.statusCode = statusCode;
    pending.contentType = contentType;

    if (pending.res) {
      if (!pending.headersSent && !pending.res.headersSent) {
        pending.headersSent = true;
        pending.res.writeHead(statusCode, {
          ...pending.corsHeaders,
          'Content-Type': contentType,
          'Cache-Control': 'no-store',
          'X-ESP-Transport': 'wss-tunnel',
        });
      }
      if (bodyChunk.length > 0 && !pending.res.writableEnded) {
        pending.res.write(bodyChunk);
      }
      if (isFinal) {
        clearTimeout(pending.timer);
        this._pendingRpcs.delete(reqId);
        if (!pending.res.writableEnded) pending.res.end();
        pending.resolve({ statusCode, contentType });
      }
    } else {
      if (bodyChunk.length > 0) pending.chunks.push(Buffer.from(bodyChunk));
      if (isFinal) {
        clearTimeout(pending.timer);
        this._pendingRpcs.delete(reqId);
        pending.resolve({
          statusCode,
          contentType,
          body: Buffer.concat(pending.chunks),
        });
      }
    }
  }

  _rejectAllRpcs(reason) {
    for (const [id, p] of this._pendingRpcs.entries()) {
      clearTimeout(p.timer);
      if (p.res && !p.res.writableEnded) {
        try { p.res.end(); } catch {}
      }
      p.reject(Object.assign(new Error(reason), { statusCode: 502 }));
      this._pendingRpcs.delete(id);
    }
  }

  _spawnCloudflared() {
    if (this._stopping) return;
    const cfBin = fs.existsSync('/usr/local/bin/cloudflared')
      ? '/usr/local/bin/cloudflared'
      : 'cloudflared';

    const proc = spawn(
      cfBin,
      ['tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', `http://127.0.0.1:${this.bridgePort}`],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    this._cfProc = proc;

    const handleOutput = (chunk) => {
      const text = chunk.toString('utf8');
      const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
      if (match && match[0] !== this.tunnelUrl) {
        this.tunnelUrl = match[0];
        console.log(`[Tunnel] Cloudflare Quick Tunnel LIVE: ${this.tunnelUrl}`);
        this._publishGistRendezvous(this.tunnelUrl);
        this.emit('tunnel', this.tunnelUrl);
      }
    };

    proc.stdout.on('data', handleOutput);
    proc.stderr.on('data', handleOutput);

    proc.on('error', (err) => {
      console.warn(`[Tunnel] cloudflared spawn error: ${err.message}`);
    });

    proc.on('exit', (code) => {
      if (this._cfProc === proc) this._cfProc = null;
      if (!this._stopping) {
        console.warn(`[Tunnel] cloudflared exited (${code}), restarting in 5s...`);
        setTimeout(() => this._spawnCloudflared(), 5000);
      }
    });
  }

  _publishGistRendezvous(url) {
    const tmpFile = path.join(os.tmpdir(), 'esp32cam_rendezvous.json');
    const payload = JSON.stringify({
      device_id: this.deviceId,
      tunnel: url,
      updated_at: Date.now(),
    });
    fs.writeFileSync(tmpFile, payload, 'utf8');

    const ghBin = fs.existsSync('/opt/homebrew/bin/gh') ? '/opt/homebrew/bin/gh' : 'gh';
    execFile(
      ghBin,
      ['gist', 'edit', RENDEZVOUS_GIST_ID, '-f', 'esp32cam_rendezvous.json', tmpFile],
      { timeout: 15000 },
      (err) => {
        if (err) {
          console.warn(`[Tunnel] Failed to update rendezvous Gist: ${err.message}`);
        } else {
          console.log(`[Tunnel] Published rendezvous Gist (${RENDEZVOUS_GIST_ID}) -> ${url}`);
        }
      }
    );
  }
}
