import { compareVersions } from './version.guard';

describe('compareVersions (D6)', () => {
  it.each([
    ['1.0.0', '1.0.0', 0],
    ['1.2.10', '1.2.9', 1],
    ['1.0', '1.0.1', -1],
    ['2.0.0', '1.9.9', 1],
  ])('%s vs %s → %i', (a, b, out) => expect(compareVersions(a, b)).toBe(out));
});
