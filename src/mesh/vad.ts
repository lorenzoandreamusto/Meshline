/**
 * Web Audio API Voice Activity Detector (VAD)
 * Samples RMS audio energy across local & remote MediaStreams at 10 Hz
 * without waking React on every animation frame. Automatically resumes
 * suspended AudioContexts on the first user interaction.
 */

export interface VadCallbacks {
  onActiveSpeakerChange: (peerId: string | null) => void;
  onLocalLevel?: (level: number) => void;
}

interface TrackedAudio {
  source: MediaStreamAudioSourceNode;
  analyser: AnalyserNode;
  buffer: Uint8Array<ArrayBuffer>;
}

const SPEAKING_THRESHOLD = 0.035;
const HOLD_MS = 1200;

export class VoiceActivityMonitor {
  private ctx: AudioContext | null = null;
  private readonly sources = new Map<string, TrackedAudio>();
  private readonly callbacks: VadCallbacks;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private currentSpeaker: string | null = null;
  private lastSpokeAt = 0;
  private localPeerId: string | null = null;
  private unlockHandler: (() => void) | null = null;

  constructor(callbacks: VadCallbacks) {
    this.callbacks = callbacks;
  }

  attachStream(peerId: string, stream: MediaStream | null, isLocal = false): void {
    if (isLocal) this.localPeerId = peerId;
    this.detachPeer(peerId);

    if (!stream || stream.getAudioTracks().length === 0) return;
    if (typeof window === 'undefined' || typeof AudioContext === 'undefined') return;

    try {
      if (!this.ctx) {
        this.ctx = new AudioContext();
        this.ensureAudioContextResumed();
      } else if (this.ctx.state === 'suspended') {
        void this.ctx.resume().catch(() => {});
      }

      const source = this.ctx.createMediaStreamSource(stream);
      const analyser = this.ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.5;
      source.connect(analyser);

      const buffer = new Uint8Array(new ArrayBuffer(analyser.fftSize));
      this.sources.set(peerId, { source, analyser, buffer });
      this.ensurePolling();
    } catch {
      // AudioContext blocked or unsupported in headless environment
    }
  }

  detachPeer(peerId: string): void {
    const existing = this.sources.get(peerId);
    if (!existing) return;
    try {
      existing.source.disconnect();
      existing.analyser.disconnect();
    } catch {
      // Already disconnected
    }
    this.sources.delete(peerId);
  }

  destroy(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.removeUnlockListeners();
    for (const peerId of Array.from(this.sources.keys())) {
      this.detachPeer(peerId);
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }

  private ensureAudioContextResumed(): void {
    if (!this.ctx) return;
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    if (typeof window === 'undefined' || this.unlockHandler) return;

    this.unlockHandler = () => {
      if (this.ctx && this.ctx.state === 'suspended') {
        void this.ctx.resume().catch(() => {});
      }
      if (!this.ctx || this.ctx.state === 'running') {
        this.removeUnlockListeners();
      }
    };
    window.addEventListener('pointerdown', this.unlockHandler, { passive: true });
    window.addEventListener('keydown', this.unlockHandler, { passive: true });
  }

  private removeUnlockListeners(): void {
    if (typeof window !== 'undefined' && this.unlockHandler) {
      window.removeEventListener('pointerdown', this.unlockHandler);
      window.removeEventListener('keydown', this.unlockHandler);
    }
    this.unlockHandler = null;
  }

  private ensurePolling(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      if (this.ctx && this.ctx.state === 'suspended') return;

      let loudestPeer: string | null = null;
      let loudestRms = SPEAKING_THRESHOLD;

      for (const [peerId, entry] of this.sources.entries()) {
        entry.analyser.getByteTimeDomainData(entry.buffer);
        let sumSq = 0;
        for (let i = 0; i < entry.buffer.length; i++) {
          const centered = (entry.buffer[i] - 128) / 128;
          sumSq += centered * centered;
        }
        const rms = Math.sqrt(sumSq / entry.buffer.length);

        if (peerId === this.localPeerId && this.callbacks.onLocalLevel) {
          this.callbacks.onLocalLevel(Math.min(1, rms * 5));
        }

        if (rms > loudestRms) {
          loudestRms = rms;
          loudestPeer = peerId;
        }
      }

      const now = Date.now();
      if (loudestPeer) {
        this.lastSpokeAt = now;
        if (this.currentSpeaker !== loudestPeer) {
          this.currentSpeaker = loudestPeer;
          this.callbacks.onActiveSpeakerChange(loudestPeer);
        }
      } else if (this.currentSpeaker && now - this.lastSpokeAt > HOLD_MS) {
        this.currentSpeaker = null;
        this.callbacks.onActiveSpeakerChange(null);
      }
    }, 100);
  }
}
