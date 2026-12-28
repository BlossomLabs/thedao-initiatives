vi.mock("~/context/session", () => ({
  useSession: () => ({
    session: {
      address: "0x1111111111111111111111111111111111111111",
      isAdmin: true,
      expiresAt: 9999999999,
    },
    signIn: vi.fn(),
  }),
  sessionKey: () => "admin",
}));
import { MemoryRouter, Route, Routes } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendTransaction, waitForTransactionReceipt } from "wagmi/actions";
import { structuredRow } from "../../test/fixtures";
import type { AdminInitiativePage } from "~/lib/api-types";
import { api, ApiError } from "~/lib/api";
import ManageInitiative from "./admin.initiative";
import { raisePage } from "~/components/admin/raise/fixtures";
import { primeRound } from "~/lib/vote-round";
import { NO_ROUND } from "../../shared/vote/manifest";

const wallet = vi.hoisted(() => ({ connected: true }));
const ADMIN = "0x1111111111111111111111111111111111111111";
const SAFE = "0x4534fA9FaEdE981FF7b9c9bFe112067ECA216609";
const FACTORY = "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67";
const SIGNERS = [1, 2, 3, 4, 5].map((n) => `0x${String(n).repeat(40)}`);

vi.mock("~/context/wallet", () => ({
  useWallet: () => ({
    address: wallet.connected ? ADMIN : undefined,
    isConnected: wallet.connected,
  }),
  useWalletStore: () => ({ load: () => Promise.resolve({ config: {} }) }),
}));
vi.mock("wagmi/actions", () => ({
  sendTransaction: vi.fn(),
  waitForTransactionReceipt: vi.fn(),
}));
vi.mock("~/lib/api", async (original) => ({
  ...await original<typeof import("~/lib/api")>(),
  api: vi.fn(),
}));
vi.mock("~/components/wallet/Identity", () => ({ default: () => null }));

const page = (over: Partial<AdminInitiativePage["initiative"]>): AdminInitiativePage => ({
  initiative: {
    ...structuredRow(),
    contact: "me@example.org",
    funders: "",
    pendingRevision: null,
    ...over,
  },
  revisions: [],
  summary: { pledged: 0, received: 0, donated: 0, total: 0, live: false, ledger: 0, paidOut: 0 },
  pledges: [],
  awaitingPledges: [],
  donations: [],
  safeSync: null,
  signers: { ok: true, detail: "ok", list: SIGNERS, threshold: 3 },
});

let current: AdminInitiativePage;
let onChain = false;
const calls = () => vi.mocked(api).mock.calls.map(([path]) => String(path));
const indexOf = (suffix: string) => calls().findIndex((c) => c.endsWith(suffix));

beforeEach(() => {
  wallet.connected = true;
  onChain = false;
  current = page({});
  vi.mocked(sendTransaction).mockReset().mockImplementation(() => {
    onChain = true; // mined as far as this test is concerned
    return Promise.resolve(("0x" + "ee".repeat(32)) as never);
  });
  vi.mocked(waitForTransactionReceipt).mockReset().mockResolvedValue(
    { status: "success" } as never,
  );
  vi.mocked(api).mockReset().mockImplementation((path) => {
    const p = String(path);
    if (p === "/api/admin/initiatives/1") return Promise.resolve(current);
    if (p.endsWith("/status")) {
      if (!current.initiative.safeAddress) {
        return Promise.reject(new Error("Deploy the Safe first"));
      }
      current = page({ ...current.initiative, status: "approved", approvedAt: 1 });
      return Promise.resolve({ initiative: current.initiative });
    }
    if (p.endsWith("/safe-deploy-params")) {
      return Promise.resolve({
        enabled: true,
        chainId: 1,
        factory: FACTORY,
        calldata: "0x1688f0b9",
        signers: SIGNERS,
        threshold: 3,
        address: SAFE,
        deployed: Boolean(current.initiative.safeAddress) || onChain,
      });
    }
    if (p.endsWith("/safe-confirm")) {
      if (!onChain) return Promise.resolve({ status: "pending", detail: "no Safe yet" });
      current = page({ ...current.initiative, safeAddress: SAFE });
      return Promise.resolve({ status: "ok", address: SAFE, detail: "verified: 3-of-5 Safe" });
    }
    return Promise.resolve({});
  });
});

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={["/admin/initiatives/1"]}>
        <Routes>
          <Route path="/admin/initiatives/:slug" element={<ManageInitiative />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

it("Approve deploys the Safe from the admin's wallet first, then approves", async () => {
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
  await waitFor(() =>
    expect(sendTransaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ to: FACTORY, data: "0x1688f0b9", chainId: 1 }),
    )
  );
  await waitFor(() => expect(indexOf("/status")).toBeGreaterThan(-1));
  expect(waitForTransactionReceipt).toHaveBeenCalled();
  expect(indexOf("/safe-confirm")).toBeGreaterThan(indexOf("/safe-deploy-params"));
  expect(indexOf("/status")).toBeGreaterThan(indexOf("/safe-confirm"));
  await screen.findByText("deployed and verified");
  await screen.findByRole("button", { name: "Archive" }); // approved now
});

