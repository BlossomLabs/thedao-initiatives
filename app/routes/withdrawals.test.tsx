import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "~/lib/api";
import { sendWithdrawal } from "~/lib/withdraw-tx";
import {
  DONOR,
  item,
  NOW,
  PAID,
  token,
  weth,
  withdrawals,
} from "~/components/withdrawals/fixtures";
import type { Withdrawals as Data } from "@shared/withdrawals";
import Withdrawals from "./withdrawals";

const wallet = vi.hoisted(() => ({ address: undefined as string | undefined }));
vi.mock("~/context/session", () => ({ useSession: () => ({ session: null }) }));
vi.mock("~/context/wallet", () => ({
  useWallet: () => ({ address: wallet.address }),
  useWalletStore: () => ({}),
}));
vi.mock("~/context/wallet-picker", () => ({
  useWalletPicker: () => ({ openWalletPicker: vi.fn() }),
}));
vi.mock("~/lib/api", async (original) => ({
  ...await original<typeof import("~/lib/api")>(),
  api: vi.fn(),
}));
vi.mock("~/lib/withdraw-tx", () => ({
  sendWithdrawal: vi.fn(),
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

function show(data: Data) {
  vi.mocked(api).mockResolvedValue(data);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <Withdrawals />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}
const row = async (title: string) =>
  within((await screen.findByRole("link", { name: title })).closest("li")!);

const two = () => [
  item(),
  item({
    slug: "audits",
    title: "Audits",
    team: "",
    tokens: [token({ id: 4, amount: "1000000000", usd: 1000 })],
  }),
];

it("links each initiative at its own address", async () => {
  show(withdrawals({ items: [item({ slug: "lamps", title: "Lamps", rootPath: true }), item()] }));
  expect(await screen.findByRole("link", { name: "Lamps" })).toHaveAttribute("href", "/lamps");
  expect(screen.getByRole("link", { name: item().title }))
    .toHaveAttribute("href", `/initiative/${item().slug}`);
});

it("adds up what is left and withdraws all of it in one transaction", async () => {
  vi.mocked(sendWithdrawal).mockReturnValue(new Promise(() => {}));
  show(withdrawals({ items: two() }));
  expect(await screen.findByText("$1,318.50")).toHaveTextContent("from 2 initiatives");
  expect(screen.getByText("1,287 USDC, 0.01115747 WETH")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Withdraw everything" }));
  await waitFor(() => expect(sendWithdrawal).toHaveBeenCalled());
  expect(vi.mocked(sendWithdrawal).mock.calls[0][3].map((l) => l.id).sort()).toEqual([0, 1, 4]);
  expect(screen.getByRole("button", { name: "Waiting for your wallet…" })).toBeDisabled();
  expect(screen.getByText(/All 3 tokens come in this one transaction/)).toBeInTheDocument();
});

it("each initiative is withdrawn on its own, or given to its team, or to TheDAO without one", async () => {
  vi.mocked(sendWithdrawal).mockRejectedValue(new Error("Cancelled."));
  show(withdrawals({ items: two() }));
  const alerts = await row("Alerts for all");
  expect(alerts.getByText("Grant to Alerts core team. ETH comes back as WETH."))
    .toBeInTheDocument();
  const audits = await row("Audits");
  expect(audits.getByText("No team chosen yet")).toBeInTheDocument();
  expect(audits.getByRole("button", { name: "Give to TheDAO what you sent to Audits" }))
    .toBeEnabled();
  fireEvent.click(audits.getByRole("button", { name: "Withdraw from Audits" }));
  expect(await audits.findByText("Cancelled.")).toBeInTheDocument();
  expect(alerts.queryByText("Cancelled.")).toBeNull();
  fireEvent.click(alerts.getByRole("button", { name: "Give to the team of Alerts for all" }));
  expect(alerts.getByText("Give all of this to Alerts core team?")).toBeInTheDocument();
});

it("lists what was decided, and says when nothing is left", async () => {
  show(withdrawals({
    items: [
      item({ tokens: [token({ status: "withdrawn", paid: PAID })] }),
      item({
        slug: "audits",
        title: "Audits",
        tokens: [weth()],
        gift: { signedAt: NOW, team: "Alerts core team", leaves: [{ id: 1, index: 0 }] },
      }),
    ],
  }));
  expect(await screen.findByText("Nothing left to withdraw.")).toBeInTheDocument();
  expect((await row("Alerts for all")).getByText(/^Back in your wallet since Dec 12, /))
    .toBeInTheDocument();
  const audits = await row("Audits");
  expect(audits.getByText("Given")).toHaveClass("chip");
  expect(audits.getByRole("button", { name: "Withdraw from Audits instead" })).toBeEnabled();
});

it("a wallet with no donation here, and no wallet at all", async () => {
  show(withdrawals({ items: [] }));
  expect(await screen.findByText("Nothing to withdraw from this wallet.")).toBeInTheDocument();
});

it("asks for the wallet first", async () => {
  wallet.address = undefined;
  show(withdrawals({ items: [] }));
  expect(await screen.findByRole("button", { name: "Connect wallet" })).toBeInTheDocument();
});

it("says so while there is no contract", async () => {
  show(withdrawals({ contract: null, items: [] }));
  expect(await screen.findByText("Withdrawals are not open yet.")).toBeInTheDocument();
});

it("adds up only what one transaction takes, and says what is not ready", async () => {
  show(withdrawals({
    items: [
      item({ tokens: [token(), weth({ ready: false })] }),
      item({ slug: "b", title: "Other", tokens: [weth({ id: 2, ready: false })] }),
    ],
  }));
  const panel = within(await screen.findByRole("region", { name: "Ready to withdraw" }));
  panel.getByText("$287.00");
  panel.getByText("from 1 initiative");
  panel.getByText(/Not ready yet: 0.02231494 WETH/);
});

it("cancelling a gift leaves another withdrawal waiting", async () => {
  vi.mocked(sendWithdrawal).mockReturnValue(new Promise(() => {}));
  show(withdrawals({ items: two() }));
  const [a, b] = two();
  fireEvent.click(await screen.findByRole("button", { name: `Give to the team of ${a.title}` }));
  fireEvent.click(screen.getByRole("button", { name: `Withdraw from ${b.title}` }));
  await screen.findByText(/Confirm the transaction in your wallet/);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  screen.getByText(/Confirm the transaction in your wallet/);
  expect(screen.getByRole("button", { name: `Withdraw from ${b.title}` })).toBeDisabled();
});
