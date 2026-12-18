/** Money helpers. Shop and the policy engine both use integer minor units (cents); the LLM talks in major units. */

export interface Money {
  /** Integer minor units, e.g. 11900 = $119.00. */
  minor: number;
  currency: string;
}

/** Decimal places a currency uses (USD 2, JPY 0, …). */
export function fractionDigits(currency: string): number {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
}

export function toMinor(major: number, currency: string): number {
  return Math.round(major * 10 ** fractionDigits(currency));
}

export function toMajor(minor: number, currency: string): number {
  return minor / 10 ** fractionDigits(currency);
}

export function formatMoney(m: Money): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: m.currency }).format(toMajor(m.minor, m.currency));
  } catch {
    return `${toMajor(m.minor, m.currency)} ${m.currency}`;
  }
}