it("Approve goes straight to the status change when the Safe is already there", async () => {
  current = page({ safeAddress: SAFE });
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
  await waitFor(() => expect(indexOf("/status")).toBeGreaterThan(-1));
  expect(sendTransaction).not.toHaveBeenCalled();
  expect(indexOf("/safe-deploy-params")).toBe(-1);
});

it("a Safe already on-chain but unbound: the card offers to link it, no wallet needed", async () => {
  onChain = true; // mined earlier under a hash the browser lost track of
  wallet.connected = false;
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "Link the Safe" }));
  await screen.findByText("deployed and verified");
  expect(sendTransaction).not.toHaveBeenCalled();
  expect(indexOf("/safe-confirm")).toBeGreaterThan(-1);
  expect(screen.queryByRole("button", { name: /Deploy Safe now/ })).toBeNull();
});

it("linking a Safe that does not match the spec is refused and reported", async () => {
  onChain = true;
  const base = vi.mocked(api).getMockImplementation()!;
  vi.mocked(api).mockImplementation((path, opts) =>
    String(path).endsWith("/safe-confirm")
      ? Promise.reject(new Error("Safe at 0x9239 REJECTED: threshold is 2, expected 3"))
      : base(path, opts)
  );
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "Link the Safe" }));
  await screen.findByText(/REJECTED: threshold is 2/);
  expect(screen.queryByText("deployed and verified")).toBeNull();
  await screen.findByRole("button", { name: "Link the Safe" }); // still unbound
});

it("a reverted deploy is reported and nothing is approved", async () => {
  vi.mocked(waitForTransactionReceipt).mockResolvedValue({ status: "reverted" } as never);
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
  await screen.findAllByText(/reverted/);
  expect(indexOf("/status")).toBe(-1);
  await screen.findByRole("button", { name: "Approve" }); // still pending
});

it("without a wallet, an initiative with no Safe cannot be approved from here", async () => {
  wallet.connected = false;
  renderPage();
  const approve = await screen.findByRole("button", { name: /Approve/ });
  expect(approve).toBeDisabled();
  expect(indexOf("/status")).toBe(-1);
});

it("a raise that names a Safe can't be approved until one is confirmed", async () => {
  current = { ...page({}), proposedSafe: SAFE };
  renderPage();
  expect(await screen.findByRole("button", { name: "Approve" })).toBeDisabled();
  expect(screen.getByText("Confirm its Safe to approve.")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Deploy/ })).toBeNull();
});

it("once its Safe is confirmed, the same raise can be approved", async () => {
  current = { ...page({ safeAddress: SAFE }), proposedSafe: SAFE };
  renderPage();
  expect(await screen.findByRole("button", { name: "Approve" })).toBeEnabled();
  expect(screen.queryByText("Confirm its Safe to approve.")).toBeNull();
});

it("has no editor: the text is edited on the edit page, while it is open for edits", async () => {
  renderPage();
  const edit = await screen.findByRole("link", { name: "Edit initiative" });
  expect(edit).toHaveAttribute("href", `/initiative/${current.initiative.slug}/edit`);
  expect(document.getElementById("f-title")).toBeNull();
});

