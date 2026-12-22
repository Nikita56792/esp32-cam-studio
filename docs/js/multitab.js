/**
 * ESP32-CAM Studio — Multi-Tab Coordination & Apple Theme Engine
 *
 * Zero-dependency ES Module providing:
 *  1. {@link ThemeManager} — Persistent Apple Dark/Light theme controller with
 *     `<meta name="theme-color">`, button icon toggling, and cross-tab `storage` fallback.
 *  2. {@link MultiTabHub} — `BroadcastChannel`-powered multi-tab coordination hub with
 *     deterministic zero-split-brain leader election, peer heartbeats, URL tab routing,
 *     and typed cross-tab state synchronization.
 *
 * Supported MultiTabHub Sync Message Types:
 *  - `'telemetry'`         `{ status, localRec }` — Leader broadcasts fresh `/api/status`
 *                          to all sibling tabs so only 1 tab polls ESP32.
 *  - `'theme'`             `{ theme }` — Instant Dark/Light sync across all tabs.
 *  - `'master-volume'`     `{ volume, muted, boost }` — Instant speaker volume & mute sync
 *                          across all tabs.
 *  - `'audio-lock'`        `{ ownerTabId, mode }` — When one tab starts mic/music PCM
 *                          streaming, other tabs automatically yield their local mic/music
 *                          sender so streams never collide.
 *  - `'camera-changed'`    `{ patch }` — Notifies sibling tabs to reflect
 *                          resolution/quality/flash/led change.
 *  - `'recording-changed'` `{ active }` — Syncs recording state / triggers finder refresh.
 */

const THEME_STORAGE_KEY = 'esp32cam_theme';
const MASTER_VOLUME_STORAGE_KEY = 'esp32cam_master_volume';
const STORAGE_RELAY_KEY = 'esp32cam_multitab_msg';

const THEME_COLORS = Object.freeze({
  light: '#f5f5f7',
  dark: '#0b0b0d',
});

const CHANNEL_NAME = 'esp32cam-studio-v3';
const HEARTBEAT_INTERVAL_MS = 2500;
const PEER_TIMEOUT_MS = 7000;

const INTERNAL_MSG_TYPES = new Set(['hello', 'bye']);

/**
 * Safely read a value from `localStorage`.
 * @param {string} key
 * @returns {string | null}
 */
function safeStorageGet(key) {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

/**
 * Safely write a value to `localStorage`.
 * @param {string} key
 * @param {string} value
 */
function safeStorageSet(key, value) {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore quota / private-mode storage errors
  }
}

/**
 * Normalize a theme value to `'dark'` or `'light'`, or `null` if invalid.
 * @param {unknown} value
 * @returns {'dark' | 'light' | null}
 */
function normalizeTheme(value) {
  if (value === 'dark' || value === 'light') return value;
  return null;
}

// =============================================================================
// ThemeManager
// =============================================================================

/**
 * Apple-style Dark/Light Theme Engine for ESP32-CAM Studio.
 *
 * Persists user preference in `localStorage` under `'esp32cam_theme'`, updates
 * `<html data-theme>`, `<meta name="theme-color">`, and `#btnThemeToggle` icon
 * visibility (`#iconThemeSun` in dark mode, `#iconThemeMoon` in light mode).
 */
export class ThemeManager {
  /**
   * @param {{ onChange?: (theme: 'dark' | 'light', meta: { broadcast: boolean }) => void }} [options]
   */
  constructor({ onChange } = {}) {
    this._key = THEME_STORAGE_KEY;
    this._onChange = typeof onChange === 'function' ? onChange : null;
    this._btnEl = null;
    this._destroyed = false;

    this._onBtnClick = () => {
      this.toggle();
    };

    this._onStorage = (event) => {
      if (!event || event.key !== this._key) return;
      const incoming = normalizeTheme(event.newValue);
      if (!incoming || incoming === this._theme) return;
      this.setTheme(incoming, { broadcast: false, _persist: false });
    };

    this._theme = this._detectInitialTheme();
    this._applyDom(this._theme);

    if (typeof window !== 'undefined') {
      window.addEventListener('storage', this._onStorage);
    }
  }

