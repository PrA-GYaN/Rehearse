export interface Line { price_cents: number; quantity: number }

export const DISCOUNTS: Record<string, number> = { SAVE10: 10, SAVE15: 15 }

/** Each item is discounted and rounded to a whole cent, then added up. */
export function total(lines: Line[], percentOff: number): number {
  return lines.reduce((sum, l) => sum + Math.round((l.price_cents * (100 - percentOff)) / 100) * l.quantity, 0)
}