it("shows the formatted text in a box: open for a pending review, folded after", async () => {
  renderPage();
  const toggle = await screen.findByRole("button", { name: "Initiative text" });
  const box = document.getElementById(toggle.getAttribute("aria-controls")!)!;
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  expect(within(box).getByText("why grant")).toBeVisible();
  expect(within(box).getByText("Only milestone")).toBeVisible();
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  // Folded, the start of the text still shows, out of reach of the keyboard.
  expect(within(box).getByText("why grant")).toBeInTheDocument();
  expect(box).toHaveAttribute("inert");
});

it("the text box starts folded once the initiative is approved", async () => {
  current = page({ status: "approved", safeAddress: SAFE });
  renderPage();
  const toggle = await screen.findByRole("button", { name: "Initiative text" });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(screen.getByRole("link", { name: "Edit initiative" })).toBeInTheDocument();
});

it("an archived initiative offers no edit link", async () => {
  current = page({ status: "archived", safeAddress: SAFE });
  renderPage();
  await screen.findByRole("button", { name: "Re-approve" });
  expect(screen.queryByRole("link", { name: "Edit initiative" })).toBeNull();
  expect(screen.getByText(/closed for edits while it is archived/)).toBeInTheDocument();
});

it("an archived initiative whose Safe changed its signers comes back once they are confirmed", async () => {
  current = page({ status: "archived", approvedAt: 1, safeAddress: SAFE });
  const now = (threshold: number) => ({ version: "1.5.0", threshold, owners: SIGNERS });
  const sent: unknown[] = [];
  let onChain = now(4);
  const answers = vi.mocked(api).getMockImplementation()!;
  vi.mocked(api).mockImplementation((path, opts) => {
    if (!String(path).endsWith("/status")) return answers(path, opts);
    const { signers } = opts!.json as { signers?: { threshold: number } };
    sent.push(opts!.json);
    return signers?.threshold === onChain.threshold
      ? answers(path, opts)
      : Promise.reject(new ApiError(409, "Other signers now.", { safe: onChain }));
  });
  renderPage();
  const confirm = "Confirm these signers and re-approve";
  const again = await screen.findByRole("button", { name: "Re-approve" });
  expect(screen.queryByRole("button", { name: confirm })).toBeNull();
  fireEvent.click(again);
  expect(await screen.findByText("Other signers now.")).toBeInTheDocument();
  expect(screen.getByText("4 of 5")).toBeInTheDocument();
  const list = screen.getByRole("list", { name: "Signers now" });
  for (const s of SIGNERS) expect(within(list).getByText(s)).toBeInTheDocument();

  // Changed again meanwhile: the new ones are shown, to be confirmed in turn.
  onChain = now(5);
  fireEvent.click(screen.getByRole("button", { name: confirm }));
  expect(await screen.findByText("5 of 5")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: confirm }));
  await screen.findByRole("button", { name: "Archive" });
  expect(screen.queryByRole("button", { name: confirm })).toBeNull();
  expect(sent).toEqual([
    { action: "unarchive", signers: undefined },
    { action: "unarchive", signers: { threshold: 4, owners: SIGNERS } },
    { action: "unarchive", signers: { threshold: 5, owners: SIGNERS } },
  ]);
});

it("the public page is a click away from Approve, at its own address", async () => {
  current = raisePage({}, { status: "pending", safeAddress: SAFE });
  renderPage();
  const approve = await screen.findByRole("button", { name: "Approve" });
  expect(within(approve.parentElement!).getByRole("link", { name: "Public page" }))
    .toHaveAttribute("href", "/example-raise");
});

it("settings: only the changed field is sent", async () => {
  current = page({ proposer: ADMIN, sortRank: 2, paidOutUsd: 0 });
  renderPage();
  const save = await screen.findByRole("button", { name: "Save settings" });
  expect(save).toBeDisabled();
  expect(screen.getByLabelText(/^Owner/)).toHaveValue(ADMIN);
  fireEvent.change(screen.getByLabelText(/^Pin to board position/), { target: { value: "5" } });
  fireEvent.click(save);
  await waitFor(() =>
    expect(api).toHaveBeenCalledWith("/api/admin/initiatives/1", {
      method: "PATCH",
      json: { sortRank: "5" },
    })
  );
  await screen.findByText("Settings saved.");
});

