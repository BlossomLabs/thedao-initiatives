import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, ApiError } from "~/lib/api";
import { getBalance, readContract, sendTransaction, signMessage, switchChain } from "wagmi/actions";
import { TERMS } from "~/data/terms";
import { useDonation } from "./useDonation";
import { SupportPanel } from "~/components/layout/SupportWidget";

const walletState = vi.hoisted(() => ({
  address: undefined as `0x${string}` | undefined,
  isConnected: false,
}));
vi.mock("wagmi/actions", () => ({
  signMessage: vi.fn(),
  sendTransaction: vi.fn(),
  switchChain: vi.fn(),
  getBalance: vi.fn(),
  readContract: vi.fn(),
}));
const island = vi.hoisted(() => ({ connectors: [] as unknown[], connect: vi.fn() }));
const settings = vi.hoisted(() => ({ support: true }));
vi.mock("~/hooks/use-site-settings", () => ({ useSiteSettings: () => ({ data: settings }) }));
vi.mock("~/context/wallet", () => ({
  // The page's snapshot lists no connectors until the island is attached.
  useWallet: () => ({ ...walletState, connectors: [], connect: island.connect }),
  useWalletStore: () => ({
    load: () =>
      Promise.resolve({
        config: { connectors: island.connectors },
        getConnection: () => ({
          address: walletState.address,
          status: walletState.isConnected ? "connected" : "disconnected",
        }),
      }),
  }),
}));
vi.mock("./Celebration", () => ({ confettiBurst: vi.fn() }));
vi.mock("~/lib/api", async (original) => ({
  ...await original<typeof import("~/lib/api")>(),
  api: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(api).mockReset();
  vi.mocked(signMessage).mockReset();
  vi.mocked(sendTransaction).mockReset();
  vi.mocked(switchChain).mockReset().mockResolvedValue({ id: 1 } as never);
  vi.mocked(readContract).mockReset().mockResolvedValue(1_000_000_000n);
  vi.mocked(getBalance).mockReset().mockResolvedValue({ value: 10n ** 18n } as never);
  sessionStorage.clear();
  walletState.address = undefined;
  walletState.isConnected = false;
  island.connectors = [];
  island.connect.mockReset();
  settings.support = true;
});

afterEach(() => vi.useRealTimers());

it("binds confirmations to the displayed ID even when two proposals share a slug", async () => {
  vi.mocked(api).mockResolvedValue({ status: "failed", detail: "Test transaction", amount: 0 });
  const { result, rerender } = renderHook(({ initiativeId }) =>
    useDonation({
      initiativeId,
      slug: "reused-slug",
      safeAddress: "",
      params: undefined,
    }), { initialProps: { initiativeId: "original-id" } });
  await act(() => result.current.confirmTx("original-tx"));
  expect(api).toHaveBeenLastCalledWith("/api/donate/confirm", {
    json: { initiativeId: "original-id", slug: "reused-slug", txHash: "original-tx" },
  });
  rerender({ initiativeId: "replacement-id" });
  await act(() => result.current.confirmTx("replacement-tx"));
  expect(api).toHaveBeenLastCalledWith("/api/donate/confirm", {
    json: { initiativeId: "replacement-id", slug: "reused-slug", txHash: "replacement-tx" },
  });
});

it("shows a stale-URL conflict without retrying or polling the replacement", async () => {
  vi.mocked(api).mockRejectedValue(new ApiError(409, "Refresh the page before continuing."));
  const { result } = renderHook(() =>
    useDonation({
      initiativeId: "original-id",
      slug: "reused-slug",
      safeAddress: "",
      params: undefined,
    })
  );
  await act(() => result.current.confirmTx("tx"));
  expect(api).toHaveBeenCalledTimes(1);
  expect(result.current.status).toEqual({
    kind: "err",
    text: "Refresh the page before continuing.",
  });
  expect(result.current.busy).toBeNull();
});

const TX = "0x" + "ab".repeat(32);
const ADDRESS = "0x1563915e194D8CfBA1943570603F7606A3115508";
const SAFE = "0x3333333333333333333333333333333333333333";
const TOKEN = "0x4444444444444444444444444444444444444444";
const ID = "a".repeat(43);
const params = {
  enabled: true as const,
  chainId: 1,
  tokens: { USDC: { address: TOKEN, decimals: 6 } },
  rates: { USDC: 1 },
  minTokenUnits: 1,
  minEth: 0.001,
};
const args = {
  initiativeId: "initiative-id",
  slug: "proposal",
  safeAddress: SAFE,
  params,
  accepted: true,
};
const confirmed = { status: "confirmed", detail: "", amount: 5, token: "USDC", amountUsd: 5 };

it("records agreement before sending and never asks for a terms signature", async () => {
  walletState.address = ADDRESS;
  walletState.isConnected = true;
  vi.mocked(api).mockResolvedValueOnce({ attemptId: ID, recordedAt: 1 }).mockResolvedValueOnce(
    confirmed,
  );
  vi.mocked(sendTransaction).mockResolvedValue(TX as `0x${string}`);
  const { result } = renderHook(() => useDonation(args));
  await act(() => result.current.donate("USDC", "5"));
  expect(api).toHaveBeenNthCalledWith(1, "/api/donate/accept", {
    json: {
      initiativeId: args.initiativeId,
      slug: args.slug,
      recipient: SAFE,
      chainId: 1,
      version: TERMS.id,
      agreed: true,
      method: "wallet",
      wallet: { address: ADDRESS, token: TOKEN, amountRaw: "5000000" },
    },
  });
  expect(vi.mocked(api).mock.invocationCallOrder[0]).toBeLessThan(
    vi.mocked(sendTransaction).mock.invocationCallOrder[0],
  );
  expect(signMessage).not.toHaveBeenCalled();
  expect(sendTransaction).toHaveBeenCalledTimes(1);
  expect(api).toHaveBeenLastCalledWith("/api/donate/confirm", {
    json: { initiativeId: args.initiativeId, slug: args.slug, txHash: TX, attemptId: ID },
  });
  expect(sessionStorage.getItem("thedao:donation:" + args.initiativeId)).toBeNull();
});

it("does not send if acceptance cannot be recorded or the checkbox is unchecked", async () => {
  walletState.address = ADDRESS;
  walletState.isConnected = true;
  vi.mocked(api).mockRejectedValue(new ApiError(503, "Unavailable"));
  const { result, rerender } = renderHook(({ accepted }) => useDonation({ ...args, accepted }), {
    initialProps: { accepted: false },
  });
  await act(() => result.current.donate("USDC", "5"));
  expect(api).not.toHaveBeenCalled();
  rerender({ accepted: true });
  await act(() => result.current.donate("USDC", "5"));
  expect(sendTransaction).not.toHaveBeenCalled();
  expect(signMessage).not.toHaveBeenCalled();
  expect(result.current.status?.kind).toBe("err");
});

it("retains the attempt during pending confirmation and network retries", async () => {
  vi.useFakeTimers();
  vi.mocked(api).mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(
    new Error("offline"),
  )
    .mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(confirmed);
  const { result } = renderHook(() => useDonation(args));
  await act(async () => {
    const confirmation = result.current.confirmTx(TX, ID);
    await vi.advanceTimersByTimeAsync(4500);
    await confirmation;
  });
  expect(api).toHaveBeenCalledTimes(3);
  expect(JSON.parse(sessionStorage.getItem("thedao:donation:" + args.initiativeId)!)).toMatchObject(
    { txHash: TX, attemptId: ID },
  );
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  expect(api).toHaveBeenCalledTimes(4);
  expect(
    vi.mocked(api).mock.calls.every(([path, opts]) =>
      path === "/api/donate/confirm" && (opts?.json as { attemptId: string }).attemptId === ID
    ),
  ).toBe(true);
  expect(signMessage).not.toHaveBeenCalled();
});

it("resubmits a saved hash after reload without inventing a new checkbox event", async () => {
  sessionStorage.setItem(
    "thedao:donation:" + args.initiativeId,
    JSON.stringify({ initiativeId: args.initiativeId, slug: args.slug, txHash: TX, attemptId: ID }),
  );
  vi.mocked(api).mockResolvedValue(confirmed);
  renderHook(() => useDonation({ ...args, accepted: false }));
  await act(() => Promise.resolve());
  expect(api).toHaveBeenCalledTimes(1);
  expect(api).toHaveBeenCalledWith("/api/donate/confirm", {
    json: { initiativeId: args.initiativeId, slug: args.slug, txHash: TX, attemptId: ID },
  });
  expect(signMessage).not.toHaveBeenCalled();
});

it("records an exchange acceptance with no optional fields and never uses the connected wallet", async () => {
  walletState.address = ADDRESS;
  walletState.isConnected = true;
  vi.mocked(api).mockResolvedValue({ attemptId: ID, recordedAt: 1 });
  const { result } = renderHook(() => useDonation(args));
  await act(() => result.current.recordAcceptance("exchange", {}));
  expect(api).toHaveBeenCalledWith("/api/donate/accept", {
    json: {
      initiativeId: args.initiativeId,
      slug: args.slug,
      recipient: SAFE,
      chainId: 1,
      version: TERMS.id,
      agreed: true,
      method: "exchange",
      details: {},
    },
  });
  expect(sendTransaction).not.toHaveBeenCalled();
  expect(signMessage).not.toHaveBeenCalled();
});

it("manually confirms a public hash without creating an acceptance", async () => {
  vi.mocked(api).mockResolvedValue(confirmed);
  const { result } = renderHook(() => useDonation(args));
  await act(() => result.current.confirmTx(TX));
  expect(signMessage).not.toHaveBeenCalled();
  expect(api).toHaveBeenCalledWith("/api/donate/confirm", {
    json: { initiativeId: args.initiativeId, slug: args.slug, txHash: TX },
  });
});

it("opens the receipt form from a confirmed donation with its transaction link filled in", async () => {
  vi.mocked(api).mockResolvedValue(confirmed);
  const { result } = renderHook(() => useDonation(args));
  await act(() => result.current.confirmTx(TX));
  render(
    <>
      {result.current.status?.text}
      <SupportPanel />
    </>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Need a receipt?" }));
  expect(screen.getByRole("dialog")).toHaveTextContent("Request a donation receipt");
  expect(screen.getByRole("textbox", { name: "Transaction link" })).toHaveValue(
    `https://eth.blockscout.com/tx/${TX}`,
  );
  expect(screen.getByRole("textbox", { name: "Email" })).toHaveFocus();
  expect(screen.getByRole("button", { name: "Send request" })).toBeDisabled();
  // Opening the form does not submit any support request.
  expect(api).toHaveBeenCalledTimes(1);
});

it("does not offer a receipt link when Support is not configured", async () => {
  settings.support = false;
  vi.mocked(api).mockResolvedValue(confirmed);
  const { result } = renderHook(() => useDonation(args));
  await act(() => result.current.confirmTx(TX));
  render(<>{result.current.status?.text}</>);
  expect(screen.queryByRole("button", { name: "Need a receipt?" })).not.toBeInTheDocument();
});

it("connects through the island's wallets when the wallet stack is still on its way", async () => {
  const connector = { id: "io.metamask", uid: "1" };
  island.connectors = [connector];
  island.connect.mockImplementation(() => {
    walletState.address = ADDRESS;
    walletState.isConnected = true;
    return Promise.resolve({ accounts: [ADDRESS], chainId: 1 });
  });
  vi.mocked(api).mockResolvedValueOnce({ attemptId: ID, recordedAt: 1 }).mockResolvedValueOnce(
    confirmed,
  );
  vi.mocked(sendTransaction).mockResolvedValue(TX as `0x${string}`);
  const { result } = renderHook(() => useDonation(args));
  await act(() => result.current.donate("USDC", "5"));
  expect(island.connect).toHaveBeenCalledWith({ connector, chainId: 1 });
  expect(readContract).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      address: TOKEN,
      args: [ADDRESS],
      chainId: 1,
    }),
  );
  expect(result.current.status?.kind).toBe("ok");
  expect(sendTransaction).toHaveBeenCalledTimes(1);
});

