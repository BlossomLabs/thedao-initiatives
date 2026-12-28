import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, expect, it, vi } from "vitest";
import { structuredRow } from "../../../../test/fixtures";
import type { AdminInitiativePage, SafeCheck } from "~/lib/api-types";
import { api } from "~/lib/api";
import SafeCard from "./SafeCard";

vi.mock("~/context/session", () => ({
  useSession: () => ({ session: { address: "0x1", isAdmin: true }, signIn: vi.fn() }),
  sessionKey: () => "admin",
}));
vi.mock("~/context/wallet", () => ({
  useWallet: () => ({ isConnected: true }),
  useWalletStore: () => ({}),
}));
vi.mock("~/lib/api", async (original) => ({
  ...await original<typeof import("~/lib/api")>(),
  api: vi.fn(),
}));

const SAFE = "0x" + "5a".repeat(20);
const owners = (n: number) =>
  Array.from({ length: n }, (_, i) => "0x" + ("a" + (i + 1)).repeat(20));
const chosen = { version: "1.5.0", threshold: 4, owners: owners(7) };
const check = (over: Partial<SafeCheck["facts"]> = {}, problem: string | null = null) => ({
  facts: { address: SAFE, ...chosen, ...over },
  problem,
});

let facts: () => Promise<SafeCheck>;
let bind: () => Promise<unknown>;
const posted = () =>
  vi.mocked(api).mock.calls.filter(([p]) => String(p).endsWith("/safe")).map(([, o]) => o!.json);

beforeEach(() => {
  facts = () => Promise.resolve(check());
  bind = () => Promise.resolve({});
  vi.mocked(api).mockReset().mockImplementation((path) => {
    const p = String(path);
    if (p.includes("/safe-facts")) return facts() as never;
    if (p.endsWith("/safe")) return bind() as never;
    if (p.endsWith("/safe-deploy-params")) {
      return Promise.resolve({ enabled: true, address: "0x2", deployed: false }) as never;
    }
    if (p.startsWith("/api/ens-name/")) {
      const n = owners(7).indexOf(p.split("/").pop()!) + 1;
      return Promise.resolve({ name: n ? `signer${n}.eth` : "", avatar: "" }) as never;
    }
    return Promise.resolve({}) as never;
  });
});

