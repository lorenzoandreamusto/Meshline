/**
 * Local browser-only MediaRecorder helper.
 * Records active call streams directly to a downloadable WebM file without
 * uploading any bytes to a server.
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

  isSupported(): boolean {
    return typeof window !== 'undefined' && typeof MediaRecorder !== 'undefined';
  }

  start(primaryStream: MediaStream | null): boolean {
    if (!this.isSupported() || this.recorder) return false;

    let streamToRecord = primaryStream;
    // If joining in avatar mode (no webcam/mic), synthesize a lightweight canvas stream so local recording still works cleanly
    if (!streamToRecord || streamToRecord.getTracks().length === 0) {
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
      if (typeof canvas.captureStream !== 'function') return false;
      this.fallbackCanvasStream = canvas.captureStream(10);
      streamToRecord = this.fallbackCanvasStream;
    }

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
      this.cleanupFallback();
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
        this.cleanupFallback();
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
        this.cleanupFallback();
        resolve(null);
      }
    });
  }

  private cleanupFallback(): void {
    this.fallbackCanvasStream?.getTracks().forEach((t) => t.stop());
    this.fallbackCanvasStream = null;
  }
}
