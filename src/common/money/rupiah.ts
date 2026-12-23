import { registerDecorator, type ValidationOptions } from 'class-validator';

/**
 * Uang disimpan sebagai BIGINT rupiah di database (C-09) dan dikirim sebagai angka bulat
 * di JSON (SRS §8.3). Konversi hanya lewat helper ini.
 */
export function toApiAmount(value: bigint): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error(`Nominal di luar batas aman: ${value}`);
  return n;
}

export function fromApiAmount(value: number): bigint {
  if (!Number.isSafeInteger(value)) throw new Error(`Nominal bukan bilangan bulat: ${value}`);
  return BigInt(value);
}

export function sumAmounts(values: readonly bigint[]): bigint {
  return values.reduce((a, b) => a + b, 0n);
}

/** Validasi input nominal rupiah: bilangan bulat aman, > 0 (BR-10), tanpa desimal. */
export function IsRupiah(options?: ValidationOptions) {
  return (target: object, propertyName: string) =>
    registerDecorator({
      name: 'isRupiah',
      target: target.constructor,
      propertyName,
      options: { message: `${propertyName} harus nominal rupiah bulat lebih dari 0`, ...options },
      validator: { validate: (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 },
    });
}

/** Tampilan rupiah untuk teks (PDF, pesan): `Rp 4.250.000`, tanpa desimal. */
export const formatRupiah = (v: bigint) => `Rp ${v.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.')}`;