it("reads the funded mainnet balance again before donating when the displayed balance is old", async () => {
  walletState.address = ADDRESS;
  walletState.isConnected = true;
  vi.mocked(readContract).mockResolvedValueOnce(1n).mockResolvedValueOnce(253_181_000n);
  vi.mocked(api).mockResolvedValueOnce({ attemptId: ID, recordedAt: 1 }).mockResolvedValueOnce(
    confirmed,
  );
  vi.mocked(sendTransaction).mockResolvedValue(TX as `0x${string}`);
  const { result } = renderHook(() => useDonation(args));
  expect(await result.current.loadBalances()).toEqual({ USDC: 0.000001 });

  await act(() => result.current.donate("USDC", "250"));

  expect(readContract).toHaveBeenCalledTimes(2);
  expect(readContract).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({
      address: TOKEN,
      functionName: "balanceOf",
      args: [ADDRESS],
      chainId: 1,
      blockTag: "latest",
    }),
  );
  expect(sendTransaction).toHaveBeenCalledTimes(1);
  expect(result.current.status?.kind).toBe("ok");
});

it.each([
  [0n, "0"],
  [1n, "0.000001"],
  [249_999_999n, "249.999999"],
])(
  "rejects a fresh insufficient balance of %s base units and displays its exact quantity",
  async (raw, held) => {
    walletState.address = ADDRESS;
    walletState.isConnected = true;
    const { result } = renderHook(() => useDonation(args));
    expect(await result.current.loadBalances()).toEqual({ USDC: 1000 });
    vi.mocked(readContract).mockResolvedValueOnce(raw);

    let used: boolean | undefined;
    await act(async () => {
      used = await result.current.donate("USDC", "250");
    });

    expect(used).toBe(false);
    expect(result.current.status).toEqual({
      kind: "err",
      text: `Not enough USDC on Ethereum mainnet: you hold ${held}, this donation needs 250.`,
    });
    expect(result.current.busy).toBeNull();
    expect(api).not.toHaveBeenCalled();
    expect(switchChain).not.toHaveBeenCalled();
    expect(sendTransaction).not.toHaveBeenCalled();
  },
);