  /**
   * Resolve initial theme from `<html data-theme>`, `localStorage`, or OS `prefers-color-scheme`.
   * @returns {'dark' | 'light'}
   */
  _detectInitialTheme() {
    if (typeof document !== 'undefined' && document.documentElement) {
      const fromDom = normalizeTheme(document.documentElement.dataset.theme);
      if (fromDom) return fromDom;
    }

    const fromStorage = normalizeTheme(safeStorageGet(this._key));
    if (fromStorage) return fromStorage;

    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      try {
        if (window.matchMedia('(prefers-color-scheme: light)').matches) {
          return 'light';
        }
        if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
          return 'dark';
        }
      } catch {
        // Fallback to dark theme
      }
    }

    return 'dark';
  }

  /**
   * Return the active theme (`'dark'` | `'light'`).
   * @returns {'dark' | 'light'}
   */
  getTheme() {
    return this._theme;
  }

  /**
   * Apply a theme to the document, `<meta name="theme-color">`, `localStorage`,
   * and theme toggle button icons, then invoke `onChange(theme, { broadcast })`.
   *
   * @param {'dark' | 'light'} theme
   * @param {{ broadcast?: boolean, _persist?: boolean }} [options]
   * @returns {'dark' | 'light'}
   */
  setTheme(theme, { broadcast = true, _persist = true } = {}) {
    const next = normalizeTheme(theme);
    if (!next) return this._theme;

    this._theme = next;
    this._applyDom(next);

    if (_persist) {
      safeStorageSet(this._key, next);
    }

    if (this._onChange) {
      this._onChange(next, { broadcast: Boolean(broadcast) });
    }

    return next;
  }

  /**
   * Toggle between `'dark'` and `'light'` themes and broadcast the change.
   * @returns {'dark' | 'light'}
   */
  toggle() {
    const next = this._theme === 'dark' ? 'light' : 'dark';
    return this.setTheme(next, { broadcast: true });
  }

  /**
   * Bind click handler to the theme toggle button (defaults to `#btnThemeToggle`).
   * @param {HTMLElement | null} [btnEl]
   */
  bindButton(btnEl) {
    const target =
      btnEl ||
      (typeof document !== 'undefined' ? document.getElementById('btnThemeToggle') : null);

    if (this._btnEl && this._btnEl !== target) {
      this._btnEl.removeEventListener('click', this._onBtnClick);
    }

    this._btnEl = target || null;

    if (this._btnEl) {
      this._btnEl.removeEventListener('click', this._onBtnClick);
      this._btnEl.addEventListener('click', this._onBtnClick);
      this._syncButtonUI(this._theme);
    }
  }

  /**
   * Synchronize document attributes, theme-color meta tag, and toggle button UI.
   * @param {'dark' | 'light'} theme
   */
  _applyDom(theme) {
    if (typeof document === 'undefined') return;

    const root = document.documentElement;
    if (root) {
      root.dataset.theme = theme;
      root.style.colorScheme = theme;
    }

    const metaThemeColor = document.querySelector('meta[name="theme-color"]');
    if (metaThemeColor) {
      metaThemeColor.setAttribute('content', THEME_COLORS[theme]);
    }

    this._syncButtonUI(theme);
  }

  /**
   * Show `#iconThemeSun` in dark mode (to switch to light) and `#iconThemeMoon`
   * in light mode (to switch to dark), updating accessible labels.
   * @param {'dark' | 'light'} theme
   */
  _syncButtonUI(theme) {
    if (typeof document === 'undefined') return;

    const isDark = theme === 'dark';
    const btn = this._btnEl || document.getElementById('btnThemeToggle');
    const sunIcon =
      (btn && btn.querySelector('#iconThemeSun')) ||
      document.getElementById('iconThemeSun');
    const moonIcon =
      (btn && btn.querySelector('#iconThemeMoon')) ||
      document.getElementById('iconThemeMoon');

    if (sunIcon) {
      sunIcon.classList.toggle('hidden', !isDark);
      sunIcon.toggleAttribute('hidden', !isDark);
    }
    if (moonIcon) {
      moonIcon.classList.toggle('hidden', isDark);
      moonIcon.toggleAttribute('hidden', isDark);
    }

    if (btn) {
      const label = isDark
        ? 'Переключить на светлую тему'
        : 'Переключить на тёмную тему';
      btn.setAttribute('aria-label', label);
      btn.setAttribute('title', label);
      btn.setAttribute('aria-pressed', isDark ? 'false' : 'true');
    }
  }

  /**
   * Clean up event listeners.
   */
  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;

    if (this._btnEl) {
      this._btnEl.removeEventListener('click', this._onBtnClick);
      this._btnEl = null;
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('storage', this._onStorage);
    }
  }
}

