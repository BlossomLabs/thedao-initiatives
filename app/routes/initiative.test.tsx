import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { structuredRow } from "../../test/fixtures";
import { ApiError } from "~/lib/api";
import type { InitiativePage } from "~/lib/api-types";
import { useInitiative } from "~/hooks/use-initiative";
import Initiative from "./initiative";

vi.mock("~/hooks/use-initiative", () => ({
  useInitiative: vi.fn(),
  initiativeKey: (slug: string) => ["initiative", slug],
}));
const revs = vi.hoisted(() => ({ byN: {} as Record<number, unknown> }));
vi.mock("~/hooks/use-revision", () => ({
  useRevision: (_slug: string, n: number | null) => ({
    data: n ? revs.byN[n] : undefined,
    error: null,
  }),
}));
const who = vi.hoisted(() => ({
  session: null as null | { address: string; isAdmin: boolean },
}));
vi.mock("~/context/session", () => ({
  useSession: () => ({ session: who.session }),
  sessionKey: () => "anon",
}));
vi.mock("~/components/wallet/Identity", () => ({ default: () => <span>identity</span> }));
vi.mock("~/components/comments/CommentsSection", () => ({ default: () => null }));

const page = (): InitiativePage => ({
  initiative: { ...structuredRow(), status: "approved", proposer: "0x1111" },
  revisions: [],
  pledges: [],
  donations: [],
  summary: {
    pledged: 0,
    received: 0,
    donated: 0,
    total: 0,
    live: false,
    ledger: 0,
    paidOut: 0,
    refreshDue: false,
  },
  pct: 0,
  funded: false,
  donationsEnabled: false,
  ledger: null,
});

function feed(isPlaceholderData: boolean) {
  vi.mocked(useInitiative).mockReturnValue({
    data: page(),
    isLoading: false,
    isPlaceholderData,
    error: null,
    isUpdatingLedger: false,
  } as unknown as ReturnType<typeof useInitiative>);
}

/** The address on screen. */
function Where() {
  const { pathname, search, hash } = useLocation();
  return <output data-testid="where">{pathname + search + hash}</output>;
}

function tree(qc: QueryClient, at = "/initiative/audit-tooling") {
  return (
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[at]}>
        <Routes>
          <Route path="/initiative/:slug" element={<Initiative />} />
          <Route path="/:slug" element={<Initiative />} />
        </Routes>
        <Where />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

it("a placeholder page shows the card's identity and skeletons in place of the body", () => {
  feed(true);
  const qc = new QueryClient();
  const { rerender } = render(tree(qc));
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Audit tooling for rollups");
  expect(screen.getByText(/A summary long enough/)).toBeInTheDocument();
  expect(screen.queryByText("Only milestone")).not.toBeInTheDocument();
  expect(screen.queryByText(/Proposed by/)).not.toBeInTheDocument();
  feed(false);
  rerender(tree(qc));
  expect(screen.getByText("Only milestone")).toBeInTheDocument();
  expect(screen.getByText(/Proposed by/)).toBeInTheDocument();
});

it("an older revision shows its own categories, and the changes view marks added and removed ones", () => {
  const meta = (n: number) => ({
    n,
    author: "",
    source: "admin" as const,
    archived: false,
    state: "live" as const,
    createdAt: n,
  });
  const row = {
    ...structuredRow(),
    status: "approved" as const,
    revision: 2,
    categories: ["defi"],
  };
  revs.byN = { 1: { ...row, ...meta(1), structured: true, categories: ["opsec"] } };
  vi.mocked(useInitiative).mockReturnValue({
    data: { ...page(), initiative: row, revisions: [meta(1), meta(2)] },
    isLoading: false,
    isPlaceholderData: false,
    error: null,
    isUpdatingLedger: false,
  } as unknown as ReturnType<typeof useInitiative>);
  const tags = () => document.querySelector("[data-categories]") as HTMLElement;

  const old = render(tree(new QueryClient(), "/initiative/audit-tooling?rev=1"));
  expect(tags()).toHaveTextContent("OpSec");
  expect(tags()).not.toHaveTextContent("DeFi");
  old.unmount();

  render(tree(new QueryClient()));
  expect(tags()).toHaveTextContent("DeFi");
  expect(tags().querySelector("ins, del")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "changes" }));
  expect(tags().querySelector("ins")).toHaveTextContent("DeFi");
  expect(tags().querySelector("del")).toHaveTextContent("OpSec");
  revs.byN = {};
});

