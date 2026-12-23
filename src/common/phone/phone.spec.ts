import { normalizePhone } from './phone';

describe('normalizePhone (E.164, FR-USR-001)', () => {
  it.each([
    ['081200001234', '+6281200001234'],
    ['6281200001234', '+6281200001234'],
    ['+62 812-0000-1234', '+6281200001234'],
  ])('%s → %s', (input, out) => expect(normalizePhone(input)).toBe(out));

  it.each(['12345', 'admin', '0213456789', '+1555123456'])('menolak %s', (input) => {
    expect(normalizePhone(input)).toBeNull();
  });
});
