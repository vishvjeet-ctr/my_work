/**
 * Managed SSE EventSource client with automatic Last-Event-ID recovery and status callbacks.
 */
export class ControlTowerSseClient {
  constructor({ onEvent, onStatusChange }) {
    this.onEvent = onEvent;
    this.onStatusChange = onStatusChange;
    this.source = null;
    this.lastEventId = null;
    this.reconnectDelayMs = 1500;
    this.timer = null;
    this.stopped = false;
  }

  connect() {
    this.stopped = false;
    this._open();
  }

  disconnect() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.source) {
      this.source.close();
      this.source = null;
    }
    this.onStatusChange?.('disconnected');
  }

  _open() {
    if (this.stopped) return;
    if (this.source) this.source.close();
    const qs = this.lastEventId ? `?lastEventId=${encodeURIComponent(this.lastEventId)}` : '';
    const src = new EventSource(`/api/control-tower/events/stream${qs}`);
    this.source = src;
    this.onStatusChange?.('connecting');

    src.addEventListener('connected', () => {
      this.reconnectDelayMs = 1500;
      this.onStatusChange?.('live');
    });

    src.addEventListener('heartbeat', () => {
      this.onStatusChange?.('live');
    });

    src.addEventListener('telemetry', (e) => {
      if (e.lastEventId) this.lastEventId = e.lastEventId;
      try {
        const parsed = JSON.parse(e.data);
        this.onEvent?.(parsed);
      } catch {
        // Ignore malformed frame
      }
    });

    src.onerror = () => {
      src.close();
      this.onStatusChange?.('reconnecting');
      if (!this.stopped) {
        const delay = Math.min(15000, this.reconnectDelayMs);
        this.reconnectDelayMs *= 1.5;
        this.timer = setTimeout(() => this._open(), delay);
      }
    };
  }
}
