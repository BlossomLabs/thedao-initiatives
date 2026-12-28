import { TOKENS } from "../config.ts";
import { toChecksum } from "./address.ts";
import { decodeHexInt, decodeString, SEL_DECIMALS, SEL_SYMBOL } from "./abi.ts";
import { ethCall, type Rpc, RpcError } from "./rpc.ts";

export interface TokenCheck {
  address: string;
  decimals: number;
  ok: boolean;
  detail: string;
  /** The last check got no answer from the RPC: the rest is from an earlier one, if any. */
  unread?: true;
  /** When the chain last answered (unix seconds); absent: never. */
  readAt?: number;
}

/** Verify every given token against the chain itself (decimals + symbol). */
export async function verifyTokens(
  rpc: Rpc,
  tokens: Record<string, [string, number]> = TOKENS,
): Promise<Record<string, TokenCheck>> {
  const out: Record<string, TokenCheck> = {};
  for (const [sym, [addr, decimals]] of Object.entries(tokens)) {
    const entry: TokenCheck = {
      address: toChecksum(addr),
      decimals,
      ok: false,
      detail: "",
    };
    try {
      const chainDec = Number(decodeHexInt(await read(rpc, addr, SEL_DECIMALS)));
      // Wrong already: its symbol, unread or not, can't make it right.
      if (chainDec !== decimals) {
        entry.detail = `decimals mismatch: config=${decimals} chain=${chainDec}`;
      } else {
        const chainSym = decodeString(await read(rpc, addr, SEL_SYMBOL));
        if (chainSym.toLowerCase() !== sym.toLowerCase()) {
          entry.detail = `symbol mismatch: config=${sym} chain=${chainSym}`;
        } else {
          entry.ok = true;
          entry.detail = "verified on-chain";
        }
      }
    } catch (e) {
      if (e instanceof Unread) entry.unread = true;
      entry.detail = `verification failed: ${String(e)}`;
    }
    out[sym] = entry;
  }
  return out;
}

/** The RPC gave no answer, unlike one that can't be a token's, or a revert. */
class Unread extends Error {}

async function read(rpc: Rpc, to: string, data: string): Promise<unknown> {
  const out = await ethCall(rpc, to, data).catch((e) => {
    throw e instanceof RpcError && e.reverted ? e : new Unread(String(e));
  });
  if (out === null || out === undefined) throw new Unread("no result");
  return out;
}

/** symbol -> [address, decimals] for tokens that passed verification. */
export function activeTokens(
  state: Record<string, TokenCheck>,
): Record<string, [string, number]> {
  const out: Record<string, [string, number]> = {};
  for (const [sym, t] of Object.entries(state)) {
    if (t.ok) out[sym] = [t.address, t.decimals];
  }
  return out;
}
