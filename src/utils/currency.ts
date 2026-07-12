const DECIMALS: Record<string, number> = {
  COP: 2,
  USD: 2,
  EUR: 2
}

export function toMinorUnits(amount: number, currency: string): number {
  const decimals = DECIMALS[currency] ?? 2;
  return Math.round(amount * 10 ** decimals)
}

export function fromMinorUnits(minor: number, currency: string): number {
  const decimals = DECIMALS[currency] ?? 2;
  return minor / 10 ** decimals
}
