export function lineTotal(unitPrice: number, quantity: number, discountRate = 0): number {
  const gross = unitPrice * quantity;
  return Math.round(gross * (1 - discountRate) * 100) / 100;
}
