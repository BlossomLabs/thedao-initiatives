import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "~/lib/api";
import { readyWallet, sendWithdrawal, withdrawalResult } from "~/lib/withdraw-tx";
import type { Withdrawals } from "@shared/withdrawals";
import WithdrawalBox from "./WithdrawalBox";
import { CONTRACT, DEADLINE, DONOR, item, NOW, PAID, token, weth, withdrawals } from "./fixtures";

const wallet = vi.hoisted(() => ({
  address: undefined as string | undefined,
  open: vi.fn(),
  sign: vi.fn(),
}));
vi.mock("~/context/session", () => ({ useSession: () => ({ session: null }) }));
vi.mock("~/context/wallet", () => ({
  useWallet: () => ({ address: wallet.address }),
  useWalletStore: () => ({ signMessage: wallet.sign }),
}));
vi.mock("~/context/wallet-picker", () => ({
  useWalletPicker: () => ({ openWalletPicker: wallet.open }),
}));
vi.mock("~/lib/api", async (original) => ({
  ...await original<typeof import("~/lib/api")>(),
  api: vi.fn(),
}));
vi.mock("~/lib/withdraw-tx", () => ({
  readyWallet: vi.fn(),
  sendWithdrawal: vi.fn(),
  withdrawalResult: vi.fn(),
  withdrawalError: (e: Error) => e.message,
}));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW * 1000 });
  wallet.address = DONOR;
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