it("shows a retryable balance error without using an earlier balance or recording agreement", async () => {
  walletState.address = ADDRESS;
  walletState.isConnected = true;
  const { result } = renderHook(() => useDonation(args));
  expect(await result.current.loadBalances()).toEqual({ USDC: 1000 });
  vi.mocked(readContract).mockRejectedValueOnce(new Error("RPC unavailable"));

  await act(() => result.current.donate("USDC", "250"));

  expect(result.current.status).toEqual({
    kind: "err",
    text: "Couldn't check your USDC balance on Ethereum mainnet. Please try again.",
  });
  expect(result.current.busy).toBeNull();
  expect(api).not.toHaveBeenCalled();
  expect(sendTransaction).not.toHaveBeenCalled();

  vi.mocked(api).mockResolvedValueOnce({ attemptId: ID, recordedAt: 1 }).mockResolvedValueOnce(
    confirmed,
  );
  vi.mocked(sendTransaction).mockResolvedValue(TX as `0x${string}`);
  await act(() => result.current.donate("USDC", "250"));
  expect(result.current.status?.kind).toBe("ok");
  expect(sendTransaction).toHaveBeenCalledTimes(1);
});

it("uses the current connected account even before React has rendered the account change", async () => {
  walletState.address = ADDRESS;
  walletState.isConnected = true;
  const { result } = renderHook(() => useDonation(args));
  walletState.address = SAFE;
  vi.mocked(api).mockResolvedValueOnce({ attemptId: ID, recordedAt: 1 }).mockResolvedValueOnce(
    confirmed,
  );
  vi.mocked(sendTransaction).mockResolvedValue(TX as `0x${string}`);

  await act(() => result.current.donate("USDC", "250"));

  expect(readContract).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      args: [SAFE],
    }),
  );
  expect(sendTransaction).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      account: SAFE,
    }),
  );
});

