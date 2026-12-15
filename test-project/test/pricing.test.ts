import { lineTotal } from '../src/pricing';

describe('lineTotal', () => {
  it('multiplies price by quantity', () => {
    expect(lineTotal(2.5, 4)).toBe(10);
  });

  it('applies a discount rate', () => {
    expect(lineTotal(10, 3, 0.1)).toBe(27);
  });

  it('rounds to cents', () => {
    expect(lineTotal(0.333, 3)).toBe(1);
  });
});
