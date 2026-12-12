import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "~/lib/api";
import ConnectButton from "./ConnectButton";
import { glowBadge } from "~/lib/badge-glow";
import { item, withdrawals } from "~/components/withdrawals/fixtures";

const ME = "0x1111111111111111111111111111111111111111";
const round = vi.hoisted(() => ({ contract: "0x1000000000000000000000000000000000000001" }));
vi.mock("~/lib/vote-round", async (original) => ({
  ...await original<typeof import("~/lib/vote-round")>(),
  useRoundLoaded: () => true,
}));
const navigate = vi.fn();
const me = vi.hoisted(() => ({ isBadgeHolder: false, hasWithdrawals: false }));

vi.mock("../../../shared/vote/manifest", async (original) => {
  const m = await original<typeof import("../../../shared/vote/manifest")>();
  return {
    ...m,
    roundDeployed: () => !/^0x0{40}$/i.test(round.contract),
  };
});
vi.mock("react-router", async (original) => ({
  ...await original<typeof import("react-router")>(),
  useNavigate: () => navigate,
}));
vi.mock("~/context/wallet", () => ({
  useWallet: () => ({ address: ME, isConnected: true }),
}));
vi.mock("~/context/session", () => ({
  useSession: () => ({
    session: { address: ME, isAdmin: false },
    me,
    connecting: false,
    signingIn: false,
    signOut: vi.fn(),
  }),
  sessionKey: (s: { address: string } | null) => s?.address ?? null,
}));
vi.mock("~/context/profile-dialog", () => ({
  useProfileDialog: () => ({ profileOpen: false, openProfile: vi.fn() }),
}));
vi.mock("~/context/wallet-picker", () => ({
  useWalletPicker: () => ({ openWalletPicker: vi.fn(), walletPickerOpen: false }),
}));
const who = vi.hoisted(() => ({ avatarFromBadge: false }));
vi.mock("~/hooks/use-identity", () => ({
  useIdentity: () => ({ name: "me", avatar: null, hasName: false, ...who }),
}));
vi.mock("~/lib/api", async (original) => ({
  ...await original<typeof import("~/lib/api")>(),
  api: vi.fn(),
}));

function show() {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter>
        <ConnectButton />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: /me/ }));
}

beforeEach(() => {
  round.contract = "0x1000000000000000000000000000000000000001";
  vi.mocked(api).mockReset();
  navigate.mockReset();
  me.isBadgeHolder = false;
  me.hasWithdrawals = false;
  who.avatarFromBadge = false;
});
afterEach(cleanup);

it("a voter in the round gets Vote in the menu, which opens the ballot", async () => {
  vi.mocked(api).mockResolvedValue({ ids: [12] });
  show();
  fireEvent.click(await screen.findByText("Vote"));
  expect(navigate).toHaveBeenCalledWith("/vote/ballot");
});

it("an account without a badge in the round gets no Vote", async () => {
  vi.mocked(api).mockResolvedValue({ ids: [] });
  show();
  await waitFor(() => expect(vi.mocked(api)).toHaveBeenCalledWith("/api/vote/mine"));
  expect(await screen.findByText("My initiatives")).toBeInTheDocument();
  expect(screen.queryByText("Vote")).toBeNull();
});

it("a voter can't change their name or picture: no menu item for it (#140)", async () => {
  vi.mocked(api).mockResolvedValue({ ids: [] });
  show();
  expect(await screen.findByText("Set a display name")).toBeInTheDocument();
  cleanup();
  who.avatarFromBadge = true;
  show();
  expect(await screen.findByText("Manage sessions")).toBeInTheDocument();
  expect(screen.queryByText("Set a display name")).toBeNull();
});

it("with no round deployed: no Vote, and nobody asks", async () => {
  round.contract = `0x${"0".repeat(40)}`;
  show();
  expect(await screen.findByText("My initiatives")).toBeInTheDocument();
  expect(screen.queryByText("Vote")).toBeNull();
  expect(vi.mocked(api)).not.toHaveBeenCalledWith("/api/vote/mine");
});

it("a ballot of theirs counted: the badge holder mark glows again", async () => {
  me.isBadgeHolder = true;
  vi.mocked(api).mockResolvedValue({ ids: [] });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <ConnectButton />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const mark = () => document.querySelector(".motion-safe\\:animate-badge-glow");
  // The page-load glow; the event restarts it: off for a frame, then on again.
  expect(mark()).not.toBeNull();
  act(() => glowBadge());
  expect(mark()).toBeNull();
  await waitFor(() => expect(mark()).not.toBeNull());
});

it("links to the withdrawals only for an account that has some, and asks only for it", async () => {
  const asked = () =>
    vi.mocked(api).mock.calls.filter(([path]) => path.startsWith("/api/withdrawals")).length;
  vi.mocked(api).mockResolvedValue({ ids: [] });
  show();
  expect(await screen.findByText("My initiatives")).toBeInTheDocument();
  expect(screen.queryByText("Withdrawals")).toBeNull();
  expect(asked()).toBe(0);
  cleanup();
  me.hasWithdrawals = true;
  const gift = { signedAt: 1, team: "", leaves: [{ id: 0, index: 0 }, { id: 1, index: 0 }] };
  const menu = (items: ReturnType<typeof item>[]) => {
    const data = withdrawals({ deadline: Date.now() / 1000 + 1000, items });
    vi.mocked(api).mockImplementation((path) =>
      Promise.resolve(path.startsWith("/api/withdrawals") ? data : { ids: [] }) as never
    );
    show();
  };
  // The one given already is decided.
  menu([item(), item({ slug: "b" }), item({ slug: "c", gift })]);
  expect(await screen.findByRole("menuitem", { name: /^Withdrawals\s*2\s*to decide$/ }))
    .toBeInTheDocument();
  expect(asked()).toBe(1);
  cleanup();
  menu([item({ gift })]);
  await waitFor(() => expect(asked()).toBe(2));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Withdrawals" }));
  expect(navigate).toHaveBeenCalledWith("/withdrawals");
});
