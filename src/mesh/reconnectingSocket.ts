/**
 * Reconnecting WebSocket wrapper with bounded exponential backoff + jitter
 * and a pure sliding-window rate limiter used for signaling hardening.
 */

export function computeReconnectDelayMs(attempt: number, baseMs = 500, maxMs = 15000): number {
  const safeAttempt = Math.max(0, Math.min(attempt, 10));
  const raw = Math.min(maxMs, baseMs * Math.pow(2, safeAttempt));
  return Math.round(raw);
}

export class TokenBucketLimiter {
  private readonly capacity: number;
  private readonly refillPerMs: number;
  private tokens: number;
  private lastRefillMs: number;

  constructor(capacity: number, windowMs: number, nowMs = Date.now()) {
    this.capacity = capacity;
    this.refillPerMs = capacity / windowMs;
    this.tokens = capacity;
    this.lastRefillMs = nowMs;
  }

  allow(nowMs = Date.now()): boolean {
    const elapsed = Math.max(0, nowMs - this.lastRefillMs);
    if (elapsed > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerMs);
      this.lastRefillMs = nowMs;
    }
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }
}

export interface ReconnectingSocketCallbacks {
  onOpen: (isReconnect: boolean) => void;
  onMessage: (raw: string) => void;
  onStatusChange: (status: 'connecting' | 'connected' | 'reconnecting' | 'closed') => void;
}

export class ReconnectingSignalingSocket {
  private readonly url: string;
  private readonly callbacks: ReconnectingSocketCallbacks;
  private ws: WebSocket | null = null;
  private attempt = 0;
  private hasConnectedOnce = false;
  private closedByUser = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(url: string, callbacks: ReconnectingSocketCallbacks) {
    this.url = url;
    this.callbacks = callbacks;
  }

  connect(): void {
    this.closedByUser = false;
    this.openSocket();
  }

  send(payload: Record<string, unknown>): boolean {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }

  close(): void {
    this.closedByUser = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.ws?.close(1000, 'Client left room');
    this.ws = null;
    this.callbacks.onStatusChange('closed');
  }

  private openSocket(): void {
    if (this.closedByUser) return;
    this.callbacks.onStatusChange(this.hasConnectedOnce ? 'reconnecting' : 'connecting');

    const ws = new WebSocket(this.url);
    this.ws = ws;

    ws.onopen = () => {
      const isReconnect = this.hasConnectedOnce;
      this.hasConnectedOnce = true;
      this.attempt = 0;
      this.callbacks.onStatusChange('connected');
      this.callbacks.onOpen(isReconnect);

      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = setInterval(() => {
        this.send({ type: 'ping' });
      }, 25_000);
    };

    ws.onmessage = (event) => {
      if (typeof event.data === 'string') {
        this.callbacks.onMessage(event.data);
      }
    };

    ws.onclose = (event) => {
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      // Do not loop reconnect if explicitly rejected (403 locked / 4001 replaced / 4003 denied)
      if (this.closedByUser || event.code === 4001 || event.code === 4003) {
        this.callbacks.onStatusChange('closed');
        return;
      }

      this.callbacks.onStatusChange('reconnecting');
      const delay = computeReconnectDelayMs(this.attempt);
      const jitter = Math.round(Math.random() * 250);
      this.attempt += 1;

      this.reconnectTimer = setTimeout(() => {
        this.openSocket();
      }, delay + jitter);
    };

    ws.onerror = () => {
      // onclose handles reconnect cleanly
    };
  }
}
