import { EventEmitter } from 'node:events';
import { TikTokLiveConnection, WebcastEvent, ControlEvent, UserOfflineError } from 'tiktok-live-connector';

/**
 * Wraps the unofficial TikTok LIVE connector. Emits:
 *   'chat'   ({id, name}, text)
 *   'status' ({state: 'disconnected'|'connecting'|'connected'|'retrying', username, message})
 * Keeping TikTok behind this one file means that if the library breaks or you
 * swap to another chat tool, nothing else needs to change.
 */
export class TikTokChat extends EventEmitter {
  constructor() {
    super();
    this.conn = null;
    this.username = null;
    this.wantConnected = false;
    this.retryTimer = null;
    this.retryDelay = 5000;
    this.status = { state: 'disconnected', username: null, message: '' };
  }

  setStatus(state, message = '') {
    this.status = { state, username: this.username, message };
    this.emit('status', this.status);
  }

  async connect(username) {
    this.disconnect();
    this.username = String(username).trim().replace(/^@/, '');
    if (!this.username) return;
    this.wantConnected = true;
    this.retryDelay = 5000;
    await this.open();
  }

  async open() {
    clearTimeout(this.retryTimer);
    this.setStatus('connecting');
    // processInitialData: false -> don't replay chat sent before we connected.
    // EULER_API_KEY (optional, from .env) gives this app its own signing quota
    // instead of the shared free pool, which TikTok sometimes starves of chat.
    const apiKey = process.env.EULER_API_KEY || undefined;
    const conn = new TikTokLiveConnection(this.username, { processInitialData: false, apiKey });
    this.conn = conn;

    conn.on(WebcastEvent.CHAT, (data) => {
      // Field names differ between library versions (v2.6 sends `content` and
      // `user.displayId`; its README still says `comment` and `user.uniqueId`).
      const user = data.user ?? {};
      const id = user.uniqueId || user.displayId || user.userId;
      const text = data.content ?? data.comment;
      if (!id || typeof text !== 'string') {
        console.warn('[tiktok] chat message in an unexpected format:', Object.keys(data), Object.keys(user));
        return;
      }
      this.emit('chat', { id: String(id), name: user.nickname || String(id) }, text);
    });
    conn.on(ControlEvent.DISCONNECTED, () => {
      if (this.conn === conn) this.retryLater('Connection dropped');
    });
    conn.on(WebcastEvent.STREAM_END, () => {
      if (this.conn === conn) {
        this.wantConnected = false;
        this.conn = null; // so the 'disconnected' that follows doesn't trigger a retry
        this.setStatus('disconnected', 'Stream ended');
      }
    });
    conn.on(ControlEvent.ERROR, (err) => console.warn('[tiktok] error:', err?.exception?.message ?? err?.message ?? err));

    try {
      const state = await conn.connect();
      if (this.conn !== conn) return; // disconnected while connecting
      this.retryDelay = 5000;
      this.setStatus('connected', `Room ${state.roomId}`);
    } catch (err) {
      if (this.conn !== conn) return;
      const message = err instanceof UserOfflineError
        ? `@${this.username} is not live yet`
        : (err?.message ?? String(err));
      this.retryLater(message);
    }
  }

  retryLater(message) {
    clearTimeout(this.retryTimer); // a failed connect can report twice; keep one timer
    if (!this.wantConnected) return this.setStatus('disconnected', message);
    const secs = Math.round(this.retryDelay / 1000);
    this.setStatus('retrying', `${message}. Retrying in ${secs}s`);
    this.retryTimer = setTimeout(() => this.open(), this.retryDelay);
    this.retryDelay = Math.min(this.retryDelay * 2, 60000);
  }

  disconnect() {
    this.wantConnected = false;
    clearTimeout(this.retryTimer);
    const conn = this.conn;
    this.conn = null;
    if (conn) {
      try { conn.disconnect(); } catch { /* already closed */ }
    }
    this.setStatus('disconnected');
  }
}