it("stops if the connected account changes while its balance is being read", async () => {
  walletState.address = ADDRESS;
  walletState.isConnected = true;
  vi.mocked(readContract).mockImplementationOnce(() => {
    walletState.address = SAFE;
    return Promise.resolve(253_181_000n);
  });
  const { result } = renderHook(() => useDonation(args));

  await act(() => result.current.donate("USDC", "250"));

  expect(result.current.status).toEqual({
    kind: "err",
    text: "Your wallet account changed. Please try again.",
  });
  expect(result.current.busy).toBeNull();
  expect(api).not.toHaveBeenCalled();
  expect(sendTransaction).not.toHaveBeenCalled();
});

it.each([false, true])(
  "compares the ETH balance in wei at the exact donation boundary (enough: %s)",
  async (enough) => {
    walletState.address = ADDRESS;
    walletState.isConnected = true;
    const needed = 10n ** 17n;
    vi.mocked(getBalance).mockResolvedValue({ value: enough ? needed : needed - 1n } as never);
    vi.mocked(api).mockResolvedValueOnce({ attemptId: ID, recordedAt: 1 }).mockResolvedValueOnce(
      confirmed,
    );
    vi.mocked(sendTransaction).mockResolvedValue(TX as `0x${string}`);
    const { result } = renderHook(() =>
      useDonation({
        ...args,
        params: {
          ...params,
          tokens: { ETH: { address: "native", decimals: 18 } },
          rates: { ETH: 2500 },
        },
      })
    );

    await act(() => result.current.donate("ETH", "250"));

    expect(getBalance).toHaveBeenCalledWith(expect.anything(), {
      address: ADDRESS,
      chainId: 1,
      blockTag: "latest",
    });
    expect(readContract).not.toHaveBeenCalled();
    if (enough) {
      expect(sendTransaction).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          account: ADDRESS,
          value: needed,
          chainId: 1,
        }),
      );
    } else {
      expect(result.current.status).toEqual({
        kind: "err",
        text:
          "Not enough ETH on Ethereum mainnet: you hold 0.099999999999999999, this donation needs 0.1.",
      });
      expect(api).not.toHaveBeenCalled();
      expect(sendTransaction).not.toHaveBeenCalled();
    }
  },
);