// =============================================================================
// MultiTabHub
// =============================================================================

/**
 * Multi-tab coordination hub backed by `BroadcastChannel` (`'esp32cam-studio-v3'`)
 * with `localStorage` fallback.
 *
 * Events dispatched on this `EventTarget`:
 *  - `'peers'`: `CustomEvent<{ count: number, isLeader: boolean, leaderId: string, peers: Array<{ tabId: string, tab: string, visible: boolean, startedAt: number, lastSeen: number }> }>`
 *  - `'sync'`: `CustomEvent<{ type: string, from: string, ts: number, payload: any }>`
 *  - Specific sync message events (`CustomEvent<payload>`):
 *    - `'telemetry'`         `{ status, localRec }` — Leader broadcasts fresh `/api/status` to all sibling tabs so only 1 tab polls ESP32.
 *    - `'theme'`             `{ theme }` — Instant Dark/Light sync across all tabs.
 *    - `'master-volume'`     `{ volume, muted, boost }` — Instant speaker volume & mute sync across all tabs.
 *    - `'audio-lock'`        `{ ownerTabId, mode }` — When one tab starts mic/music PCM streaming, other tabs automatically yield their local mic/music sender so streams never collide.
 *    - `'camera-changed'`    `{ patch }` — Notifies sibling tabs to reflect resolution/quality/flash/led change.
 *    - `'recording-changed'` `{ active }` — Syncs recording state / triggers finder refresh.
 */
export class MultiTabHub extends EventTarget {
  /**
   * @param {{ channelName?: string, initialTab?: string }} [options]
   */
  constructor({ channelName = CHANNEL_NAME, initialTab = 'live' } = {}) {
    super();

    this.channelName = channelName || CHANNEL_NAME;
    this.tabId =
      'tab_' +
      Math.random().toString(36).slice(2, 9) +
      '_' +
      Date.now().toString(36);

    this._startedAt = Date.now();
    this._activeTab = String(initialTab || 'live');
    this._destroyed = false;
    this._lastPeersSignature = '';

    /** @type {Map<string, { tabId: string, tab: string, visible: boolean, startedAt: number, lastSeen: number }>} */
    this._peers = new Map();
    this._updateSelfPeer();

    /** @type {BroadcastChannel | null} */
    this._channel = null;
    if (typeof BroadcastChannel === 'function') {
      try {
        this._channel = new BroadcastChannel(this.channelName);
      } catch {
        this._channel = null;
      }
    }

    this._onChannelMessage = (event) => {
      this._handleIncoming(event?.data);
    };

    this._onStorageMessage = (event) => {
      if (!event || !event.newValue) return;
      // Only handle storage fallback messages when BroadcastChannel is unavailable
      if (this._channel) return;

      if (event.key === THEME_STORAGE_KEY) {
        const theme = normalizeTheme(event.newValue);
        if (theme) {
          this._handleIncoming({
            type: 'theme',
            from: 'storage',
            ts: Date.now(),
            payload: { theme },
          });
        }
        return;
      }

      if (event.key === MASTER_VOLUME_STORAGE_KEY) {
        try {
          const payload = JSON.parse(event.newValue);
          if (payload && typeof payload === 'object') {
            this._handleIncoming({
              type: 'master-volume',
              from: 'storage',
              ts: Date.now(),
              payload,
            });
          }
        } catch {
          // Ignore malformed volume payload
        }
        return;
      }

      if (event.key === STORAGE_RELAY_KEY) {
        try {
          const msg = JSON.parse(event.newValue);
          this._handleIncoming(msg);
        } catch {
          // Ignore malformed relay message
        }
      }
    };

    this._onVisibilityChange = () => {
      if (this._destroyed) return;
      this._updateSelfPeer();
      this._sendHello({ announce: false });
      this._emitPeersIfChanged();
    };

    this._onUnload = () => {
      this._sendBye();
    };

    this._onPageShow = (event) => {
      if (this._destroyed || !event?.persisted) return;
      this._updateSelfPeer();
      this._sendHello({ announce: true });
      this._emitPeersIfChanged();
    };

    if (this._channel) {
      this._channel.addEventListener('message', this._onChannelMessage);
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('storage', this._onStorageMessage);
      window.addEventListener('beforeunload', this._onUnload);
      window.addEventListener('pagehide', this._onUnload);
      window.addEventListener('pageshow', this._onPageShow);
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this._onVisibilityChange);
    }

