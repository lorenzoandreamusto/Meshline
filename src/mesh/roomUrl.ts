const ROOM_ID_PATTERN = /^[a-z0-9-]{4,32}$/;
const FRAGMENT_KEY_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

function getRandomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return bytes;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Generates a readable 10-character room code grouped as `xxx-xxxx-xxx`.
 */
export function generateRoomId(): string {
  const bytes = getRandomBytes(10);
  const chars = Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]);
  return `${chars.slice(0, 3).join('')}-${chars.slice(3, 7).join('')}-${chars.slice(7, 10).join('')}`;
}

/**
 * Generates a 256-bit base64url room encryption secret kept strictly in the URL
 * fragment (#k=...) so it is never transmitted to Cloudflare Edge servers.
 */
export function generateFragmentKey(): string {
  return toBase64Url(getRandomBytes(32));
}

export function generatePeerId(): string {
  return `p_${toBase64Url(getRandomBytes(9))}`;
}

export function isValidRoomId(roomId: string): boolean {
  return ROOM_ID_PATTERN.test(roomId.trim().toLowerCase());
}

export function extractKeyFromHash(hash: string): string | null {
  const cleaned = hash.startsWith('#') ? hash.slice(1) : hash;
  const params = new URLSearchParams(cleaned);
  const key = params.get('k')?.trim() ?? '';
  return FRAGMENT_KEY_PATTERN.test(key) ? key : null;
}

export interface ParsedJoinTarget {
  roomId: string;
  fragmentKey: string | null;
}

/**
 * Parses either a plain room code (`abc-defg-hij`) or a full invite URL
 * (`https://example.com/r/abc-defg-hij#k=...`) into validated components.
 */
export function parseJoinInput(rawInput: string): ParsedJoinTarget | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  // Handle full URLs or relative paths like /r/abc-defg-hij#k=...
  if (trimmed.includes('/r/') || trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    try {
      const url = trimmed.startsWith('http')
        ? new URL(trimmed)
        : new URL(trimmed, 'https://meshline.local');
      const match = url.pathname.match(/\/r\/([a-zA-Z0-9-]{4,32})/);
      if (!match) return null;
      const roomId = match[1].toLowerCase();
      if (!isValidRoomId(roomId)) return null;
      return {
        roomId,
        fragmentKey: extractKeyFromHash(url.hash),
      };
    } catch {
      return null;
    }
  }

  // Plain room code with optional #k= fragment
  const [codePart, hashPart] = trimmed.split('#');
  const normalized = codePart.trim().toLowerCase();
  if (!isValidRoomId(normalized)) return null;

  return {
    roomId: normalized,
    fragmentKey: hashPart ? extractKeyFromHash(hashPart) : null,
  };
}

export function buildRoomPath(roomId: string, fragmentKey?: string | null): string {
  const normalized = roomId.trim().toLowerCase();
  return fragmentKey ? `/r/${normalized}#k=${fragmentKey}` : `/r/${normalized}`;
}