function show(data: Withdrawals) {
  vi.mocked(api).mockImplementation((path: string) =>
    Promise.resolve(path.endsWith("/gifts") ? { signedAt: NOW } : data) as never
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <WithdrawalBox slug="alerts" />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}
const button = (name: string) => screen.getByRole("button", { name });

it("offers what the wallet sent, with the deadline and why ETH comes as WETH", async () => {
  show(withdrawals());
  await screen.findByText(/TheDAO is returning what you sent/);
  expect(screen.getByText("$287.00")).toBeInTheDocument();
  expect(screen.getByText("You sent ETH. It comes back as WETH.")).toBeInTheDocument();
  expect(screen.getByText(/Withdraw by/)).toHaveTextContent(/Withdraw by (Aug 1|Jul 31), 2027, /);
  expect(button("Withdraw to my wallet")).toBeEnabled();
  expect(button("Give it to the team")).toBeEnabled();
});

it("withdraws every token in one transaction, then shows it is done", async () => {
  vi.mocked(sendWithdrawal).mockResolvedValue("0xhash");
  vi.mocked(withdrawalResult).mockResolvedValue({ kind: "done", tx: PAID.tx });
  show(withdrawals());
  fireEvent.click(await screen.findByRole("button", { name: "Withdraw to my wallet" }));
  expect(await screen.findByText("It is back in your wallet.")).toBeInTheDocument();
  expect(screen.getByText("Withdrawn")).toHaveClass("chip");
  expect(screen.getByRole("link", { name: "View transaction" }))
    .toHaveAttribute("href", expect.stringContaining(PAID.tx));
  const [, account, contract, leaves] = vi.mocked(sendWithdrawal).mock.calls[0];
  expect([account, contract, leaves.map((l) => l.id)]).toEqual([DONOR, CONTRACT, [0, 1]]);
});

it("says what went wrong and lets the donor try again", async () => {
  vi.mocked(sendWithdrawal).mockRejectedValue(new Error("Cancelled in the wallet."));
  show(withdrawals());
  fireEvent.click(await screen.findByRole("button", { name: "Withdraw to my wallet" }));
  expect(await screen.findByText("Cancelled in the wallet.")).toBeInTheDocument();
  expect(button("Withdraw to my wallet")).toBeEnabled();
});

it("gives to the team with a signature, after asking", async () => {
  vi.mocked(readyWallet).mockResolvedValue({ address: DONOR } as never);
  wallet.sign.mockResolvedValue("0xsigned");
  show(withdrawals());
  fireEvent.click(await screen.findByRole("button", { name: "Give it to the team" }));
  expect(screen.getByText("Give all of this to Alerts core team?")).toBeInTheDocument();
  fireEvent.click(button("Cancel"));
  expect(wallet.sign).not.toHaveBeenCalled();
  fireEvent.click(button("Give it to the team"));
  fireEvent.click(button("Sign and give"));
  expect(await screen.findByText("Thank you. It goes to Alerts core team.")).toBeInTheDocument();
  expect(screen.getByText("Given")).toHaveClass("chip");
  expect(button("Withdraw instead")).toBeEnabled();
  expect(wallet.sign.mock.calls[0][0].message).toContain("Amount: 287 USDC (donation 0-0)");
  expect(api).toHaveBeenCalledWith("/api/withdrawals/gifts", {
    json: { slug: "alerts", address: DONOR, signedAt: NOW, signature: "0xsigned" },
  });
  expect(sendWithdrawal).not.toHaveBeenCalled();
});

it("gives to TheDAO where there is no team", async () => {
  vi.mocked(readyWallet).mockResolvedValue({ address: DONOR } as never);
  wallet.sign.mockResolvedValue("0xsigned");
  show(withdrawals({ items: [item({ team: "" })] }));
  fireEvent.click(await screen.findByRole("button", { name: "Give it to TheDAO" }));
  expect(screen.queryByRole("button", { name: "Give it to the team" })).toBeNull();
  expect(screen.getByText("Give all of this to TheDAO?")).toBeInTheDocument();
  expect(screen.getByText(/change your mind until withdrawals close\./)).toBeInTheDocument();
  fireEvent.click(button("Sign and give"));
  expect(await screen.findByText("Thank you. It goes to TheDAO.")).toBeInTheDocument();
  expect(screen.getByText(/TheDAO receives it once withdrawals close on/)).toBeInTheDocument();
  expect(button("Withdraw instead")).toBeEnabled();
  expect(wallet.sign.mock.calls[0][0].message).toContain("Give my donation to TheDAO");
});

it.each([
  ["paused", withdrawals({ paused: true })],
  [
    "not approved by the Safe yet",
    withdrawals({ items: [item({ tokens: [token({ ready: false })] })] }),
  ],
])("is held while %s", async (_, data) => {
  show(data);
  await screen.findByText(/Withdrawals are paused for now. Your donation has not moved/);
  expect(button("Withdraw to my wallet")).toBeDisabled();
  expect(button("Give it to the team")).toBeDisabled();
});

it("withdraws the tokens that are ready and says which are not", async () => {
  vi.mocked(sendWithdrawal).mockReturnValue(new Promise(() => {}));
  show(withdrawals({ items: [item({ tokens: [token(), weth({ ready: false })] })] }));
  fireEvent.click(await screen.findByRole("button", { name: "Withdraw to my wallet" }));
  expect(screen.getByText("Not ready to withdraw yet. Check back soon.")).toBeInTheDocument();
  await waitFor(() =>
    expect(vi.mocked(sendWithdrawal).mock.calls[0][3].map((l) => l.id)).toEqual([0])
  );
  expect(button("Waiting for your wallet…")).toBeDisabled();
});

it("warns on the last day", async () => {
  show(withdrawals({ deadline: NOW + 3600 }));
  expect(await screen.findByText(/Last day: closes/)).toHaveTextContent(/today at|tomorrow at/);
});

it("closes at the deadline", async () => {
  show(withdrawals({ deadline: NOW }));
  expect(await screen.findByText("Closed")).toHaveClass("chip");
  expect(screen.getByText(/You did not withdraw this donation in time/)).toBeInTheDocument();
  expect(screen.queryByRole("button")).toBeNull();
});

it("says the team was paid, and when", async () => {
  show(withdrawals({
    items: [item({
      gift: { signedAt: NOW - 100, team: "Signed team", leaves: [{ id: 0, index: 0 }] },
      tokens: [token({ status: "given", paid: { ...PAID, to: CONTRACT } })],
    })],
  }));
  expect(await screen.findByText("The team has it. Thank you.")).toBeInTheDocument();
  expect(screen.getByText(/^Paid to Signed team on /)).toBeInTheDocument();
});

it("asks for a wallet, or for the other wallet", async () => {
  wallet.address = undefined;
  show(withdrawals({ items: [] }));
  fireEvent.click(await screen.findByRole("button", { name: "Connect wallet" }));
  expect(wallet.open).toHaveBeenCalledOnce();
  expect(api).toHaveBeenCalledWith("/api/withdrawals", expect.anything());
});

it("says when this wallet did not donate here", async () => {
  show(withdrawals({ items: [item({ slug: "other" })], deadline: DEADLINE }));
  expect(await screen.findByText("This wallet did not donate here.")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Switch wallet" })).not.toBeInTheDocument();
  expect(screen.getByRole("link", { name: "See all your withdrawals" }))
    .toHaveAttribute("href", "/withdrawals");
});

it("says the chain can't be read, with a way to try again", async () => {
  vi.mocked(api).mockRejectedValue(new Error("Try later."));
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter>
        <WithdrawalBox slug="alerts" />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("button", { name: "Try again" })).toBeEnabled();
});

it("keeps asking for the receipt, and says when the transaction failed after all", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW * 1000 });
  vi.mocked(sendWithdrawal).mockResolvedValue("0xabc");
  vi.mocked(withdrawalResult).mockResolvedValueOnce({ kind: "unknown" })
    .mockResolvedValue({ kind: "failed" });
  show(withdrawals());
  fireEvent.click(await screen.findByRole("button", { name: "Withdraw to my wallet" }));
  await screen.findByText(/Waiting for Ethereum to confirm it/);
  await vi.advanceTimersByTimeAsync(10_000);
  await screen.findByText(/The transaction failed on Ethereum/);
  expect(button("Withdraw to my wallet")).toBeEnabled();
});

it("does not say a payment is in the wallet when its log can't be read", async () => {
  show(withdrawals({ items: [item({ tokens: [token({ status: "moved", paid: null })] })] }));
  await screen.findByText("This donation was already paid.");
});
