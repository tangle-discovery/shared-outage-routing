// Exact decimal arithmetic on {assetId, atoms, scale}. atoms is a decimal integer string.
// All conversion and fee math uses BigInt rationals; no float ever touches an amount.

export interface Amount {
  assetId: string;
  atoms: string; // decimal integer string, may be negative
  scale: number; // >= 0, digits after the decimal point
}

export type Rounding = "half-even" | "half-up" | "floor";

export function pow10(n: number): bigint {
  return 10n ** BigInt(n);
}

export function parseAmount(a: Amount): bigint {
  if (!/^-?\d+$/.test(a.atoms)) throw new Error(`atoms not an integer string: ${a.atoms}`);
  return BigInt(a.atoms);
}

export function amountEquals(a: Amount, b: Amount): boolean {
  return a.assetId === b.assetId && a.scale === b.scale && parseAmount(a) === parseAmount(b);
}

export function makeAmount(assetId: string, atoms: bigint | string, scale: number): Amount {
  return { assetId, atoms: atoms.toString(), scale };
}

export function formatAmount(a: Amount): string {
  const neg = a.atoms.startsWith("-");
  const digits = (neg ? a.atoms.slice(1) : a.atoms).padStart(a.scale + 1, "0");
  const whole = digits.slice(0, digits.length - a.scale) || "0";
  const frac = a.scale > 0 ? "." + digits.slice(digits.length - a.scale) : "";
  return `${neg ? "-" : ""}${whole}${frac} ${a.assetId}`;
}

export function toNumber(a: Amount): number {
  return Number(a.atoms) / 10 ** a.scale;
}

// A rational rate: quote units per 1 base unit = num/den.
export interface Rate {
  num: bigint;
  den: bigint;
}

export function rate(num: bigint | number, den: bigint | number = 1n): Rate {
  return { num: BigInt(num), den: BigInt(den) };
}

function roundDiv(n: bigint, d: bigint, mode: Rounding): bigint {
  if (d === 0n) throw new Error("division by zero");
  const neg = (n < 0n) !== (d < 0n);
  const an = n < 0n ? -n : n;
  const ad = d < 0n ? -d : d;
  let q = an / ad;
  const r = an % ad;
  if (r === 0n) return neg ? -q : q;
  const twice = 2n * r;
  if (mode === "floor") {
    // floor toward -infinity
    if (neg) q = q + 1n;
  } else if (twice > ad) {
    q = q + 1n;
  } else if (twice === ad) {
    if (mode === "half-up") q = q + 1n;
    else if (q % 2n === 1n) q = q + 1n; // half-even
  }
  return neg ? -q : q;
}

// Convert a base amount into a target asset using rate (quote per base), rounding to target scale.
export function convert(base: Amount, r: Rate, targetAssetId: string, targetScale: number, mode: Rounding = "half-even"): Amount {
  const baseAtoms = parseAmount(base);
  // base units = baseAtoms / 10^base.scale
  // quote units = baseUnits * num/den = baseAtoms*num / (10^base.scale * den)
  const num = baseAtoms * r.num;
  const den = pow10(base.scale) * r.den;
  // quote atoms = round(quoteUnits * 10^targetScale) = round(num * 10^targetScale / den)
  const scaledNum = num * pow10(targetScale);
  const atoms = roundDiv(scaledNum, den, mode);
  return makeAmount(targetAssetId, atoms, targetScale);
}

// Multiply amount by a scalar rate (e.g. fee bps), rounding to the same asset/scale.
export function scaleAmount(a: Amount, r: Rate, mode: Rounding = "half-even"): Amount {
  const n = parseAmount(a) * r.num;
  const d = r.den;
  return makeAmount(a.assetId, roundDiv(n, d, mode), a.scale);
}

export function addAmounts(a: Amount, b: Amount): Amount {
  if (a.assetId !== b.assetId) throw new Error(`asset mismatch ${a.assetId} vs ${b.assetId}`);
  const scale = Math.max(a.scale, b.scale);
  const av = parseAmount(a) * pow10(scale - a.scale);
  const bv = parseAmount(b) * pow10(scale - b.scale);
  return makeAmount(a.assetId, av + bv, scale);
}

export function subAmounts(a: Amount, b: Amount): Amount {
  if (a.assetId !== b.assetId) throw new Error(`asset mismatch ${a.assetId} vs ${b.assetId}`);
  const scale = Math.max(a.scale, b.scale);
  const av = parseAmount(a) * pow10(scale - a.scale);
  const bv = parseAmount(b) * pow10(scale - b.scale);
  return makeAmount(a.assetId, av - bv, scale);
}

export function negAmount(a: Amount): Amount {
  return makeAmount(a.assetId, -parseAmount(a), a.scale);
}

export function isPositive(a: Amount): boolean {
  return parseAmount(a) > 0n;
}

export function isZero(a: Amount): boolean {
  return parseAmount(a) === 0n;
}

export function cmpAmounts(a: Amount, b: Amount): number {
  if (a.assetId !== b.assetId) throw new Error("asset mismatch");
  const scale = Math.max(a.scale, b.scale);
  const av = parseAmount(a) * pow10(scale - a.scale);
  const bv = parseAmount(b) * pow10(scale - b.scale);
  return av < bv ? -1 : av > bv ? 1 : 0;
}

// value in a common numeraire (e.g. USD cents) given a conversion rate to that numeraire.
export function valueInNumeraire(a: Amount, r: Rate, numeraireScale = 2): bigint {
  const atoms = parseAmount(a) * r.num * pow10(numeraireScale);
  const den = pow10(a.scale) * r.den;
  return roundDiv(atoms, den, "half-even");
}
