/**
 * Nomor HP Indonesia → E.164 (`+62…`), format penyimpanan di `users.phone` (SRS §7).
 * Menerima `0812…`, `62812…`, `+62 812-…`. Mengembalikan null bila bukan nomor HP yang masuk akal.
 */
export function normalizePhone(input: string): string | null {
  const digits = input.replace(/[\s\-().]/g, '');
  let local: string;
  if (/^\+62\d+$/.test(digits)) local = digits.slice(3);
  else if (/^62\d+$/.test(digits)) local = digits.slice(2);
  else if (/^0\d+$/.test(digits)) local = digits.slice(1);
  else return null;
  if (!/^8\d{7,11}$/.test(local)) return null;
  return `+62${local}`;
}
