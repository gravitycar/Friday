export function restock(levels: Record<string, number>, sku: string, qty: number): Record<string, number> {
  if (qty < 0) {
    throw new Error(`Cannot restock a negative quantity: ${qty}`);
  }
  return { ...levels, [sku]: (levels[sku] ?? 0) + qty };
}
