import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { api } from "~/lib/api";
import AdminWithdrawals from "./admin.withdrawals";
import { CONTRACT, DEADLINE } from "~/components/withdrawals/fixtures";

const adminApi = vi.hoisted(() => vi.fn());
vi.mock("~/context/session", () => ({
  useSession: () => ({ session: { address: "0x1", isAdmin: true } }),
  sessionKey: () => "admin",
}));
vi.mock("~/hooks/use-admin-api", () => ({ useAdminApi: () => adminApi }));
vi.mock("~/lib/api", async (original) => ({
  ...await original<typeof import("~/lib/api")>(),
  api: vi.fn(),
}));

const usdc = {
  symbol: "USDC",
  decimals: 6,
  owed: "287000000",
  left: 1,
  donors: 2,
  given: { amount: "0", donors: 0 },
  kept: { amount: "0", donors: 0 },
  ready: true,
  swept: false,
};
const row = (id: string, over = {}) => ({
  id,
  slug: id,
  title: `Initiative ${id}`,
  open: false,
  tokens: [usdc],
  ...over,
});

it("opens an initiative whose Safe can pay, and holds one that can't yet", async () => {
  vi.mocked(api).mockResolvedValue({
    contract: CONTRACT,
    deadline: DEADLINE,
    paused: false,
    initiatives: [row("a"), row("b", { tokens: [{ ...usdc, ready: false }] })],
    gifts: [],
  });
  adminApi.mockRejectedValueOnce(new Error("Not now.")).mockResolvedValue({ open: true });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <AdminWithdrawals />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const a = await screen.findByRole("switch", { name: "Withdrawals from Initiative a" });
  expect(screen.getAllByText("287 USDC still owed: 287 USDC to 1 donor")).toHaveLength(2);
  const b = screen.getByRole("switch", { name: "Withdrawals from Initiative b" });
  expect(b).toHaveAttribute("aria-disabled", "true");
  expect(screen.getByText(/has to hold and approve the USDC/)).toBeInTheDocument();
  fireEvent.click(a);
  expect(await screen.findByText("Not now.")).toBeInTheDocument();
  fireEvent.click(a);
  await waitFor(() => expect(screen.queryByText("Not now.")).toBeNull());
  expect(adminApi).toHaveBeenLastCalledWith("/api/admin/withdrawals/a", { json: { open: true } });
});

it("splits what is owed between the donors and the team", async () => {
  const tokens = [
    { ...usdc, owed: "288000000", left: 3, donors: 4, given: { amount: "100000000", donors: 1 } },
    { ...usdc, symbol: "USDS", given: { amount: "287000000", donors: 1 } },
    { ...usdc, symbol: "WETH", owed: "0", left: 0 },
    { ...usdc, symbol: "USDT", left: 2, kept: { amount: "200000000", donors: 1 } },
    { ...usdc, symbol: "DAI", swept: true, ready: false },
  ];
  vi.mocked(api).mockResolvedValue({
    contract: CONTRACT,
    deadline: DEADLINE,
    paused: false,
    initiatives: [row("a", { tokens })],
    gifts: [],
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <AdminWithdrawals />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByText(
    "288 USDC still owed: 188 USDC to 2 donors, 100 USDC to the team from 1 donor",
  );
  screen.getByText("287 USDS still owed: 287 USDS to the team from 1 donor");
  screen.getByText("287 USDT still owed: 87 USDT to 1 donor, 200 USDT to TheDAO from 1 donor");
  screen.getByText("WETH: everyone is paid (2 donors)");
  screen.getByText("DAI: closed, what was left went to TheDAO");
});

it("has nothing to pay once the deadline passed", async () => {
  vi.mocked(api).mockResolvedValue({
    contract: CONTRACT,
    deadline: 1,
    paused: false,
    initiatives: [],
    gifts: [{
      slug: "a",
      title: "A",
      team: "Team A",
      account: CONTRACT,
      contract: CONTRACT,
      signedAt: 1,
      signature: "0x",
      tokens: [{ id: 0, index: 0, symbol: "USDC", decimals: 6, amount: "1000000", status: "open" }],
    }, {
      slug: "rfp",
      title: "An RFP",
      team: "",
      account: CONTRACT,
      contract: CONTRACT,
      signedAt: 1,
      signature: "0x",
      tokens: [{ id: 1, index: 0, symbol: "USDC", decimals: 6, amount: "1000000", status: "open" }],
    }],
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <AdminWithdrawals />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByText("Not paid in time");
  screen.getByText(/Nothing left to pay/);
  // Given to TheDAO: nobody to pay.
  expect(screen.queryByText("An RFP")).toBeNull();
});