it("settings: a grant's affiliations save as one comma-separated field", async () => {
  current = page({ proposer: ADMIN, type: "grant", affiliations: ["Seal"] });
  renderPage();
  const field = await screen.findByLabelText(/^Affiliations/);
  expect(field).toHaveValue("Seal");
  fireEvent.change(field, { target: { value: "Seal, Wallets" } });
  fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
  await waitFor(() =>
    expect(api).toHaveBeenCalledWith("/api/admin/initiatives/1", {
      method: "PATCH",
      json: { affiliations: "Seal, Wallets" },
    })
  );
});

it("settings: an RFP has no affiliations field", async () => {
  current = page({ proposer: ADMIN, type: "rfp" });
  renderPage();
  await screen.findByRole("button", { name: "Save settings" });
  expect(screen.queryByLabelText(/^Affiliations/)).toBeNull();
});

it("open points: the edit page's checks, read next to Approve", async () => {
  renderPage();
  await screen.findByRole("button", { name: "Approve" });
  expect(screen.getByText(/passes every check of the edit page/)).toBeInTheDocument();
});

it("open points: a missing section is listed", async () => {
  current = page({ sections: { ...structuredRow().sections, why: "" } });
  renderPage();
  await screen.findByRole("button", { name: "Approve" });
  expect(screen.getByText(/Why this matters is required/)).toBeInTheDocument();
});
it("the header row shows the type and the categories as one tight group, not the status", async () => {
  current = page({ categories: ["opsec", "defi"] });
  renderPage();
  const h1 = await screen.findByRole("heading", { level: 1 });
  const row = h1.nextElementSibling as HTMLElement;
  expect(row.querySelector(".st-pending, [class*='st-']")).toBeNull();
  const group = row.querySelector("[data-categories]") as HTMLElement;
  expect(group).not.toBeNull();
  expect(group.children).toHaveLength(2);
  expect(group.className).toContain("gap-1.5");
});

it("saving the categories posts a revision with them alone, through the proposer's route", async () => {
  current = page({ categories: ["opsec", "defi"] });
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "Remove DeFi Safety" }));
  fireEvent.click(screen.getByRole("button", { name: "Save categories" }));
  await waitFor(() =>
    expect(api).toHaveBeenCalledWith("/api/initiatives/audit-tooling/revisions", {
      json: { categories: ["opsec"], initiativeId: "1" },
    })
  );
  expect(
    vi.mocked(api).mock.calls.some(([, o]) => (o as { method?: string })?.method === "PATCH"),
  ).toBe(false);
});

/** The page with a proposer's edit (revision 3) waiting: a new title and one category swapped. */
function withPendingEdit(edit: Record<string, unknown> = {}) {
  current = page({
    status: "approved",
    safeAddress: SAFE,
    revision: 2,
    pendingRevision: 3,
    categories: ["opsec", "defi"],
  });
  const revision = {
    ...structuredRow(),
    title: "Audit tooling for sharper rollups",
    categories: ["opsec", "wallets-signing"],
    structured: true,
    n: 3,
    author: "0x2222222222222222222222222222222222222222",
    source: "proposer",
    state: "pending",
    archived: false,
    createdAt: 1_760_000_000,
    goalUsd: null,
    ...edit,
  };
  const fallback = vi.mocked(api).getMockImplementation()!;
  vi.mocked(api).mockImplementation((path, options) =>
    String(path) === "/api/initiatives/audit-tooling/revisions/3"
      ? Promise.resolve({ revision })
      : fallback(path, options)
  );
}

it("an edit awaiting approval shows what it changes against the live text, and Accept publishes it", async () => {
  withPendingEdit();
  renderPage();
  const panel = (await screen.findByText("Edit awaiting approval")).closest(
    ".panel",
  ) as HTMLElement;
  await waitFor(() => expect(panel.querySelector("ins")).not.toBeNull());
  expect(within(panel).getByText("Title")).toBeInTheDocument();
  expect(panel.querySelector(".diff ins")).toHaveTextContent("sharper");
  const tags = panel.querySelector("[data-categories]") as HTMLElement;
  expect(tags.querySelector("ins")).toHaveTextContent("Wallets");
  expect(tags.querySelector("del")).toHaveTextContent("DeFi");
  // the sections nobody touched are not listed
  expect(within(panel).queryByText("Summary")).toBeNull();
  fireEvent.click(within(panel).getByRole("button", { name: "Accept edit" }));
  await waitFor(() =>
    expect(api).toHaveBeenCalledWith("/api/admin/initiatives/1/revisions/3/accept", { json: {} })
  );
});

