import { formatPrice } from '../src/format';

describe('formatPrice', () => {
  it('formats thousands and cents', () => {
    expect(formatPrice(1234.5)).toBe('$1,234.50');
  });

  it('formats zero', () => {
    expect(formatPrice(0)).toBe('$0.00');
  });
});
