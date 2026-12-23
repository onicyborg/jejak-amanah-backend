import { fromApiAmount, sumAmounts, toApiAmount } from './rupiah';

describe('rupiah (C-09, SRS §8.3)', () => {
  it('BigInt ↔ angka bulat JSON', () => {
    expect(toApiAmount(1_250_000n)).toBe(1_250_000);
    expect(fromApiAmount(75_000)).toBe(75_000n);
    expect(sumAmounts([1n, 2n, 3n])).toBe(6n);
  });
  it('menolak nominal tidak aman atau pecahan', () => {
    expect(() => toApiAmount(2n ** 60n)).toThrow();
    expect(() => fromApiAmount(1000.5)).toThrow();
  });
});
