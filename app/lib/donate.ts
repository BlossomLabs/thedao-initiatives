/** Donation math, ported from static/app.js:830-856. Amounts are entered in
 * USD for every token and converted with the server's rates. */

export function toBaseUnits(amountStr: string, decimals: number): bigint | null {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(String(amountStr).trim());
  if (!m) return null;
  const frac = m[2] ?? "";
  if (frac.length > decimals) return null;
  const whole = BigInt(m[1]);
  const fracPadded = BigInt((frac + "0".repeat(decimals)).slice(0, decimals) || "0");
  const v = whole * 10n ** BigInt(decimals) + fracPadded;
  return v > 0n ? v : null;
}

export const pad32 = (hex: string): string =>
  hex.replace(/^0x/, "").toLowerCase().padStart(64, "0");

/** Token quantity string for a USD amount at `rate` USD per token. */
export function tokenQty(usdAmount: number, rate: number, decimals: number): string {
  const prec = Math.min(decimals, 8);
  return (usdAmount / (rate || 1)).toFixed(prec).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
}

export function parseUsd(raw: string): number {
  return /^\d+(\.\d+)?$/.test(String(raw).trim()) ? parseFloat(raw) : NaN;
}

/** The donate forms' usual quick amounts, in whole dollars. */
export const CHIPS = ["50", "500", "5000", "50000"];

/** Fill any remaining slots without duplicating an amount or exceeding the ask.
 * Small asks need smaller round amounts once the usual chips no longer fit. */
function fourChips(list: string[], cap?: number): string[] {
  const amounts = new Set(list);
  const add = (n: number) => {
    if (amounts.size < 4 && n > 0 && (cap === undefined || n <= cap)) amounts.add(String(n));
  };
  for (const c of CHIPS) add(Number(c));
  if (cap !== undefined && cap > 0) {
    for (let divisor = 2; amounts.size < 4 && divisor <= 128; divisor *= 2) {
      const target = cap / divisor;
      const unit = 10 ** Math.floor(Math.log10(target));
      const digit = target / unit >= 5 ? 5 : target / unit >= 2 ? 2 : 1;
      add(Number((digit * unit).toPrecision(12)));
    }
  }
  return [...amounts].slice(0, 4).sort((a, b) => Number(a) - Number(b));
}

/** The quick amounts: the suggestions (four at most), then the usual amounts after the
 * smallest, four in all, smallest first. With `cap` (what the initiative still needs),
 * reserve the last button for that exact amount, with none above it. With `lockIn`,
 * keep it below the cap; four suggestions take priority over the cap chip. */
export function donateChips(suggested: string[], cap?: number, lockIn?: number): string[] {
  suggested = [...new Set(suggested)];
  if (lockIn !== undefined && lockIn > 0 && cap !== undefined && lockIn < cap) {
    const lock = String(lockIn);
    const before = [...new Set(suggested)].filter((c) => Number(c) > 0 && Number(c) < lockIn);
    // Three tier entry amounts plus lock-in use all four slots. The cap still
    // limits the form, but its chip gives way to the lock-in suggestion.
    if (before.length >= 3) {
      return [...before.slice(0, 3).sort((a, b) => Number(a) - Number(b)), lock];
    }
    const filler = CHIPS.slice(1).filter((c) =>
      Number(c) < cap && c !== lock && !before.includes(c)
    );
    return fourChips([
      ...[...before, ...filler].slice(0, 2),
      lock,
      String(cap),
    ], cap);
  }
  let list = suggested.length
    ? [...suggested, ...CHIPS.slice(1).filter((c) => !suggested.includes(c))]
    : [...CHIPS];
  if (cap !== undefined && cap > 0) {
    list = list.filter((c) => Number(c) < cap);
    list = [...list.slice(0, CHIPS.length - 1), String(cap)];
  }
  return fourChips(list.slice(0, CHIPS.length), cap);
}

/** ERC-20 transfer(address,uint256) calldata. Mirrors api/tests/chain.test.ts. */
export function transferCalldata(to: string, amount: bigint): `0x${string}` {
  return ("0xa9059cbb" + pad32(to) + pad32(amount.toString(16))) as `0x${string}`;
}

export function walletErrorMessage(e: unknown): string {
  const err = e as
    | { code?: number; message?: string; shortMessage?: string; reason?: string }
    | null;
  if (err?.code === 4001) return "you rejected the request in the wallet.";
  if (err?.code === -32002) {
    return "your wallet already has a request open. Open the wallet and finish or dismiss it, then try again.";
  }
  // EIP-1193 4901: the wallet is not on the chain the request needs (Ambire
  // answers personal_sign with it when the site's chain is not enabled there).
  if (err?.code === 4901) {
    return "the wallet is not on Ethereum. Switch it to Ethereum mainnet and try again.";
  }
  const raw = String(err?.shortMessage || err?.message || err?.reason || "");
  if (/not connected to the requested chain/i.test(raw)) {
    return "the wallet is not on Ethereum. Switch it to Ethereum mainnet and try again.";
  }
  if (/insufficient funds/i.test(raw)) {
    return "the wallet does not have enough ETH to pay the network fee.";
  }
  if (/user rejected|denied|rejected the request/i.test(raw)) {
    return "you rejected the request in the wallet.";
  }
  // wagmi's injected connector when the browser has no wallet extension.
  if (/provider not found|connector not found/i.test(raw)) {
    return "no wallet was found in this browser. Install one, or choose another way to connect.";
  }
  return raw ? raw.slice(0, 200) : "unknown error";
}
