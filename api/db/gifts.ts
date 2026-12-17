import { collect, K } from "./keys.ts";
import type { Gift } from "../../shared/withdrawals.ts";

/** Donations their donors signed over to the team (services/withdrawals.ts): one per wallet
 * and initiative. A later signature replaces the one before it. */
export function giftsRepo(kv: Deno.Kv) {
  return {
    of: (account: string) => collect<Gift>(kv.list<Gift>({ prefix: [...K.donorGiftsOf(account)] })),
    all: () => collect<Gift>(kv.list<Gift>({ prefix: [...K.donorGifts] })),
    set: async (g: Gift): Promise<void> => {
      await kv.set(K.donorGift(g.account, g.slug), g);
    },
  };
}
