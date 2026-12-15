import { normalizeSku } from '../src/sku';

describe('normalizeSku', () => {
  it('upper-cases a sku', () => {
    expect(normalizeSku('ab-12')).toBe('AB-12');
  });

  it('leaves an upper-case sku alone', () => {
    expect(normalizeSku('AB-12')).toBe('AB-12');
  });
});
