import React, { useEffect, useRef, useState } from 'react';
import { Mic, MicOff, Video, VideoOff, Lock, ArrowLeft, Volume2 } from 'lucide-react';
import { VoiceActivityMonitor } from '../mesh/vad';

export interface PreCallSettings {
  displayName: string;
  audioEnabled: boolean;
  videoEnabled: boolean;
  audioDeviceId: string;
  videoDeviceId: string;
  outputDeviceId: string;
  stream: MediaStream | null;
}

interface PreCallLobbyProps {
  roomId: string;
  fragmentKey: string | null;
  initialDisplayName: string;
  onDisplayNameChange: (name: string) => void;
  onJoinCall: (settings: PreCallSettings) => void;
  onBack: () => void;
}

export const PreCallLobby: React.FC<PreCallLobbyProps> = ({
  roomId,
  fragmentKey,
  initialDisplayName,
  onDisplayNameChange,
  onJoinCall,
  onBack,
}) => {
  const [name, setName] = useState(initialDisplayName);
  const [audioEnabled, setAudioEnabled] = useState(true);
  const [videoEnabled, setVideoEnabled] = useState(true);
  const [audioInputs, setAudioInputs] = useState<MediaDeviceInfo[]>([]);
  const [videoInputs, setVideoInputs] = useState<MediaDeviceInfo[]>([]);
  const [audioOutputs, setAudioOutputs] = useState<MediaDeviceInfo[]>([]);
  const [audioDeviceId, setAudioDeviceId] = useState('');
  const [videoDeviceId, setVideoDeviceId] = useState('');
  const [outputDeviceId, setOutputDeviceId] = useState('');
  const [previewStream, setPreviewStream] = useState<MediaStream | null>(null);
  const [micLevel, setMicLevel] = useState(0);
  const [deviceNotice, setDeviceNotice] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const joinedRef = useRef(false);
  const audioEnabledRef = useRef(audioEnabled);
  const videoEnabledRef = useRef(videoEnabled);

  useEffect(() => {
    audioEnabledRef.current = audioEnabled;
  }, [audioEnabled]);

  useEffect(() => {
    videoEnabledRef.current = videoEnabled;
  }, [videoEnabled]);

  useEffect(() => {
    let active = true;
    const vad = new VoiceActivityMonitor({
      onActiveSpeakerChange: () => {},
      onLocalLevel: (lvl) => {
        if (active) setMicLevel(lvl);
      },
    });

    async function applyAcquiredStream(stream: MediaStream, notice: string | null) {
      if (!active) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      // Preserve the user's current mute / camera-off toggles across device switches
      stream.getAudioTracks().forEach((t) => {
        t.enabled = audioEnabledRef.current;
      });
      stream.getVideoTracks().forEach((t) => {
        t.enabled = videoEnabledRef.current;
      });

      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = stream;
      setPreviewStream(stream);
      setDeviceNotice(notice);
      vad.attachStream('preview-local', stream, true);

      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        if (!active) return;
        setAudioInputs(devices.filter((d) => d.kind === 'audioinput'));
        setVideoInputs(devices.filter((d) => d.kind === 'videoinput'));
        setAudioOutputs(devices.filter((d) => d.kind === 'audiooutput'));
      } catch {
        // Device enumeration optional
      }
    }

    async function setupPreview() {
      if (!navigator.mediaDevices?.getUserMedia) {
        setVideoEnabled(false);
        setAudioEnabled(false);
        setDeviceNotice('Camera and microphone capture are unavailable in this browser.');
        return;
      }

      const audioConstraint: MediaTrackConstraints | boolean = audioDeviceId
        ? { deviceId: { exact: audioDeviceId } }
        : true;
      const videoConstraint: MediaTrackConstraints = videoDeviceId
        ? { deviceId: { exact: videoDeviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }
        : { width: { ideal: 1280 }, height: { ideal: 720 } };

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: audioConstraint,
          video: videoConstraint,
        });
        await applyAcquiredStream(stream, null);
        return;
      } catch {
        // Fallback to audio-only when no camera is attached or camera permission is denied
      }

      try {
        const audioOnlyStream = await navigator.mediaDevices.getUserMedia({
          audio: audioConstraint,
          video: false,
        });
        if (!active) {
          audioOnlyStream.getTracks().forEach((t) => t.stop());
          return;
        }
        setVideoEnabled(false);
        await applyAcquiredStream(
          audioOnlyStream,
          'No camera detected. Joined with microphone active in audio-only mode.'
        );
      } catch {
        if (!active) return;
        setVideoEnabled(false);
        setAudioEnabled(false);
        setDeviceNotice(
          'No camera or microphone detected. You can still join in avatar mode with chat, whiteboard, and P2P files.'
        );
      }
    }

    void setupPreview();

    return () => {
      active = false;
      vad.destroy();
      if (!joinedRef.current) {
        streamRef.current?.getTracks().forEach((t) => t.stop());
      }
    };
  }, [audioDeviceId, videoDeviceId]);

  const hasLiveVideo =
    videoEnabled && Boolean(previewStream?.getVideoTracks().some((t) => t.readyState === 'live'));

  useEffect(() => {
    if (videoRef.current && hasLiveVideo) {
      videoRef.current.srcObject = previewStream;
    }
  }, [previewStream, hasLiveVideo]);

  useEffect(() => {
    if (!streamRef.current) return;
    streamRef.current.getAudioTracks().forEach((t) => {
      t.enabled = audioEnabled;
    });
  }, [audioEnabled]);

  useEffect(() => {
    if (!streamRef.current) return;
    streamRef.current.getVideoTracks().forEach((t) => {
      t.enabled = videoEnabled;
    });
  }, [videoEnabled]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = name.trim() || 'Participant';
    onDisplayNameChange(cleaned);
    joinedRef.current = true;
    onJoinCall({
      displayName: cleaned,
      audioEnabled: audioEnabled && Boolean(streamRef.current?.getAudioTracks().length),
      videoEnabled: videoEnabled && Boolean(streamRef.current?.getVideoTracks().length),
      audioDeviceId,
      videoDeviceId,
      outputDeviceId,
      stream: streamRef.current,
    });
  };

  return (
    <div className="flex min-h-screen flex-col bg-[#0B0F17] text-slate-100">
      <header className="flex h-16 items-center justify-between border-b border-[#1E293B] bg-[#0F1521] px-6">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[#243044] bg-[#131A26] px-3 text-xs font-medium text-slate-200 hover:bg-[#1B2435] cursor-pointer"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Back</span>
          </button>
          <span className="font-display text-base font-bold text-white">Meshline</span>
          <span className="text-slate-600" aria-hidden="true">/</span>
          <span className="font-mono text-xs text-slate-300">{roomId}</span>
        </div>

        <div className="hidden items-center gap-2 text-xs text-slate-400 sm:flex">
          <Lock className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
          <span>{fragmentKey ? 'Zero-knowledge E2EE key ready' : 'Standard DTLS-SRTP room'}</span>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 items-center px-6 py-10">
        <div className="grid w-full grid-cols-1 gap-8 lg:grid-cols-12">
          {/* Left: Camera & Microphone Check */}
          <div className="flex flex-col gap-4 lg:col-span-7">
            <div className="relative aspect-video overflow-hidden rounded-xl border border-[#243044] bg-[#131A26]">
              {hasLiveVideo ? (
                <video
                  ref={videoRef}
                  autoPlay
                  playsInline
                  muted
                  className="h-full w-full -scale-x-100 object-cover"
                />
              ) : (
                <div className="flex h-full w-full flex-col items-center justify-center p-6 text-center">
                  <div className="flex h-20 w-20 items-center justify-center rounded-full border border-[#2D3B52] bg-[#1B2538] font-display text-2xl font-bold text-white">
                    {(name.trim() || 'YO').slice(0, 2).toUpperCase()}
                  </div>
                  <p className="mt-3 text-sm font-medium text-slate-200">
                    {name.trim() || 'Your preview'}
                  </p>
                  <p className="mt-1 text-xs text-slate-400">Camera off</p>
                </div>
              )}

              <div className="absolute inset-x-0 bottom-0 flex items-center justify-between gap-3 bg-gradient-to-t from-black/80 via-black/40 to-transparent px-4 py-3">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setAudioEnabled((v) => !v)}
                    aria-pressed={!audioEnabled}
                    className={`inline-flex h-10 items-center gap-1.5 rounded-lg px-3.5 text-xs font-medium cursor-pointer ${
                      audioEnabled
                        ? 'bg-[#161F30] text-white border border-[#2D3B52]'
                        : 'bg-red-600/25 text-red-200 border border-red-500/40'
                    }`}
                  >
                    {audioEnabled ? <Mic className="h-4 w-4" aria-hidden="true" /> : <MicOff className="h-4 w-4" aria-hidden="true" />}
                    <span>{audioEnabled ? 'Mic On' : 'Mic Off'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setVideoEnabled((v) => !v)}
                    aria-pressed={!videoEnabled}
                    className={`inline-flex h-10 items-center gap-1.5 rounded-lg px-3.5 text-xs font-medium cursor-pointer ${
                      videoEnabled
                        ? 'bg-[#161F30] text-white border border-[#2D3B52]'
                        : 'bg-red-600/25 text-red-200 border border-red-500/40'
                    }`}
                  >
                    {videoEnabled ? <Video className="h-4 w-4" aria-hidden="true" /> : <VideoOff className="h-4 w-4" aria-hidden="true" />}
                    <span>{videoEnabled ? 'Camera On' : 'Camera Off'}</span>
                  </button>
                </div>

                {/* Live Mic Level Meter */}
                <div className="flex items-center gap-2 text-xs text-slate-300">
                  <Volume2 className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                  <div className="h-2 w-24 overflow-hidden rounded-full bg-[#1E293B]">
                    <div
                      className="h-full bg-emerald-500 transition-transform duration-100 origin-left"
                      style={{ transform: `scaleX(${audioEnabled ? Math.max(0.04, micLevel) : 0})` }}
                    />
                  </div>
                </div>
              </div>
            </div>

            {deviceNotice && (
              <p className="rounded-lg border border-[#243044] bg-[#131A26] px-4 py-2.5 text-xs text-slate-300">
                {deviceNotice}
              </p>
            )}
          </div>

          {/* Right: Device Selectors & Join Form */}
          <form
            onSubmit={handleSubmit}
            className="flex flex-col justify-between rounded-xl border border-[#243044] bg-[#0F1521] p-6 lg:col-span-5"
          >
            <div className="space-y-4">
              <div>
                <h1 className="font-display text-xl font-bold text-white">Ready to join?</h1>
                <p className="mt-1 text-xs text-slate-400">
                  Room <span className="font-mono text-slate-200">{roomId}</span> · STUN-only P2P Hybrid Mesh
                </p>
              </div>

              <div>
                <label htmlFor="lobby-name" className="block text-xs font-medium text-slate-300">
                  Display name
                </label>
                <input
                  id="lobby-name"
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Alex Rivera"
                  maxLength={32}
                  className="mt-1.5 h-10 w-full rounded-lg border border-[#243044] bg-[#131A26] px-3 text-sm text-white placeholder:text-slate-500 focus:border-[#3B82F6] focus:outline-none"
                />
              </div>

              <div>
                <label htmlFor="lobby-mic" className="block text-xs font-medium text-slate-300">
                  Microphone
                </label>
                <select
                  id="lobby-mic"
                  value={audioDeviceId}
                  onChange={(e) => setAudioDeviceId(e.target.value)}
                  className="mt-1.5 h-10 w-full rounded-lg border border-[#243044] bg-[#131A26] px-3 text-xs text-slate-200 focus:border-[#3B82F6] focus:outline-none"
                >
                  <option value="">System default microphone</option>
                  {audioInputs.map((d, idx) => (
                    <option key={d.deviceId || idx} value={d.deviceId}>
                      {d.label || `Microphone ${idx + 1}`}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label htmlFor="lobby-cam" className="block text-xs font-medium text-slate-300">
                  Camera
                </label>
                <select
                  id="lobby-cam"
                  value={videoDeviceId}
                  onChange={(e) => setVideoDeviceId(e.target.value)}
                  className="mt-1.5 h-10 w-full rounded-lg border border-[#243044] bg-[#131A26] px-3 text-xs text-slate-200 focus:border-[#3B82F6] focus:outline-none"
                >
                  <option value="">System default camera</option>
                  {videoInputs.map((d, idx) => (
                    <option key={d.deviceId || idx} value={d.deviceId}>
                      {d.label || `Camera ${idx + 1}`}
                    </option>
                  ))}
                </select>
              </div>

              {audioOutputs.length > 0 && (
                <div>
                  <label htmlFor="lobby-speaker" className="block text-xs font-medium text-slate-300">
                    Speaker output
                  </label>
                  <select
                    id="lobby-speaker"
                    value={outputDeviceId}
                    onChange={(e) => setOutputDeviceId(e.target.value)}
                    className="mt-1.5 h-10 w-full rounded-lg border border-[#243044] bg-[#131A26] px-3 text-xs text-slate-200 focus:border-[#3B82F6] focus:outline-none"
                  >
                    <option value="">System default speaker</option>
                    {audioOutputs.map((d, idx) => (
                      <option key={d.deviceId || idx} value={d.deviceId}>
                        {d.label || `Speaker ${idx + 1}`}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>

            <button
              type="submit"
              className="mt-6 h-11 w-full rounded-lg bg-[#1D4ED8] px-5 text-sm font-semibold text-white transition-colors hover:bg-[#2563EB] cursor-pointer"
            >
              Join Call Now
            </button>
          </form>
        </div>
      </main>
    </div>
  );
};
