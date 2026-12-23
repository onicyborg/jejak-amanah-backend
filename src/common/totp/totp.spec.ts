import {
  base32Encode,
  codeAt,
  decryptSecret,
  encryptSecret,
  generateBackupCodes,
  loadTotpKeys,
  matchStep,
} from './totp';

// Vektor uji RFC 6238 lampiran B (SHA-1, secret ASCII "12345678901234567890"), 6 digit terakhir.
const RFC_SECRET = Buffer.from('12345678901234567890');

describe('TOTP (FR-AUTH-006/008)', () => {
  it.each([
    [59, '287082'],
    [1111111109, '081804'],
    [1234567890, '005924'],
    [2000000000, '279037'],
  ])('vektor RFC pada t=%i', (t, code) => {
    expect(codeAt(RFC_SECRET, Math.floor(t / 30))).toBe(code);
  });

  it('menerima ±1 langkah, menolak ±2', () => {
    const now = 1_800_000_000_000;
    const step = Math.floor(now / 30_000);
    expect(matchStep(RFC_SECRET, codeAt(RFC_SECRET, step - 1), now)).toBe(step - 1);
    expect(matchStep(RFC_SECRET, codeAt(RFC_SECRET, step + 1), now)).toBe(step + 1);
    expect(matchStep(RFC_SECRET, codeAt(RFC_SECRET, step + 2), now)).toBeNull();
    expect(matchStep(RFC_SECRET, '12ab56', now)).toBeNull();
  });

  it('base32 sesuai RFC 4648', () => {
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
  });

  it('enkripsi bolak-balik dan mendukung kunci lama (NFR-SEC-03)', () => {
    const v1 = Buffer.alloc(32, 1).toString('base64');
    const v2 = Buffer.alloc(32, 2).toString('base64');
    const old = loadTotpKeys({ TOTP_ENC_KEY: v1 });
    const blob = encryptSecret(RFC_SECRET, old);
    const rotated = loadTotpKeys({ TOTP_ENC_KEY: v2, TOTP_ENC_KEY_VERSION: '2', TOTP_ENC_KEY_V1: v1 });
    expect(decryptSecret(blob, rotated)).toEqual(RFC_SECRET);
    expect(encryptSecret(RFC_SECRET, rotated)[0]).toBe(2);
  });

  it('10 kode cadangan 8 karakter tanpa huruf membingungkan (FR-AUTH-007)', () => {
    const codes = generateBackupCodes();
    expect(codes).toHaveLength(10);
    for (const c of codes) expect(c).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
  });
});
