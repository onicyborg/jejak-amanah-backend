import { formatCode, sequenceScope } from './code-sequence.service';

describe('kode urut (BR-29)', () => {
  it('perjalanan per hari WIB, 2 digit', () => {
    expect(formatCode('PJL', new Date('2026-12-22T03:00:00Z'), 1)).toBe('PJL-261222-01');
  });
  it('bulanan untuk STR/SRT/BNK, 4 digit', () => {
    expect(formatCode('STR', new Date('2026-12-22T03:00:00Z'), 12)).toBe('STR-2612-0012');
    expect(formatCode('BNK', new Date('2026-12-22T03:00:00Z'), 3)).toBe('BNK-2612-0003');
  });
  it('tanggal mengikuti WIB, bukan UTC (17:00 UTC = 00:00 WIB besoknya)', () => {
    expect(sequenceScope('PJL', new Date('2026-12-31T16:59:59Z'))).toBe('PJL-261231');
    expect(sequenceScope('PJL', new Date('2026-12-31T17:00:00Z'))).toBe('PJL-270101');
    expect(sequenceScope('SRT', new Date('2026-12-31T17:00:00Z'))).toBe('SRT-2701');
  });
});
