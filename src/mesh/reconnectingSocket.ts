/**
 * Reconnecting WebSocket wrapper with bounded exponential backoff + jitter
 * and a pure sliding-window rate limiter used for signaling hardening.
 */

export const TERMINAL_CLOSE_CODES = new Set([4001, 4003, 4004, 4008, 4009]);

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
  onTerminalClose?: (code: number, reason: string) => void;
}

export class ReconnectingSignalingSocket {
  private readonly baseUrl: string;
  private readonly callbacks: ReconnectingSocketCallbacks;
  private ws: WebSocket | null = null;
  private sessionToken: string | null = null;
  private attempt = 0;
  private hasConnectedOnce = false;
  private closedByUser = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(url: string, callbacks: ReconnectingSocketCallbacks) {
    this.baseUrl = url;
    this.callbacks = callbacks;
  }

  setSessionToken(token: string | null): void {
    this.sessionToken = token;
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

  private buildConnectUrl(): string {
    if (!this.sessionToken) return this.baseUrl;
    const sep = this.baseUrl.includes('?') ? '&' : '?';
    return `${this.baseUrl}${sep}sessionToken=${encodeURIComponent(this.sessionToken)}`;
  }

  private openSocket(): void {
    if (this.closedByUser) return;
    this.callbacks.onStatusChange(this.hasConnectedOnce ? 'reconnecting' : 'connecting');

    const ws = new WebSocket(this.buildConnectUrl());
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

      // Stop reconnecting on explicit terminal rejections (replaced, denied, locked, full, conflict)
      if (this.closedByUser || TERMINAL_CLOSE_CODES.has(event.code)) {
        this.callbacks.onStatusChange('closed');
        if (!this.closedByUser && TERMINAL_CLOSE_CODES.has(event.code)) {
          this.callbacks.onTerminalClose?.(event.code, event.reason || '');
        }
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