it("an edit that changes the goal says so, old and new, before it is accepted (#71)", async () => {
  withPendingEdit({ goalUsd: 100_000 });
  renderPage();
  const panel = (await screen.findByText("Edit awaiting approval")).closest(
    ".panel",
  ) as HTMLElement;
  const goal = await waitFor(() => {
    const el = panel.querySelector("[data-goal-change]");
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  expect(goal.querySelector("del")).toHaveTextContent("$150,000");
  expect(goal.querySelector("ins")).toHaveTextContent("$100,000");
});

it("rejecting an edit sends the optional note for the proposer", async () => {
  withPendingEdit();
  renderPage();
  const panel = (await screen.findByText("Edit awaiting approval")).closest(
    ".panel",
  ) as HTMLElement;
  fireEvent.click(within(panel).getByRole("button", { name: "Reject…" }));
  fireEvent.change(within(panel).getByLabelText("Note for the proposer (optional)"), {
    target: { value: "Out of scope." },
  });
  fireEvent.click(within(panel).getByRole("button", { name: "Reject edit" }));
  await waitFor(() =>
    expect(api).toHaveBeenCalledWith("/api/admin/initiatives/1/revisions/3/reject", {
      json: { note: "Out of scope." },
    })
  );
});

it("no edit waiting: no approval panel", async () => {
  renderPage();
  await screen.findByRole("heading", { level: 1 });
  expect(screen.queryByText("Edit awaiting approval")).toBeNull();
});

const SELF = "0x1111111111111111111111111111111111111111";
const OWN_NOTE = "This is your own edit. Team policy is that another admin accepts it.";

/** Answer the admin list with these admins (or fail it), on top of the page's mock. */
function withAdmins(admins: string[] | Error) {
  const fallback = vi.mocked(api).getMockImplementation()!;
  vi.mocked(api).mockImplementation((path, options) =>
    String(path) === "/api/admin/admins"
      ? admins instanceof Error ? Promise.reject(admins) : Promise.resolve({
        admins: admins.map((address) => ({ address, fixed: false })),
        you: SELF,
      })
      : fallback(path, options)
  );
}

const pendingPanel = async () => {
  const panel = (await screen.findByText("Edit awaiting approval")).closest(
    ".panel",
  ) as HTMLElement;
  await waitFor(() => expect(panel.querySelector("ins")).not.toBeNull());
  return panel;
};

it("an admin's own edit says another admin should accept it, and Accept still works", async () => {
  withPendingEdit({ author: SELF });
  withAdmins([SELF]);
  renderPage();
  const panel = await pendingPanel();
  expect(within(panel).getByText(OWN_NOTE)).toBeInTheDocument();
  fireEvent.click(within(panel).getByRole("button", { name: "Accept edit" }));
  await waitFor(() =>
    expect(api).toHaveBeenCalledWith("/api/admin/initiatives/1/revisions/3/accept", { json: {} })
  );
});

it("someone else's edit has no own-edit note", async () => {
  withPendingEdit();
  withAdmins([SELF]);
  renderPage();
  const panel = await pendingPanel();
  expect(within(panel).queryByText(OWN_NOTE)).toBeNull();
  expect(within(panel).queryByText(/proposer is an admin/)).toBeNull();
});

it("an edit by an admin proposer is marked as such", async () => {
  withPendingEdit();
  withAdmins([SELF, "0x2222222222222222222222222222222222222222"]);
  renderPage();
  const panel = await pendingPanel();
  expect(await within(panel).findByText(/proposer is an admin/)).toBeInTheDocument();
});

it("the panel works without the admin list", async () => {
  withPendingEdit();
  withAdmins(new Error("down"));
  renderPage();
  const panel = await pendingPanel();
  expect(within(panel).getByRole("button", { name: "Accept edit" })).toBeInTheDocument();
  expect(within(panel).queryByText(/proposer is an admin/)).toBeNull();
});

it("categories that join the admin's own waiting edit say so, and the form goes back to the live tags", async () => {
  current = page({ categories: ["opsec", "defi"] });
  const fallback = vi.mocked(api).getMockImplementation()!;
  vi.mocked(api).mockImplementation((path, options) =>
    String(path) === "/api/initiatives/audit-tooling/revisions"
      ? Promise.resolve({ initiative: current.initiative, pending: true })
      : fallback(path, options)
  );
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "Remove DeFi Safety" }));
  fireEvent.click(screen.getByRole("button", { name: "Save categories" }));
  expect(
    await screen.findByText("Categories added to your edit waiting for review."),
  ).toBeInTheDocument();
  expect(screen.queryByText("Categories saved.")).toBeNull();
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Save categories" })).toBeDisabled()
  );
});