it("completed milestones show on the current text, not on an older revision", () => {
  const meta = (n: number) => ({
    n,
    author: "",
    source: "admin" as const,
    archived: false,
    state: "live" as const,
    createdAt: n,
  });
  const row = {
    ...structuredRow(),
    status: "approved" as const,
    revision: 2,
    completed: [{ name: "Only milestone", link: "https://example.org/launch" }],
  };
  revs.byN = { 1: { ...row, ...meta(1), goalUsd: null } };
  vi.mocked(useInitiative).mockReturnValue({
    data: { ...page(), initiative: row, revisions: [meta(1), meta(2)] },
    isLoading: false,
    isPlaceholderData: false,
    error: null,
    isUpdatingLedger: false,
  } as unknown as ReturnType<typeof useInitiative>);
  const name = "Announcement: Only milestone";
  const now = render(tree(new QueryClient()));
  expect(screen.getByRole("link", { name })).toBeInTheDocument();
  now.unmount();
  render(tree(new QueryClient(), "/initiative/audit-tooling?rev=1"));
  expect(screen.getByText("Only milestone")).toBeInTheDocument();
  expect(screen.queryByRole("link", { name })).not.toBeInTheDocument();
  expect(screen.queryByText("done")).not.toBeInTheDocument();
  revs.byN = {};
});

it("the proposer sees that an edit is waiting, on the approved version", () => {
  const feedRow = (pendingRevision: number | null) =>
    vi.mocked(useInitiative).mockReturnValue({
      data: { ...page(), initiative: { ...page().initiative, pendingRevision } },
      isLoading: false,
      isPlaceholderData: false,
      error: null,
      isUpdatingLedger: false,
    } as unknown as ReturnType<typeof useInitiative>);
  feedRow(7);
  const waiting = render(tree(new QueryClient()));
  expect(screen.getByText(/An edit to this initiative is waiting for the team/))
    .toBeInTheDocument();
  expect(screen.getByRole("link", { name: "See the edit" })).toHaveAttribute(
    "href",
    "/initiative/audit-tooling?rev=7",
  );
  waiting.unmount();
  feedRow(null);
  render(tree(new QueryClient()));
  expect(screen.queryByText(/waiting for the team/)).toBeNull();
});

it("an edit in review opens as such, and its changes are against the live text", () => {
  const meta = (n: number) => ({
    n,
    author: "",
    source: "proposer" as const,
    archived: false,
    state: "live" as const,
    createdAt: n,
  });
  const row = {
    ...structuredRow(),
    status: "approved" as const,
    revision: 2,
    pendingRevision: 3,
    title: "The approved title",
  };
  revs.byN = {
    1: { ...row, ...meta(1), structured: true, title: "The very first title" },
    3: { ...row, ...meta(3), state: "pending", structured: true, title: "The proposed title" },
  };
  vi.mocked(useInitiative).mockReturnValue({
    data: { ...page(), initiative: row, revisions: [meta(1), meta(2)] },
    isLoading: false,
    isPlaceholderData: false,
    error: null,
    isUpdatingLedger: false,
  } as unknown as ReturnType<typeof useInitiative>);
  render(tree(new QueryClient(), "/initiative/audit-tooling?rev=3"));
  const h1 = screen.getByRole("heading", { level: 1 });
  expect(h1).toHaveTextContent("The proposed title");
  expect(screen.getByText("edit in review")).toBeInTheDocument();
  // the side panel does not number it among the published revisions
  expect(screen.getByText("Not in the public history")).toBeInTheDocument();
  expect(screen.queryByText(/Revision \?/)).toBeNull();
  expect(screen.queryByText("superseded")).toBeNull();
  // not the first revision of anything: its changes are against the live text
  expect(screen.getByRole("button", { name: "changes" })).not.toHaveAttribute("title");
  fireEvent.click(screen.getByRole("button", { name: "changes" }));
  expect(h1.querySelector("del")).toHaveTextContent("approved");
  expect(h1.querySelector("ins")).toHaveTextContent("proposed");
  revs.byN = {};
});

it("says when comments open on an unpublished page instead of loading them", () => {
  const show = (status: "pending" | "rejected" | "approved") => {
    vi.mocked(useInitiative).mockReturnValue({
      data: { ...page(), initiative: { ...page().initiative, status } },
      isLoading: false,
      isPlaceholderData: false,
      error: null,
      isUpdatingLedger: false,
    } as unknown as ReturnType<typeof useInitiative>);
    return render(tree(new QueryClient()));
  };
  const pending = show("pending");
  // anyone with the link lands here, so the page says what it is and stays out of search
  expect(screen.getByRole("note", { name: "In review" })).toHaveTextContent(
    /Not approved yet.*has not checked this initiative.*cannot receive donations/,
  );
  expect(document.querySelector('meta[name="robots"]')).toHaveAttribute("content", "noindex");
  expect(screen.getByText("Donations open once this initiative is approved.")).toBeInTheDocument();
  expect(screen.queryByText(/donation address is being set up/)).toBeNull();
  expect(screen.getByRole("heading", { name: "Comments" })).toBeInTheDocument();
  expect(screen.getByText(/Comments open once this initiative is approved/)).toBeInTheDocument();
  pending.unmount();
  const rejected = show("rejected");
  expect(screen.getByText(/was not published, so it has no comments/)).toBeInTheDocument();
  expect(screen.queryByRole("note", { name: "In review" })).toBeNull();
  expect(document.querySelector('meta[name="robots"]')).toHaveAttribute("content", "noindex");
  rejected.unmount();
  show("approved");
  expect(screen.queryByText(/Comments open once/)).toBeNull();
  expect(screen.queryByRole("note", { name: "In review" })).toBeNull();
  expect(document.querySelector('meta[name="robots"]')).toBeNull();
});

