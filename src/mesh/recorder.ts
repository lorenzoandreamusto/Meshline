/**
 * Local browser-only MediaRecorder helper.
 * Mixes local and remote call audio streams alongside active video directly
 * into a downloadable WebM file without uploading any bytes to a server.
 */

export interface RecordingResult {
  blobUrl: string;
  fileName: string;
  sizeBytes: number;
  durationMs: number;
}

export class LocalCallRecorder {
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private startedAt = 0;
  private fallbackCanvasStream: MediaStream | null = null;
  private mixAudioCtx: AudioContext | null = null;

  isSupported(): boolean {
    return typeof window !== 'undefined' && typeof MediaRecorder !== 'undefined';
  }

  start(primaryStream: MediaStream | null, remoteStreams: MediaStream[] = []): boolean {
    if (!this.isSupported() || this.recorder) return false;

    const allStreams = [primaryStream, ...remoteStreams].filter(
      (s): s is MediaStream => Boolean(s)
    );
    const liveVideoTrack =
      allStreams
        .flatMap((s) => s.getVideoTracks())
        .find((t) => t.readyState === 'live') ?? null;

    const audioStreams = allStreams.filter((s) =>
      s.getAudioTracks().some((t) => t.readyState === 'live')
    );

    const outputTracks: MediaStreamTrack[] = [];

    if (liveVideoTrack) {
      outputTracks.push(liveVideoTrack);
    } else {
      // Synthesize a lightweight canvas track so audio-only/avatar recordings stay playable WebM
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 360;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#0F172A';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = '#E2E8F0';
        ctx.font = '600 20px sans-serif';
        ctx.fillText('Meshline Local Recording (Avatar Mode)', 110, 185);
      }
      if (typeof canvas.captureStream === 'function') {
        this.fallbackCanvasStream = canvas.captureStream(10);
        outputTracks.push(...this.fallbackCanvasStream.getVideoTracks());
      }
    }

    if (audioStreams.length === 1) {
      const track = audioStreams[0].getAudioTracks().find((t) => t.readyState === 'live');
      if (track) outputTracks.push(track);
    } else if (audioStreams.length > 1 && typeof AudioContext !== 'undefined') {
      try {
        this.mixAudioCtx = new AudioContext();
        const dest = this.mixAudioCtx.createMediaStreamDestination();
        for (const stream of audioStreams) {
          const src = this.mixAudioCtx.createMediaStreamSource(stream);
          src.connect(dest);
        }
        outputTracks.push(...dest.stream.getAudioTracks());
      } catch {
        const fallbackTrack = audioStreams[0].getAudioTracks().find((t) => t.readyState === 'live');
        if (fallbackTrack) outputTracks.push(fallbackTrack);
      }
    }

    if (outputTracks.length === 0) {
      this.cleanupResources();
      return false;
    }

    const streamToRecord = new MediaStream(outputTracks);
    const mimeCandidates = [
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm',
    ];
    const mimeType = mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m)) ?? '';

    try {
      this.chunks = [];
      this.startedAt = Date.now();
      this.recorder = mimeType
        ? new MediaRecorder(streamToRecord, { mimeType })
        : new MediaRecorder(streamToRecord);

      this.recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) {
          this.chunks.push(event.data);
        }
      };

      this.recorder.start(500);
      return true;
    } catch {
      this.cleanupResources();
      this.recorder = null;
      return false;
    }
  }

  stop(roomId: string): Promise<RecordingResult | null> {
    return new Promise((resolve) => {
      if (!this.recorder) {
        resolve(null);
        return;
      }

      const active = this.recorder;
      const durationMs = Math.max(0, Date.now() - this.startedAt);

      active.onstop = () => {
        const blob = new Blob(this.chunks, { type: active.mimeType || 'video/webm' });
        const blobUrl = URL.createObjectURL(blob);
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        this.recorder = null;
        this.chunks = [];
        this.cleanupResources();
        resolve({
          blobUrl,
          fileName: `meshline-${roomId}-${ts}.webm`,
          sizeBytes: blob.size,
          durationMs,
        });
      };

      try {
        active.stop();
      } catch {
        this.recorder = null;
        this.cleanupResources();
        resolve(null);
      }
    });
  }

  destroy(): void {
    if (this.recorder) {
      try {
        this.recorder.onstop = null;
        if (this.recorder.state !== 'inactive') {
          this.recorder.stop();
        }
      } catch {
        // Already inactive
      }
      this.recorder = null;
    }
    this.chunks = [];
    this.cleanupResources();
  }

  private cleanupResources(): void {
    this.fallbackCanvasStream?.getTracks().forEach((t) => t.stop());
    this.fallbackCanvasStream = null;
    if (this.mixAudioCtx) {
      void this.mixAudioCtx.close().catch(() => {});
      this.mixAudioCtx = null;
    }
  }
}