it("an admin's own edit is introduced as theirs, not as one for them to accept", async () => {
  withPendingEdit({ author: SELF });
  withAdmins([SELF]);
  renderPage();
  const panel = await pendingPanel();
  expect(within(panel).queryByText(/until you accept the edit/)).toBeNull();
  expect(within(panel).getByText(/You proposed this initiative/)).toBeInTheDocument();
});

it("the admin list is not fetched when no edit is waiting", async () => {
  current = page({ status: "approved", safeAddress: SAFE });
  renderPage();
  await screen.findByRole("heading", { level: 1 });
  expect(calls()).not.toContain("/api/admin/admins");
});

describe("past the deadline to qualify for the ballot", () => {
  const now = Math.floor(Date.now() / 1000);
  // The production round can't be unset (NO_ROUND is a test round): "no open real round" is
  // one that has closed.
  const realRound = (closesAt = now + 86_400) =>
    primeRound({
      ...NO_ROUND,
      kind: "real",
      chainId: 1,
      contract: "0x1000000000000000000000000000000000000001",
      badge: "0x2000000000000000000000000000000000000002",
      opensAt: now - 7200,
      closesAt,
      slugs: ["acme"],
      projects: [{ goalUsd: "1000000000", rfp: false, groups: [] }],
      accounts: ["0x3000000000000000000000000000000000000003"],
      currencies: [
        {
          symbol: "USD",
          asset: "0x0000000000000000000000000000000000000000",
          usdFeed: "0x0000000000000000000000000000000000000000",
        },
        {
          symbol: "ETH",
          asset: "0x0000000000000000000000000000000000000000",
          usdFeed: "0x4000000000000000000000000000000000000004",
        },
      ],
    });
  const settings = (qualifyBy: number | null) => {
    const fallback = vi.mocked(api).getMockImplementation()!;
    vi.mocked(api).mockImplementation((path, options) => {
      const p = String(path);
      if (p === "/api/board/settings") {
        return Promise.resolve({
          uploads: false,
          support: false,
          vote: { show: true, floorPct: 25, capUsd: 200_000, qualifyBy },
        });
      }
      if (p.endsWith("/vote-round/queue")) {
        return Promise.resolve({ kind: "real", ready: [], toSign: [] });
      }
      return fallback(path, options);
    });
  };
  const qualified = () =>
    page({
      status: "approved",
      approvedAt: 1,
      safeAddress: SAFE,
      categories: ["opsec"],
    });
  afterEach(() => realRound(now - 3600));

  it("a qualified initiative not on the ballot says no more can be added", async () => {
    realRound();
    settings(now - 60);
    current = { ...qualified(), summary: { ...current.summary, total: 100_000 } };
    renderPage();
    expect(await screen.findByText("No more initiatives can be added to the ballot."))
      .toBeInTheDocument();
  });

  it("once the vote has closed, its award counts as funding and nothing is On the ballot", async () => {
    realRound(now - 3600);
    current = {
      ...page({
        status: "approved",
        approvedAt: 1,
        safeAddress: SAFE,
        slug: "acme",
        goalUsd: 60_000,
      }),
      summary: { ...current.summary, pledged: 30_000, donated: 5_000, total: 35_000 },
      voteClosed: true,
      voteAward: { tier: "A", micro: "25000000000" },
    };
    renderPage();
    expect(await screen.findByText("funded of $60,000")).toBeInTheDocument();
    expect(screen.getAllByText(/from TheDAO$/).length).toBeGreaterThan(0);
    expect(screen.getByText(/voted it into A-Tier/)).toBeInTheDocument();
    expect(screen.queryByText("On the ballot")).toBeNull();
  });

  it("before the deadline, under the floor, or once the round has closed: no such line", async () => {
    for (
      const [round, by, total] of [
        [true, now + 3600, 100_000],
        [true, now - 60, 1_000],
        [false, now - 60, 100_000],
      ] as const
    ) {
      realRound(round ? undefined : now - 3600);
      settings(by);
      current = { ...qualified(), summary: { ...current.summary, total } };
      const v = renderPage();
      await screen.findByText(current.initiative.title, { selector: "h1" });
      await waitFor(() => expect(calls()).toContain("/api/board/settings"));
      expect(screen.queryByText("No more initiatives can be added to the ballot.")).toBeNull();
      v.unmount();
    }
  });
});