it("keeps Donate busy and prevents duplicate sends while checking the balance", async () => {
  walletState.address = ADDRESS;
  walletState.isConnected = true;
  let resolveBalance!: (value: bigint) => void;
  vi.mocked(readContract).mockReturnValueOnce(
    new Promise((resolve) => {
      resolveBalance = resolve;
    }),
  );
  vi.mocked(api).mockResolvedValueOnce({ attemptId: ID, recordedAt: 1 }).mockResolvedValueOnce(
    confirmed,
  );
  vi.mocked(sendTransaction).mockResolvedValue(TX as `0x${string}`);
  const { result } = renderHook(() => useDonation(args));
  let donation!: Promise<boolean>;
  await act(async () => {
    donation = result.current.donate("USDC", "250");
    await Promise.resolve();
  });
  expect(result.current.busy).toBe("Checking balance…");
  await act(() => result.current.donate("USDC", "250"));
  expect(readContract).toHaveBeenCalledTimes(1);
  expect(api).not.toHaveBeenCalled();
  await act(async () => {
    resolveBalance(253_181_000n);
    await donation;
  });
  expect(sendTransaction).toHaveBeenCalledTimes(1);
});

it("a first answer that comes after the page is left starts no polling", async () => {
  vi.useFakeTimers();
  let answer!: (r: unknown) => void;
  vi.mocked(api).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  const { result, unmount } = renderHook(() => useDonation(args));
  act(() => void result.current.confirmTx(TX, ID));
  unmount();
  await act(async () => {
    answer({ status: "pending", detail: "", amount: 0, token: "", amountUsd: 0 });
    await vi.advanceTimersByTimeAsync(120_000);
  });
  expect(vi.getTimerCount()).toBe(0);
  expect(api).toHaveBeenCalledTimes(1);
});
