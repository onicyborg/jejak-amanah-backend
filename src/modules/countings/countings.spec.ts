import { checkDenominations } from './countings.module';

describe('checkDenominations (FR-CNT-003)', () => {
  it('kosong → null', () => {
    expect(checkDenominations(null, 1000)).toBeNull();
    expect(checkDenominations({}, 1000)).toBeNull();
  });

  it('jumlah lembar × pecahan + uang logam harus sama dengan nominal', () => {
    expect(checkDenominations({ '100000': 30, '50000': 20, '1000': 0, coins: 12500 }, 4_012_500)).toEqual({
      '100000': 30,
      '50000': 20,
      coins: 12500,
    });
  });

  it('total berbeda → DENOMINATION_MISMATCH', () => {
    expect(() => checkDenominations({ '100000': 1 }, 90_000)).toThrow(
      expect.objectContaining({ code: 'DENOMINATION_MISMATCH' }),
    );
  });

  it('pecahan tidak dikenal atau jumlah negatif/desimal → VALIDATION_ERROR', () => {
    expect(() => checkDenominations({ '75000': 1 }, 75_000)).toThrow(
      expect.objectContaining({ code: 'VALIDATION_ERROR' }),
    );
    expect(() => checkDenominations({ '1000': -1 }, 0)).toThrow(
      expect.objectContaining({ code: 'VALIDATION_ERROR' }),
    );
    expect(() => checkDenominations({ '1000': 1.5 }, 1500)).toThrow(
      expect.objectContaining({ code: 'VALIDATION_ERROR' }),
    );
  });
});