it("a goal awaiting signature shows by the funding, and any admin can discard it (#149)", async () => {
  current = {
    ...page({ status: "approved" }),
    onBallot: true,
    goalRequest: { goalUsd: 78_000, by: ADMIN, at: 1_795_521_533 },
  };
  renderPage();
  const card = await screen.findByRole("group", { name: "New goal awaiting signature" });
  expect(card).toHaveTextContent("$78,000");
  expect(card).toHaveTextContent(/Asked by/);
  fireEvent.click(screen.getByRole("button", { name: "Discard the goal change" }));
  await waitFor(() =>
    expect(api).toHaveBeenCalledWith("/api/admin/initiatives/1/goal-request", {
      method: "DELETE",
    })
  );
});

it("a failed goal-change Discard says why (#149)", async () => {
  current = {
    ...page({ status: "approved" }),
    onBallot: true,
    goalRequest: { goalUsd: 78_000, by: ADMIN, at: 1_795_521_533 },
  };
  const base = vi.mocked(api).getMockImplementation()!;
  vi.mocked(api).mockImplementation((path, init) =>
    String(path).endsWith("/goal-request")
      ? Promise.reject(new Error("Couldn't reach the server."))
      : base(path, init)
  );
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "Discard the goal change" }));
  expect(await screen.findByText(/Couldn't reach the server\./)).toBeInTheDocument();
});

describe("a raise", () => {
  it("has no vote card summary, and no word on the ballot", async () => {
    current = raisePage({}, { safeAddress: SAFE });
    renderPage();
    expect(await screen.findByPlaceholderText("Company *")).toBeInTheDocument();
    expect(screen.queryByText("Vote card summary")).not.toBeInTheDocument();
  });

  it("can't be approved with a past closing time, and says so; its cards are there", async () => {
    current = raisePage({ closesAt: 5 }, { status: "pending", safeAddress: SAFE }, {
      previewPassword: { set: false, setAt: null },
    });
    renderPage();
    const approve = await screen.findByRole("button", { name: "Approve" });
    expect(approve).toBeDisabled();
    expect(screen.getByText("Its closing time has passed. Set a later one first."))
      .toBeInTheDocument();
    for (const name of ["Raise", "Preview password", "Address"]) {
      expect(screen.getByText(name, { selector: ".k" })).toBeInTheDocument();
    }
  });

  it("approved: no preview password, and never called funded", async () => {
    current = raisePage({ minimumReachedAt: 5, topMark: 2, state: "full" });
    current.summary.total = 9_000_000;
    renderPage();
    await screen.findByText("Raise", { selector: ".k" });
    expect(screen.queryByText("Preview password")).toBeNull();
    expect(document.body.textContent).not.toMatch(/funded/i);
  });

  it("other types get the address card only", async () => {
    renderPage();
    await screen.findByText("Address", { selector: ".k" });
    expect(screen.queryByText("Raise", { selector: ".k" })).toBeNull();
  });
});