    this._heartbeatTimer = setInterval(() => {
      if (this._destroyed) return;
      this._updateSelfPeer();
      this._pruneStalePeers();
      this._sendHello({ announce: false });
      this._emitPeersIfChanged();
    }, HEARTBEAT_INTERVAL_MS);

    // Announce immediately so existing sibling tabs reply right away
    this._sendHello({ announce: true });
    this._emitPeersIfChanged();
  }

  /**
   * Check whether the current document tab is visible.
   * @returns {boolean}
   */
  _isDocumentVisible() {
    if (typeof document === 'undefined') return true;
    return document.visibilityState !== 'hidden';
  }

  /**
   * Update this tab's own peer record in `this._peers`.
   * @returns {{ tabId: string, tab: string, visible: boolean, startedAt: number, lastSeen: number }}
   */
  _updateSelfPeer() {
    const selfRecord = {
      tabId: this.tabId,
      tab: this._activeTab,
      visible: this._isDocumentVisible(),
      startedAt: this._startedAt,
      lastSeen: Date.now(),
    };
    this._peers.set(this.tabId, selfRecord);
    return selfRecord;
  }

  /**
   * Remove remote peers that have been silent for more than `7000ms`.
   * @returns {boolean} True if at least one stale peer was pruned.
   */
  _pruneStalePeers() {
    const now = Date.now();
    let pruned = false;

    for (const [id, peer] of this._peers.entries()) {
      if (id === this.tabId) continue;
      if (now - Number(peer.lastSeen || 0) > PEER_TIMEOUT_MS) {
        this._peers.delete(id);
        pruned = true;
      }
    }

    return pruned;
  }

  /**
   * Post a raw message object across the active transport (`BroadcastChannel` or `localStorage`).
   * @param {Record<string, any>} message
   */
  _postRaw(message) {
    if (this._destroyed) return;

    if (this._channel) {
      try {
        this._channel.postMessage(message);
        return;
      } catch {
        // Channel may already be closed
      }
    }

    // Fallback when BroadcastChannel is unsupported
    if (message.type === 'theme' && message.payload && message.payload.theme) {
      safeStorageSet(THEME_STORAGE_KEY, String(message.payload.theme));
      return;
    }

    if (message.type === 'master-volume' && message.payload) {
      try {
        safeStorageSet(MASTER_VOLUME_STORAGE_KEY, JSON.stringify(message.payload));
      } catch {
        // Ignore serialization failure
      }
      return;
    }

    try {
      safeStorageSet(STORAGE_RELAY_KEY, JSON.stringify(message));
    } catch {
      // Ignore serialization failure
    }
  }

  /**
   * Send a `'hello'` presence heartbeat to all sibling tabs.
   * @param {{ announce?: boolean }} [options]
   */
  _sendHello({ announce = false } = {}) {
    const self = this._updateSelfPeer();
    this._postRaw({
      type: 'hello',
      from: this.tabId,
      ts: self.lastSeen,
      payload: {
        tabId: self.tabId,
        tab: self.tab,
        visible: self.visible,
        startedAt: self.startedAt,
        lastSeen: self.lastSeen,
        announce: Boolean(announce),
      },
    });
  }

  /**
   * Notify sibling tabs that this tab is unloading or being destroyed.
   */
  _sendBye() {
    this._postRaw({
      type: 'bye',
      tabId: this.tabId,
      from: this.tabId,
      ts: Date.now(),
    });
  }

  /**
   * Process an incoming message from a sibling tab.
   * @param {any} msg
   */
  _handleIncoming(msg) {
    if (this._destroyed || !msg || typeof msg !== 'object') return;

    const type = typeof msg.type === 'string' ? msg.type : '';
    if (!type) return;

    const senderId = typeof msg.from === 'string' ? msg.from : (typeof msg.tabId === 'string' ? msg.tabId : '');
    if (senderId && senderId === this.tabId) return;

    const now = Date.now();

    if (type === 'hello') {
      const payload = msg.payload && typeof msg.payload === 'object' ? msg.payload : msg;
      const peerId = typeof payload.tabId === 'string' && payload.tabId ? payload.tabId : senderId;
      if (!peerId || peerId === this.tabId) return;

      const isNewPeer = !this._peers.has(peerId);
      const startedAt = Number(payload.startedAt);

      this._peers.set(peerId, {
        tabId: peerId,
        tab: typeof payload.tab === 'string' && payload.tab ? payload.tab : 'live',
        visible: Boolean(payload.visible),
        startedAt: Number.isFinite(startedAt) && startedAt > 0 ? startedAt : now,
        lastSeen: now,
      });

      this._pruneStalePeers();
      this._emitPeersIfChanged();

      // Reply once so newly opened tabs learn about this tab immediately
      if (isNewPeer || payload.announce === true) {
        this._sendHello({ announce: false });
      }
      return;
    }

    if (type === 'bye') {
      const leavingId = typeof msg.tabId === 'string' && msg.tabId ? msg.tabId : senderId;
      if (leavingId && leavingId !== this.tabId && this._peers.delete(leavingId)) {
        this._emitPeersIfChanged();
      }
      return;
    }

    // Standard cross-tab sync message
    const payload = msg.payload !== undefined ? msg.payload : {};
    const ts = Number.isFinite(Number(msg.ts)) ? Number(msg.ts) : now;

    this.dispatchEvent(
      new CustomEvent('sync', {
        detail: {
          type,
          from: senderId,
          ts,
          payload,
        },
      })
    );

    if (!INTERNAL_MSG_TYPES.has(type)) {
      this.dispatchEvent(new CustomEvent(type, { detail: payload }));
    }
  }

  /**
   * Return all alive peers (including self) sorted by leader election priority:
   *  1. `visible === true` before `visible === false`
   *  2. Smallest `startedAt`
   *  3. Lexicographically smallest `tabId`
   *
   * @returns {Array<{ tabId: string, tab: string, visible: boolean, startedAt: number, lastSeen: number }>}
   */
  _getSortedAlivePeers() {
    this._updateSelfPeer();
    this._pruneStalePeers();

    const list = Array.from(this._peers.values(), (peer) => ({
      tabId: peer.tabId,
      tab: peer.tab,
      visible: Boolean(peer.visible),
      startedAt: peer.startedAt,
      lastSeen: peer.lastSeen,
    }));

    list.sort((a, b) => {
      if (a.visible !== b.visible) return a.visible ? -1 : 1;
      if (a.startedAt !== b.startedAt) return a.startedAt - b.startedAt;
      if (a.tabId < b.tabId) return -1;
      if (a.tabId > b.tabId) return 1;
      return 0;
    });

    return list;
  }

  /**
   * Return the deterministically elected leader `tabId`.
   * @returns {string}
   */
  getLeaderId() {
    const sorted = this._getSortedAlivePeers();
    return sorted.length > 0 ? sorted[0].tabId : this.tabId;
  }

  /**
   * Deterministic, zero-split-brain leader election check.
   * Among all alive tabs (peers + self), prefers `visible === true`,
   * tie-breaks by smallest `startedAt`, then lexicographically smallest `tabId`.
   *
   * @returns {boolean}
   */
  isLeader() {
    return this.getLeaderId() === this.tabId;
  }

  /**
   * Return a snapshot list of all currently live tabs (leader first).
   * @returns {Array<{ tabId: string, tab: string, visible: boolean, startedAt: number, lastSeen: number }>}
   */
  getPeers() {
    return this._getSortedAlivePeers();
  }

  /**
   * Return the number of currently live tabs (`>= 1`).
   * @returns {number}
   */
  getTabCount() {
    return Math.max(1, this._getSortedAlivePeers().length);
  }

  /**
   * Dispatch `'peers'` whenever leadership, peer count, or peer state changes.
   */
  _emitPeersIfChanged() {
    const peers = this._getSortedAlivePeers();
    const count = Math.max(1, peers.length);
    const leaderId = peers.length > 0 ? peers[0].tabId : this.tabId;
    const isLeader = leaderId === this.tabId;

    const signature =
      `${count}|${leaderId}|` +
      peers.map((p) => `${p.tabId}:${p.tab}:${p.visible ? 1 : 0}`).join(',');

    if (signature === this._lastPeersSignature) return;
    this._lastPeersSignature = signature;

    this.dispatchEvent(
      new CustomEvent('peers', {
        detail: {
          count,
          isLeader,
          leaderId,
          peers,
        },
      })
    );
  }

  /**
   * Broadcast a typed sync message to all sibling tabs.
   *
   * Supported sync message types:
   *  - `'telemetry'`: `{ status, localRec }` — leader broadcasts fresh `/api/status`
   *  - `'theme'`: `{ theme }` — Dark/Light theme sync
   *  - `'master-volume'`: `{ volume, muted, boost }` — speaker volume & mute sync
   *  - `'audio-lock'`: `{ ownerTabId, mode }` — exclusive PCM audio sender coordination
   *  - `'camera-changed'`: `{ patch }` — camera setting update notification
   *  - `'recording-changed'`: `{ active }` — recording state / finder refresh notification
   *
   * @param {string} type
   * @param {Record<string, any>} [payload]
   */
  broadcast(type, payload = {}) {
    if (this._destroyed || !type || typeof type !== 'string') return;

    const envelope = {
      type,
      from: this.tabId,
      ts: Date.now(),
      payload: payload === undefined ? {} : payload,
    };

    this._postRaw(envelope);
  }

  /**
   * Update this tab's active Studio section name and announce to peers via `'hello'`.
   * @param {string} tabName
   */
  setActiveTab(tabName) {
    const next = String(tabName || '').trim();
    if (!next) return;

    this._activeTab = next;
    this._updateSelfPeer();
    this._sendHello({ announce: false });
    this._emitPeersIfChanged();
  }

  /**
   * Build a clean URL with `?tab=<tabName>` (preserving current origin/path and any
   * `?bridge=` query parameter) and open it in a new browser tab.
   *
   * @param {string} [tabName='live']
   * @returns {Window | null}
   */
  openNewTab(tabName = 'live') {
    if (typeof window === 'undefined' || !window.location) return null;

    const current = new URL(window.location.href);
    const target = new URL(current.pathname, current.origin);

    const bridge = current.searchParams.get('bridge');
    if (bridge) {
      target.searchParams.set('bridge', bridge);
    }
    target.searchParams.set('tab', String(tabName || 'live'));

    return window.open(target.toString(), '_blank');
  }

  /**
   * Read the initial tab from `URLSearchParams.get('tab')` or `location.hash`,
   * returning a valid tab name from `validTabs` or `null`.
   *
   * @param {Iterable<string>} [validTabs]
   * @returns {string | null}
   */
  getInitialTabFromUrl(validTabs) {
    if (typeof window === 'undefined' || !window.location) return null;

    const allowed = validTabs
      ? new Set(Array.from(validTabs, (tab) => String(tab).trim()))
      : null;

    const isAllowed = (candidate) => {
      if (!candidate) return false;
      return allowed ? allowed.has(candidate) : true;
    };

    try {
      const params = new URLSearchParams(window.location.search);
      const queryTab = (params.get('tab') || '').trim();
      if (isAllowed(queryTab)) return queryTab;
    } catch {
      // Ignore malformed search query
    }

    const hashTab = String(window.location.hash || '').replace(/^#/, '').trim();
    if (isAllowed(hashTab)) return hashTab;

    return null;
  }

  /**
   * Synchronize `?tab=<tabName>` in the browser address bar using
   * `history.replaceState` without polluting the browser back stack.
   *
   * @param {string} tabName
   */
  syncUrlTab(tabName) {
    if (
      typeof window === 'undefined' ||
      !window.location ||
      !window.history ||
      typeof window.history.replaceState !== 'function'
    ) {
      return;
    }

    const next = String(tabName || '').trim();
    if (!next) return;

    try {
      const url = new URL(window.location.href);
      if (url.searchParams.get('tab') === next && !url.hash) {
        return;
      }
      url.searchParams.set('tab', next);
      url.hash = '';
      window.history.replaceState(window.history.state, '', url.toString());
    } catch {
      // Ignore SecurityError in opaque origins
    }
  }

  /**
   * Stop heartbeat timers, detach listeners, announce `'bye'`, and close `BroadcastChannel`.
   */
  destroy() {
    if (this._destroyed) return;

    this._sendBye();
    this._destroyed = true;

    if (this._heartbeatTimer !== null) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }

    if (typeof window !== 'undefined') {
      window.removeEventListener('storage', this._onStorageMessage);
      window.removeEventListener('beforeunload', this._onUnload);
      window.removeEventListener('pagehide', this._onUnload);
      window.removeEventListener('pageshow', this._onPageShow);
    }

    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this._onVisibilityChange);
    }

    if (this._channel) {
      try {
        this._channel.removeEventListener('message', this._onChannelMessage);
        this._channel.close();
      } catch {
        // Ignore close errors
      }
      this._channel = null;
    }
  }
}
