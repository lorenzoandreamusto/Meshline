import type { VideoLayer } from './types';

export interface BitrateProfile {
  layer: VideoLayer;
  maxBitrateBps: number;
  scaleResolutionDownBy: number;
  maxFramerate: number;
}

export function getBitrateProfileForLayer(layer: VideoLayer): BitrateProfile {
  switch (layer) {
    case '720p':
      return {
        layer: '720p',
        maxBitrateBps: 1_500_000,
        scaleResolutionDownBy: 1,
        maxFramerate: 30,
      };
    case '360p':
      return {
        layer: '360p',
        maxBitrateBps: 550_000,
        scaleResolutionDownBy: 2,
        maxFramerate: 24,
      };
    case '180p':
    default:
      return {
        layer: '180p',
        maxBitrateBps: 200_000,
        scaleResolutionDownBy: 4,
        maxFramerate: 15,
      };
  }
}

/**
 * Applies the Hybrid Mesh target video layer directly onto an active WebRTC
 * RTCRtpSender via setParameters() to cap upload bandwidth and CPU encoding load.
 */
export async function applyVideoBitrateProfile(
  sender: RTCRtpSender,
  layer: VideoLayer
): Promise<boolean> {
  if (sender.track?.kind !== 'video') return false;
  if (typeof sender.getParameters !== 'function' || typeof sender.setParameters !== 'function') {
    return false;
  }

  try {
    const params = sender.getParameters();
    const profile = getBitrateProfileForLayer(layer);
    if (!params.encodings || params.encodings.length === 0) {
      params.encodings = [{}];
    }
    params.encodings[0] = {
      ...params.encodings[0],
      maxBitrate: profile.maxBitrateBps,
      scaleResolutionDownBy: profile.scaleResolutionDownBy,
      maxFramerate: profile.maxFramerate,
    };
    await sender.setParameters(params);
    return true;
  } catch {
    return false;
  }
}