it("an archived page says so first, with the same stamp a counted ballot gets (#87)", () => {
  const show = (status: "archived" | "approved", safeAddress = "0xabc") => {
    vi.mocked(useInitiative).mockReturnValue({
      data: { ...page(), initiative: { ...page().initiative, status, safeAddress } },
      isLoading: false,
      isPlaceholderData: false,
      error: null,
      isUpdatingLedger: false,
    } as unknown as ReturnType<typeof useInitiative>);
    return render(tree(new QueryClient()));
  };
  const archived = show("archived");
  const note = screen.getByRole("note", { name: "Archived" });
  expect(note).toHaveTextContent(/Archived.*This initiative is archived.*funding below is final/);
  // Above the title: the first thing on the page.
  expect(
    note.compareDocumentPosition(screen.getByRole("heading", { level: 1 })) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(screen.getByText("This initiative is archived: it no longer takes donations."))
    .toBeInTheDocument();
  expect(screen.queryByText("Donations are temporarily unavailable.")).toBeNull();
  // No pledge invitation, no next step.
  expect(screen.queryByText("Pledge to this initiative")).toBeNull();
  expect(screen.queryByText("What happens next")).toBeNull();
  // A record, not for search engines.
  expect(document.querySelector('meta[name="robots"]')).toHaveAttribute("content", "noindex");
  archived.unmount();
  show("approved");
  expect(screen.queryByRole("note", { name: "Archived" })).toBeNull();
  expect(document.querySelector('meta[name="robots"]')).toBeNull();
  expect(screen.getByText("Pledge to this initiative")).toBeInTheDocument();
  expect(screen.getByText("What happens next")).toBeInTheDocument();
  expect(screen.getByText("Donations are temporarily unavailable.")).toBeInTheDocument();
});

afterEach(() => {
  who.session = null;
});

it("the proposer's card says the money facts are locked after approval", () => {
  who.session = { address: "0x1111", isAdmin: false };
  feed(false);
  const qc = new QueryClient();
  const { unmount } = render(tree(qc));
  expect(screen.getByText(/the money facts are locked/)).toBeInTheDocument();
  unmount();
  qc.clear();
});

it("an admin proposer's card says their edits wait for another admin and the facts stay theirs", () => {
  who.session = { address: "0x1111", isAdmin: true };
  feed(false);
  const qc = new QueryClient();
  const { unmount } = render(tree(qc));
  expect(screen.queryByText(/the money facts are locked/)).toBeNull();
  expect(screen.getByText(/another admin/)).toBeInTheDocument();
  unmount();
  qc.clear();
});

it("an initiative's videos play on its page, with their thumbnail; none, no player", () => {
  const webm = "bafybeia4e22smdnjxaspzd2i6ef6p4dv5yx7eq6i6yz6b2fkibyloj3pee";
  const mp4 = "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWKPbdG";
  const show = (facts: Partial<InitiativePage["initiative"]>) => {
    vi.mocked(useInitiative).mockReturnValue({
      data: {
        ...page(),
        initiative: { ...page().initiative, ...facts },
        pledges: [{
          id: "p",
          company: "Backer One",
          amountUsd: 1,
          status: "pledged",
          note: "",
          url: "",
          logoUrl: "",
        }],
      },
      isLoading: false,
      isPlaceholderData: false,
      error: null,
      isUpdatingLedger: false,
    } as unknown as ReturnType<typeof useInitiative>);
    return render(tree(new QueryClient()));
  };
  const videos = [{ label: "1080p WEBM", cid: webm }, { label: "720p MP4", cid: mp4 }];
  const { unmount } = show({ videos, videoThumbnail: mp4 });
  const video = screen.getByLabelText("Video: Audit tooling for rollups");
  expect(video).toHaveAttribute("poster", `https://ipfs.blossom.software/ipfs/${mp4}`);
  expect(video).toHaveAttribute("preload", "none");
  // Above the pledges.
  expect(
    video.compareDocumentPosition(screen.getByText("Backer One")) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect([...video.querySelectorAll("source")].map((s) => [s.src.split("/").pop(), s.media]))
    .toEqual([[mp4, "(max-width: 767.98px)"], [webm, ""], [mp4, ""]]);
  unmount();
  // Without a thumbnail its first frame shows; a thumbnail alone is nothing to play.
  const bare = show({ videos });
  expect(screen.getByLabelText(/^Video:/)).toHaveAttribute("preload", "metadata");
  bare.unmount();
  show({ videos: [], videoThumbnail: mp4 });
  expect(screen.queryByLabelText(/^Video:/)).toBeNull();
});

it("awarded by the closed vote: funded with its tier, no pledge or donate card, not on the ballot", () => {
  vi.mocked(useInitiative).mockReturnValue({
    data: { ...page(), voteClosed: true, voteAward: { tier: "A", micro: "50000000000" } },
    isLoading: false,
    isPlaceholderData: false,
    error: null,
    isUpdatingLedger: false,
  } as unknown as ReturnType<typeof useInitiative>);
  render(tree(new QueryClient()));
  expect(screen.getAllByText("A-Tier").length).toBeGreaterThan(0);
  expect(screen.getByText(/from TheDAO$/)).toBeInTheDocument();
  expect(screen.queryByText("Pledge to this initiative")).toBeNull();
  expect(screen.queryByText("Donate to this initiative")).toBeNull();
  expect(screen.queryByText("On the ballot")).toBeNull();
});

it("fully funded from what was raised: no pledge or donate card", () => {
  vi.mocked(useInitiative).mockReturnValue({
    data: { ...page(), funded: true, pct: 100 },
    isLoading: false,
    isPlaceholderData: false,
    error: null,
    isUpdatingLedger: false,
  } as unknown as ReturnType<typeof useInitiative>);
  render(tree(new QueryClient()));
  expect(screen.queryByText("Pledge to this initiative")).toBeNull();
  expect(screen.queryByText("Donate to this initiative")).toBeNull();
});

const answer = (over: Record<string, unknown>) =>
  vi.mocked(useInitiative).mockReturnValue({
    isLoading: false,
    isPlaceholderData: false,
    error: null,
    isUpdatingLedger: false,
    ...over,
  } as unknown as ReturnType<typeof useInitiative>);

it("an initiative has one address: any other gives way to it, its query and hash kept", () => {
  const at = (path: string, rootPath?: true) => {
    answer({ data: { ...page(), initiative: { ...structuredRow(), slug: "lamps", rootPath } } });
    const view = render(tree(new QueryClient(), path));
    const where = screen.getByTestId("where").textContent;
    view.unmount();
    return where;
  };
  expect(at("/lamps", true)).toBe("/lamps");
  expect(at("/initiative/lamps?rev=2#qa-1", true)).toBe("/lamps?rev=2#qa-1");
  expect(at("/old-lamps", true)).toBe("/lamps");
  expect(at("/LAMPS", true)).toBe("/lamps");
  expect(at("/initiative/lamps")).toBe("/initiative/lamps");
  expect(at("/initiative/lamps/")).toBe("/initiative/lamps/");
  expect(at("/lamps")).toBe("/initiative/lamps");
  // The data is asked for in small letters, however the address was typed.
  at("/LAMPS", true);
  expect(vi.mocked(useInitiative).mock.calls.every(([slug]) => slug === slug.toLowerCase()))
    .toBe(true);
});

it("an address that leads nowhere: at the root it may be any page", () => {
  answer({ data: undefined, error: new ApiError(404, "not found") });
  const root = render(tree(new QueryClient(), "/nothing-here"));
  expect(screen.getByText("Page not found.")).toBeInTheDocument();
  root.unmount();
  render(tree(new QueryClient(), "/initiative/nothing-here"));
  expect(screen.getByText("That initiative does not exist or is not published."))
    .toBeInTheDocument();
});

it("a raise shows its summary, and nothing that belongs to an RFP or a grant", () => {
  who.session = { address: "0x1111", isAdmin: false };
  answer({
    data: {
      ...page(),
      initiative: {
        ...structuredRow(),
        type: "raise",
        proposer: "0x1111",
        slug: "example-raise",
        rootPath: true,
        sections: {},
        milestones: [],
        links: [],
        raiseBody: {
          intro: "Every harbour needs a new lamp.",
          budget: [],
          budgetNote: "",
          why: "Winter is close.",
          how: "Crews order the lamps.",
          questions: [],
        },
        structured: true,
      },
    },
  });
  render(tree(new QueryClient(), "/example-raise"));
  expect(screen.getByText("Raise")).toHaveClass("t-raise");
  expect(screen.getByText("Every harbour needs a new lamp.")).toBeInTheDocument();
  for (const text of ["Key facts", "What happens next", "Full initiative details"]) {
    expect(screen.queryByText(text)).toBeNull();
  }
  expect(document.getElementById("rules")).toBeNull();
  expect(screen.queryByRole("link", { name: /Edit initiative/ })).toBeNull();
  who.session = null;
});
