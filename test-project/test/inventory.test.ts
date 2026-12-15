import { restock } from '../src/inventory';

describe('restock', () => {
  it('adds to an existing level', () => {
    expect(restock({ A: 2 }, 'A', 3)).toEqual({ A: 5 });
  });

  it('starts a missing sku at the restocked quantity', () => {
    expect(restock({}, 'B', 4)).toEqual({ B: 4 });
  });

  it('does not change the input map', () => {
    const levels = { A: 1 };
    restock(levels, 'A', 1);
    expect(levels).toEqual({ A: 1 });
  });

  it('rejects a negative quantity', () => {
    expect(() => restock({}, 'A', -1)).toThrow('negative');
  });
});
