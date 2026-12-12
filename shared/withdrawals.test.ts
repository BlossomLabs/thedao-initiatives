import { expect, it } from "vitest";
import { giftMessage, standing, tokenAmount, type WithdrawalToken } from "./withdrawals";

const t = (id: number, status: WithdrawalToken["status"]): WithdrawalToken => ({
  id,
  index: 0,
  symbol: "USDC",
  decimals: 6,
  amount: "1000000",
  proof: [],
  usd: 1,
  status,
  ready: true,
  wrapped: "none",
  paid: null,
});
const of = (tokens: WithdrawalToken[], gifted: number[] = [], now = 1, team = "T") =>
  standing(
    {
      slug: "a",
      title: "A",
      team: "T",
      tokens,
      gift: gifted.length
        ? { signedAt: 0, team, leaves: gifted.map((id) => ({ id, index: 0 })) }
        : null,
    },
    10,
    now,
  );

it("writes a raw amount in full, and never rounds a small one to zero", () => {
  expect(tokenAmount("1000000000", 6)).toBe("1,000");
  expect(tokenAmount("1234567890000", 6)).toBe("1,234,567.89");
  expect(tokenAmount("11157470000000000", 18)).toBe("0.01115747");
  expect(tokenAmount("1234567891234567891", 18, 8)).toBe("1.23456789");
  expect(tokenAmount("1", 18, 8)).toBe("0.000000000000000001");
  expect(tokenAmount("0", 6)).toBe("0");
});

it("is open while one token waits for a decision, with only those tokens", () => {
  const s = of([t(0, "withdrawn"), t(1, "open"), t(2, "open")], [2]);
  expect([s.state, s.tokens.map((x) => x.id)]).toEqual(["open", [1]]);
});

it("is queued once everything unpaid is given, and closed from the deadline on", () => {
  expect(of([t(0, "open")], [0]).state).toBe("queued");
  expect(of([t(0, "open")], [0], 10).state).toBe("closed");
  expect(of([t(0, "open")], [], 10).state).toBe("closed");
  expect(of([t(0, "withdrawn")], [], 10).state).toBe("withdrawn");
  expect(of([t(0, "given")], [0]).state).toBe("given");
  expect(of([t(0, "moved")]).state).toBe("moved");
  expect(of([t(0, "swept")]).state).toBe("closed");
});

it("the message says the team, the amounts, the wallet and that it can be undone", () => {
  const message = giftMessage({
    title: "A title",
    team: "A team",
    account: "0xABC",
    contract: "0xDEF",
    signedAt: 1_797_080_700,
    tokens: [t(3, "open")],
  });
  expect(message).toContain("Give my donation to A team");
  expect(message).toContain("Amount: 1 USDC (donation 3-0)");
  expect(message).toContain("Wallet: 0xabc");
  expect(message).toContain("Contract: 0xdef on Ethereum");
  expect(message).toContain("I can still withdraw it until the team is paid.");
});

it("a donation given to TheDAO stays given once withdrawals close, with nobody to pay", () => {
  expect(of([t(0, "open")], [0], 1, "").state).toBe("queued");
  expect(of([t(0, "open")], [0], 10, "").state).toBe("given");
  expect(of([t(0, "swept")], [0], 10, "").state).toBe("given");
  const message = giftMessage({
    title: "An RFP",
    team: "",
    account: "0xABC",
    contract: "0xDEF",
    signedAt: 1_797_080_700,
    tokens: [t(3, "open")],
  });
  expect(message).toContain("Give my donation to TheDAO");
  expect(message).toContain("I can still withdraw it until withdrawals close.");
  expect(message).not.toContain("team");
});
