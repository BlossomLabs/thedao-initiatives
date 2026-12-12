import { Hono } from "hono";
import type { Hex } from "viem";
import type { Deps, Vars } from "../middleware/context.ts";
import { requireAdmin, requireRecentAuth } from "../middleware/auth.ts";
import { requireClientIp } from "../middleware/ip.ts";
import { jsonBody, s } from "../lib/body.ts";
import { HttpError } from "../lib/errors.ts";
import { addrEq, isAddress, toChecksum } from "../chain/address.ts";
import { isValidContractSignature, recoverPersonalSign } from "../chain/sign.ts";
import { withdrawalsOf, withdrawalsOverview } from "../services/withdrawals.ts";
import { type Gift, giftMessage, sameLeaf } from "../../shared/withdrawals.ts";

const SIGNATURE_RE = /^0x(?:[0-9a-fA-F]{2}){1,2048}$/;
/** A Safe's owners may take days to sign one message. */
const SIGNED_WITHIN_SECS = 7 * 86_400;
const CLOCK_SKEW_SECS = 300;

/** Donor withdrawals (#160). Public like the chain they are read from: a wallet's donations
 * are its own to see without signing in, and its withdrawals are its own transactions. */
export function withdrawalRoutes(deps: Deps) {
  const r = new Hono<Vars>();

  r.get("/", async (c) => c.json(await withdrawalsOf(deps, null)));

  r.get("/:address{0x[0-9a-fA-F]{40}}", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(await withdrawalsOf(deps, c.req.param("address")));
  });

  /** Give a donation to the team: the donor's signature over giftMessage. It moves no money:
   * the admin Safe pays the team later (`refunds-deploy --pay-gifts`), and until then the
   * donor can still withdraw. */
  r.post("/gifts", async (c) => {
    if (!(await deps.db.rateLimit("gift:" + requireClientIp(c), 20, 3600))) {
      throw new HttpError(429, "slow down");
    }
    const body = await jsonBody(c, ["slug", "address", "signedAt", "signature"]);
    const { address, signedAt, signature } = body;
    if (!isAddress(address)) throw new HttpError(400, "bad address");
    if (typeof signature !== "string" || !SIGNATURE_RE.test(signature)) {
      throw new HttpError(400, "bad signature");
    }
    const now = deps.now();
    if (
      typeof signedAt !== "number" || !Number.isSafeInteger(signedAt) ||
      signedAt > now + CLOCK_SKEW_SECS || signedAt < now - SIGNED_WITHIN_SECS
    ) throw new HttpError(400, "That message is too old. Sign it again.");
    const w = await withdrawalsOf(deps, address);
    const item = w.items.find((x) => x.slug === s(body.slug, 200));
    if (!w.contract || !item) throw new HttpError(404, "This wallet did not donate here.");
    if (now >= w.deadline) throw new HttpError(409, "Withdrawals are closed.");
    if (!item.team) throw new HttpError(409, "This initiative has no team to give it to.");
    const tokens = item.tokens.filter((t) => t.status === "open")
      .map(({ id, index, symbol, decimals, amount }) => ({ id, index, symbol, decimals, amount }));
    if (!tokens.length) throw new HttpError(409, "This donation was already paid.");
    const gift: Gift = {
      slug: item.slug,
      title: item.title,
      team: item.team,
      account: toChecksum(address),
      contract: w.contract,
      signedAt,
      tokens,
      signature: signature as Hex,
    };
    const message = giftMessage(gift);
    const signer = await recoverPersonalSign(message, signature);
    if (
      !(signer && addrEq(signer, address)) &&
      !(await isValidContractSignature(deps.chain.rpc, address, message, signature))
    ) {
      throw new HttpError(400, "The signature does not match. Reload the page and sign again.");
    }
    await deps.db.gifts.set(gift);
    return c.json({ signedAt });
  });

  return r;
}

/** Admin → Donor withdrawals: opening them per initiative, and what donors gave to teams. */
export function withdrawalAdminRoutes(deps: Deps) {
  const r = new Hono<Vars>();
  r.use("*", requireAdmin);

  r.get("/", async (c) => {
    // One signed for an earlier contract can't be paid by this one.
    const contract = deps.withdrawals?.contract;
    const gifts = (await deps.db.gifts.all())
      .filter((g) => contract && addrEq(g.contract, contract));
    const overview = await withdrawalsOverview(deps, gifts);
    const rows = await Promise.all(gifts.map(async (g) => {
      const leaves = (await withdrawalsOf(deps, g.account, true)).items.flatMap((x) => x.tokens);
      const statusOf = (t: Gift["tokens"][number]) =>
        leaves.find((x) => sameLeaf(x, t) && x.amount === t.amount)?.status ?? "gone";
      return { ...g, tokens: g.tokens.map((t) => ({ ...t, status: statusOf(t) })) };
    }));
    return c.json({ ...overview, gifts: rows });
  });

  /** Open or close one initiative's withdrawals: a flag on its row, which its card and the
   * shared board carry. Opening also ends its donations and pledges, so it waits for the
   * Safe to be able to pay everyone; closing only hides the box, and the contract still
   * pays whoever calls it. */
  r.post("/:id", requireRecentAuth(deps.now), async (c) => {
    const id = c.req.param("id");
    const { open } = await jsonBody(c, ["open"]);
    if (typeof open !== "boolean") throw new HttpError(400, "open must be true or false");
    if (open) {
      const o = await withdrawalsOverview(deps);
      const x = o.initiatives.find((i) => i.id === id);
      if (!x) throw new HttpError(409, "Its refund trees are not on-chain in this version.");
      if (deps.now() >= o.deadline) throw new HttpError(409, "The withdrawal deadline passed.");
      if (x.tokens.some((t) => t.swept)) {
        throw new HttpError(409, "What was left in its Safe already went to TheDAO.");
      }
      const short = x.tokens.filter((t) => !t.ready).map((t) => t.symbol);
      if (short.length) {
        throw new HttpError(
          409,
          `Its Safe can't pay everyone yet: it has to hold and approve the ${short.join(", ")}.`,
        );
      }
    } else if (!(await deps.db.initiatives.get(id))) throw new HttpError(404, "not found");
    const next = await deps.db.initiatives.update(id, { withdrawalsOpen: open });
    return c.json({ open: Boolean(next.withdrawalsOpen) });
  });
  return r;
}
