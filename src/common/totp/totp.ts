import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

// TOTP RFC 6238 (SHA-1, 6 digit, 30 detik) — kompatibel dengan Google Authenticator (FR-AUTH-006/008).
export const PERIOD_SECONDS = 30;
const DIGITS = 6;
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function generateSecret(): Buffer {
  return randomBytes(20); // 160 bit (FR-AUTH-006)
}

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function currentStep(now = Date.now()): number {
  return Math.floor(now / 1000 / PERIOD_SECONDS);
}

export function codeAt(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', secret).update(counter).digest();
  const offset = h[h.length - 1] & 0xf;
  const bin = (h.readUInt32BE(offset) & 0x7fffffff) % 10 ** DIGITS;
  return String(bin).padStart(DIGITS, '0');
}

/** Langkah waktu yang cocok dalam toleransi ±1 langkah (FR-AUTH-008), atau null. */
export function matchStep(secret: Buffer, code: string, now = Date.now()): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const step = currentStep(now);
  for (const s of [step - 1, step, step + 1]) {
    if (codeAt(secret, s) === code) return s;
  }
  return null;
}

export function otpauthUrl(secret: Buffer, account: string): string {
  const label = `Jejak%20Amanah:${encodeURIComponent(account)}`;
  return `otpauth://totp/${label}?secret=${base32Encode(secret)}&issuer=Jejak%20Amanah&digits=6&period=30`;
}

// Enkripsi secret AES-256-GCM (NFR-SEC-03). Blob: [versi kunci 1 B][IV 12 B][tag 16 B][ciphertext].
// Rotasi: naikkan TOTP_ENC_KEY_VERSION, simpan kunci lama di TOTP_ENC_KEY_V<n> sampai semua secret dienkripsi ulang.
export interface TotpKeys {
  current: number;
  keys: Map<number, Buffer>;
}

export function loadTotpKeys(env: NodeJS.ProcessEnv | Record<string, unknown>): TotpKeys {
  const current = Number(env.TOTP_ENC_KEY_VERSION ?? 1);
  const keys = new Map<number, Buffer>();
  for (const [name, value] of Object.entries(env)) {
    const m = /^TOTP_ENC_KEY_V(\d+)$/.exec(name);
    if (m && typeof value === 'string') keys.set(Number(m[1]), Buffer.from(value, 'base64'));
  }
  if (typeof env.TOTP_ENC_KEY === 'string') keys.set(current, Buffer.from(env.TOTP_ENC_KEY, 'base64'));
  const key = keys.get(current);
  if (!key || key.length !== 32) throw new Error('TOTP_ENC_KEY wajib 32 byte (base64). Lihat .env.example.');
  return { current, keys };
}

export function encryptSecret(secret: Buffer, k: TotpKeys): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', k.keys.get(k.current)!, iv);
  const ct = Buffer.concat([cipher.update(secret), cipher.final()]);
  return Buffer.concat([Buffer.from([k.current]), iv, cipher.getAuthTag(), ct]);
}

export function decryptSecret(blob: Uint8Array, k: TotpKeys): Buffer {
  const buf = Buffer.from(blob);
  const key = k.keys.get(buf[0]);
  if (!key) throw new Error(`Kunci TOTP versi ${buf[0]} tidak tersedia`);
  const decipher = createDecipheriv('aes-256-gcm', key, buf.subarray(1, 13));
  decipher.setAuthTag(buf.subarray(13, 29));
  return Buffer.concat([decipher.update(buf.subarray(29)), decipher.final()]);
}

const BACKUP_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // tanpa 0/O/1/I agar mudah dibaca

/** 10 kode cadangan 8 karakter (FR-AUTH-007). */
export function generateBackupCodes(count = 10): string[] {
  return Array.from({ length: count }, () =>
    Array.from(randomBytes(8), (b) => BACKUP_ALPHABET[b % BACKUP_ALPHABET.length]).join(''),
  );
}

export function normalizeBackupCode(code: string): string {
  return code.replace(/[\s-]/g, '').toUpperCase();
}