const onChange = vi.fn();
function show(
  over: Partial<AdminInitiativePage> = {},
  row: Partial<AdminInitiativePage["initiative"]> = {},
) {
  onChange.mockReset();
  const page: AdminInitiativePage = {
    initiative: {
      ...structuredRow(),
      status: "pending",
      safeAddress: "",
      pendingRevision: null,
      ...row,
    },
    revisions: [],
    summary: { pledged: 0, received: 0, donated: 0, total: 0, live: false, ledger: 0, paidOut: 0 },
    pledges: [],
    awaitingPledges: [],
    donations: [],
    safeSync: null,
    signers: { ok: true, detail: "ok", list: owners(5), threshold: 3 },
    ...over,
  };
  const safe = { ensureDeployed: vi.fn(), status: null, busy: false };
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter>
        <SafeCard page={page} safe={safe} onChange={onChange} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const CHANGED = "The signers changed on-chain since this Safe was added.";

it("fills in the proposed Safe, shows what is on-chain, and binds it only on Confirm", async () => {
  show({ proposedSafe: SAFE });
  expect(screen.getByLabelText("Use an existing Safe")).toHaveValue(SAFE);
  expect(screen.getByText(/names a Safe of its own/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Deploy|Link/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Check the Safe" }));

  expect(await screen.findByText("4 of 7")).toBeInTheDocument();
  expect(screen.getByText("Safe v1.5.0")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: SAFE })).toHaveAttribute(
    "href",
    `https://etherscan.io/address/${SAFE}`,
  );
  const signers = within(screen.getByRole("list", { name: "Signers" })).getAllByRole("listitem");
  expect(signers).toHaveLength(7);
  for (const [i, li] of signers.entries()) {
    expect(await within(li).findByText(`signer${i + 1}.eth`)).toBeInTheDocument();
    expect(within(li).getByText(owners(7)[i])).toBeInTheDocument();
  }
  expect(posted()).toEqual([]);

  fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
  await waitFor(() => expect(onChange).toHaveBeenCalled());
  expect(posted()).toEqual([{ address: SAFE, threshold: 4, owners: owners(7) }]);
});

it("says when the Safe is not the one the raise names, before Confirm and once bound", async () => {
  const other = "0x" + "5b".repeat(20);
  const note = `The raise names another Safe: ${other}.`;
  show({ proposedSafe: other });
  fireEvent.change(screen.getByRole("textbox"), { target: { value: SAFE } });
  expect(screen.queryByText(note)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Check the Safe" }));
  expect(await screen.findByRole("button", { name: "Confirm" })).toBeInTheDocument();
  expect(screen.getByText(note)).toBeInTheDocument();
  cleanup();
  show({ proposedSafe: other, safe: chosen }, { safeAddress: SAFE });
  expect(screen.getByText(note)).toBeInTheDocument();
  // And for its replacement.
  fireEvent.click(screen.getByRole("button", { name: "Use another Safe" }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: SAFE } });
  fireEvent.click(screen.getByRole("button", { name: "Check the Safe" }));
  await screen.findByRole("button", { name: "Confirm" });
  expect(screen.getAllByText(note)).toHaveLength(2);
  cleanup();
  show({ proposedSafe: SAFE.toUpperCase().replace("0X", "0x"), safe: chosen }, {
    safeAddress: SAFE,
  });
  await screen.findByText("signer1.eth");
  expect(screen.queryByText(/names another Safe/)).toBeNull();
});

it("without a proposed Safe the form opens on request, for any initiative", () => {
  show();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.getByRole("button", { name: "Deploy Safe now" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Use an existing Safe" }));
  expect(screen.getByLabelText("Use an existing Safe")).toHaveValue("");
  expect(screen.getByRole("button", { name: "Check the Safe" })).toBeDisabled();
});

it("a refused Safe gives its reason and no Confirm; another address starts over", async () => {
  facts = () => Promise.resolve(check({}, "This Safe is refused because it has a module guard."));
  show({ proposedSafe: SAFE });
  fireEvent.click(screen.getByRole("button", { name: "Check the Safe" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("it has a module guard");
  expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "0x12" } });
  expect(screen.queryByRole("alert")).toBeNull();
});

it("a failed check says so and offers no Confirm", async () => {
  facts = () => Promise.reject(new Error("Couldn't check this Safe on-chain."));
  show({ proposedSafe: SAFE });
  fireEvent.click(screen.getByRole("button", { name: "Check the Safe" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't check");
  expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
});

it("a refused Confirm asks for a new check", async () => {
  bind = () => Promise.reject(new Error("The Safe's signers changed since you checked it."));
  show({ proposedSafe: SAFE });
  fireEvent.click(screen.getByRole("button", { name: "Check the Safe" }));
  fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("signers changed");
  expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
  expect(onChange).not.toHaveBeenCalled();
});

it("a bound Safe shows its own threshold and signers, and no Deploy", async () => {
  // The same signers in another order: nothing changed.
  facts = () => Promise.resolve(check({ owners: owners(7).reverse() }));
  show({ safe: chosen }, { safeAddress: SAFE, status: "approved" });
  expect(screen.getByText("4 of 7")).toBeInTheDocument();
  expect(screen.queryByText("3-of-5")).toBeNull();
  expect(within(screen.getByRole("list", { name: "Signers" })).getAllByRole("listitem"))
    .toHaveLength(7);
  // It asks about the Safe it has, not whether it could be chosen now.
  await waitFor(() =>
    expect(vi.mocked(api).mock.calls.some(([p]) => String(p).endsWith("/safe-facts"))).toBe(true)
  );
  await screen.findByText("signer1.eth");
  expect(screen.queryByText(CHANGED)).toBeNull();
  expect(screen.queryByRole("button", { name: /Deploy|existing Safe|another Safe/ })).toBeNull();
});

it.each([
  ["a signer", { owners: [...owners(6), "0x" + "77".repeat(20)] }],
  ["the threshold", { threshold: 5 }],
])("a bound Safe says when %s changed on-chain", async (_, over) => {
  facts = () => Promise.resolve(check(over));
  show({ safe: chosen }, { safeAddress: SAFE, status: "approved" });
  expect(await screen.findByText(CHANGED)).toBeInTheDocument();
});

it("a bound Safe that no longer passes says why; a pending one can be replaced", async () => {
  facts = () => Promise.resolve(check({}, "This Safe is refused because it has a module."));
  show({ safe: chosen }, { safeAddress: SAFE });
  expect(await screen.findByText(/it has a module/)).toBeInTheDocument();
  expect(screen.queryByText(CHANGED)).toBeNull();
  expect(screen.getByRole("button", { name: "Use another Safe" })).toBeInTheDocument();
});

it("a bound Safe that can't be read now says so, not that its signers changed", async () => {
  facts = () => Promise.reject(new Error("Couldn't check this Safe on-chain."));
  show({ safe: chosen }, { safeAddress: SAFE });
  expect(await screen.findByText(/Couldn't check/)).toBeInTheDocument();
  expect(screen.queryByText(CHANGED)).toBeNull();
});

it("a Safe the site deployed still reads as deployed, with nothing asked about it", () => {
  show({}, { safeAddress: SAFE, status: "approved" });
  expect(screen.getByText("3-of-5")).toBeInTheDocument();
  expect(screen.getByText("deployed and verified")).toBeInTheDocument();
  expect(vi.mocked(api)).not.toHaveBeenCalled();
});
