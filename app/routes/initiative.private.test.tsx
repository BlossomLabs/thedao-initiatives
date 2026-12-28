import { MemoryRouter, Route, Routes } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { structuredRow } from "../../test/fixtures";
import type { Initiative as Row, InitiativePage } from "~/lib/api-types";
import { clearPrivateQueries } from "~/lib/browser-privacy";
import { PAGE_POLL_MS } from "~/hooks/use-initiative";
import { watchActivity } from "~/lib/activity";
import { SITE_URL } from "~/data/site";
import Initiative, { meta } from "./initiative";

const who = vi.hoisted(() => ({ session: null as null | { address: string; isAdmin: boolean } }));
vi.mock("~/context/session", () => ({
  useSession: () => ({ session: who.session, requireSession: vi.fn() }),
  sessionKey: (s: { address: string } | null) => s?.address ?? null,
}));
vi.mock("~/context/wallet", () => ({ useWallet: () => ({ isConnected: false }) }));
vi.mock("~/components/wallet/Identity", () => ({ default: () => <span>identity</span> }));
vi.mock("~/components/wallet/ConnectInline", () => ({ default: () => null }));
vi.mock("~/hooks/use-identity", () => ({ useIdentity: () => ({ name: "" }) }));

const TITLE = "Example raise";
const PASSWORD = "a lamp for every harbour";
const PRIVATE = "This proposal is private. Enter the password to read it.";
const URL_ = "/api/initiatives/example-raise";

const page = (): InitiativePage => ({
  initiative: {
    ...structuredRow(),
    id: "raise-1",
    slug: "example-raise",
    rootPath: true,
    title: TITLE,
    type: "raise",
    status: "pending",
    sections: {},
    milestones: [],
    links: [],
  } as Row,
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

/** The API as this browser meets it: `cookie` is what the right password leaves behind. */
const server = { cookie: false, unlock: 0, refreshDue: false, row: {} as Partial<Row> };
const calls: { url: string; credentials?: RequestCredentials; ignoreSession: boolean }[] = [];
const answer = (status: number, body: unknown) => Response.json(body, { status });
const locked = () => answer(401, { error: "This proposal is private.", code: "private" });

beforeEach(() => {
  who.session = null;
  Object.assign(server, { cookie: false, unlock: 0, refreshDue: false, row: {} });
  calls.length = 0;
  vi.stubGlobal("fetch", (url: string, init: RequestInit = {}) => {
    calls.push({
      url,
      credentials: init.credentials,
      ignoreSession: new Headers(init.headers).has("X-Session-Ignore"),
    });
    const reply = () => {
      if (url.endsWith("/unlock")) {
        if (server.unlock) return answer(server.unlock, { error: "no" });
        if (JSON.parse(String(init.body)).password !== PASSWORD) {
          return answer(401, { error: "no" });
        }
        server.cookie = true;
        return new Response(null, { status: 204 });
      }
      if (url === "/api/board/settings") return answer(200, {});
      if (!server.cookie || init.credentials === "omit") return locked();
      if (url.endsWith("/comments/experts")) {
        return answer(200, { experts: [], viewerCanVote: false });
      }
      if (url.endsWith("/comments")) {
        return answer(200, { entries: [], viewerCanVote: false, viewerRoles: [] });
      }
      if (url.endsWith("/reviews")) return answer(200, { reviews: [] });
      if (url.endsWith("/revisions/1")) {
        const revision = { ...page().initiative, n: 1, state: "live", title: "Older title" };
        return answer(200, { revision });
      }
      const refreshDue = server.refreshDue && !url.includes("refresh=1");
      const p = page();
      return answer(200, { ...p, initiative: { ...p.initiative, ...server.row }, refreshDue });
    };
    return Promise.resolve(reply());
  });
});

let qc: QueryClient;
function open(at = "/example-raise") {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[at]}>
        <Routes>
          <Route path="/:slug" element={<Initiative />} />
          <Route path="/initiative/:slug" element={<Initiative />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}
afterEach(() => {
  cleanup();
  qc?.clear();
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const field = () => screen.getByLabelText("Password");
async function enter(password: string) {
  await screen.findByText(PRIVATE);
  fireEvent.change(field(), { target: { value: password } });
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
}
const reads = () => calls.filter((c) => c.url.startsWith(URL_) && !/unlock|comments/.test(c.url));

it("asks for the password and nothing else", async () => {
  open();
  expect(await screen.findByText(PRIVATE)).toBeInTheDocument();
  expect(field()).toHaveAttribute("type", "password");
  expect(document.querySelectorAll("input")).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Open" })).toBeInTheDocument();
  expect(document.title).toMatch(/^Private proposal/);
});

it("signed out: the right password opens it, and so does a reload", async () => {
  open();
  await enter(PASSWORD);
  expect(await screen.findByRole("heading", { level: 1, name: TITLE })).toBeInTheDocument();
  expect(reads().map((c) => c.credentials)).toEqual(["omit", "include", "omit", "include"]);
  // Signed out: a session cookie an offline logout left behind doesn't count.
  expect(reads().map((c) => c.ignoreSession)).toEqual([false, true, false, true]);
  await screen.findByPlaceholderText("Add a comment");

  cleanup();
  calls.length = 0;
  open();
  expect(await screen.findByRole("heading", { level: 1, name: TITLE })).toBeInTheDocument();
  expect(reads().map((c) => c.credentials)).toEqual(["omit", "include"]);
  // Nothing of it stays in the browser's storage.
  expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toMatch(/Example raise|lamp/);
});

it("a link to an older revision opens it once the password is given", async () => {
  open("/example-raise?rev=1");
  await screen.findByText(PRIVATE);
  expect(calls.filter((c) => c.url.includes("/revisions/"))).toEqual([]);
  await enter(PASSWORD);
  expect(await screen.findByRole("heading", { level: 1, name: "Older title" }))
    .toBeInTheDocument();
  expect(document.body).not.toHaveTextContent("That revision is not available");
});

it("its refresh and its polls go with the cookie too", async () => {
  Object.assign(server, { cookie: true, refreshDue: true });
  vi.useFakeTimers({ shouldAdvanceTime: true });
  open();
  await screen.findByRole("heading", { level: 1, name: TITLE });
  await waitFor(() => expect(reads()).toHaveLength(3));
  expect(reads().at(-1)).toEqual({
    url: `${URL_}?refresh=1`,
    credentials: "include",
    ignoreSession: true,
  });
  server.refreshDue = false;
  await act(() => vi.advanceTimersByTimeAsync(PAGE_POLL_MS + 100));
  await waitFor(() => expect(reads()).toHaveLength(5));
  expect(reads().at(-1)).toEqual({ url: URL_, credentials: "include", ignoreSession: true });
  expect(screen.getByRole("heading", { level: 1, name: TITLE })).toBeInTheDocument();
});

it("a wrong password says so and keeps the focus in the field", async () => {
  open();
  await enter("not the password");
  expect(await screen.findByText("That password isn't right.")).toBeInTheDocument();
  expect(field()).toHaveFocus();
  expect(field()).toHaveAccessibleDescription("That password isn't right.");
  expect(field()).toHaveValue("not the password");
});

it("too many tries say when to come back", async () => {
  server.unlock = 429;
  open();
  await enter(PASSWORD);
  expect(await screen.findByText("Too many tries. Try again in an hour.")).toBeInTheDocument();
});

it("behind the gate nothing is polled, so a half-typed password stays", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  open();
  await screen.findByText(PRIVATE);
  fireEvent.change(field(), { target: { value: "half" } });
  const before = reads().length;
  await act(() => vi.advanceTimersByTimeAsync(3 * PAGE_POLL_MS));
  expect(reads()).toHaveLength(before);
  expect(field()).toHaveValue("half");
});

it("a new password closes a page that is already open", async () => {
  server.cookie = true;
  vi.useFakeTimers({ shouldAdvanceTime: true });
  open();
  await screen.findByRole("heading", { level: 1, name: TITLE });
  server.cookie = false;
  await act(() => vi.advanceTimersByTimeAsync(PAGE_POLL_MS + 100));
  expect(await screen.findByText(PRIVATE)).toBeInTheDocument();
  expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
});

it("a new password erases everything this tab read of it", async () => {
  server.cookie = true;
  vi.useFakeTimers({ shouldAdvanceTime: true });
  open();
  await screen.findByRole("heading", { level: 1, name: TITLE });
  qc.setQueryData(["initiative", "example-raise", "0xother"], page());
  qc.setQueryData(["revision", "example-raise", 1, null], { title: TITLE });
  qc.setQueryData(["comment-experts", "example-raise", "", "raise-1"], { experts: [] });
  qc.setQueryData(["comments", "another-page", "", "x"], { entries: [] });
  qc.setQueryData(["admin", "nft-reviews-v1", "x", "", []], { reviews: [] });
  const cached = (...root: string[]) =>
    qc.getQueryCache().findAll({ queryKey: root }).filter((q) => q.state.data !== undefined).length;
  await waitFor(() =>
    expect([
      cached("comments", "example-raise"),
      cached("comment-experts", "example-raise"),
      cached("admin", "nft-reviews-v1", "raise-1"),
    ]).toEqual([1, 1, 1])
  );
  server.cookie = false;
  await act(() => vi.advanceTimersByTimeAsync(PAGE_POLL_MS + 100));
  await screen.findByText(PRIVATE);
  for (const root of ["initiative", "revision", "comments", "comment-experts"]) {
    expect([root, cached(root, "example-raise")]).toEqual([root, 0]);
  }
  expect(cached("admin", "nft-reviews-v1", "raise-1")).toBe(0);
  // Other pages' stay.
  expect(cached("comments", "another-page")).toBe(1);
  expect(cached("admin", "nft-reviews-v1", "x")).toBe(1);
});

it("hidden and shown again, the gate keeps the typed text, the error and the focus", async () => {
  open();
  const stop = watchActivity(qc);
  let visible: DocumentVisibilityState = "visible";
  const spy = vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visible);
  const show = async (v: DocumentVisibilityState) => {
    visible = v;
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await new Promise((r) => setTimeout(r, 20));
    });
  };
  try {
    await enter("not the password");
    await screen.findByText("That password isn't right.");
    const input = field();
    const before = reads().length;
    await show("hidden");
    await show("visible");
    expect(reads().length).toBeGreaterThan(before);
    expect(field()).toBe(input);
    expect(input).toHaveValue("not the password");
    expect(input).toHaveFocus();
    expect(screen.getByText("That password isn't right.")).toBeInTheDocument();
    // Opened in another tab meanwhile: this one opens too.
    server.cookie = true;
    await show("hidden");
    await show("visible");
    expect(await screen.findByRole("heading", { level: 1, name: TITLE })).toBeInTheDocument();
  } finally {
    stop();
    spy.mockRestore();
  }
});

it("archived without an approval it is no public record, and has no Markdown copy", async () => {
  server.cookie = true;
  server.row = { status: "archived", approvedAt: null };
  open();
  await screen.findByRole("heading", { level: 1, name: TITLE });
  expect(screen.getByRole("note", { name: "Archived" })).toHaveTextContent(
    "It was never approved and is not on the board. Only people with the password can read it.",
  );
  expect(document.body).not.toHaveTextContent("stays as a record");
  expect(document.querySelector('a[href$=".md"]')).toBeNull();
  cleanup();
  server.row = { status: "archived", approvedAt: 1_800_000_000 };
  open();
  await screen.findByText(/stays as a record/);
  expect(document.querySelector('a[href$=".md"]')).not.toBeNull();
});

it("the comment box is open, and says who sees it", async () => {
  server.cookie = true;
  open();
  expect(await screen.findByText("Only people with the password can see this feedback."))
    .toBeInTheDocument();
  expect(screen.getByPlaceholderText("Add a comment")).toBeInTheDocument();
  expect(screen.getByPlaceholderText("Your name")).toBeInTheDocument();
  await waitFor(() =>
    expect(calls.filter((c) => c.url.endsWith("/comments")).map((c) => c.credentials))
      .toEqual(["omit", "include"])
  );
  expect(screen.queryByText("Comments could not be loaded.")).not.toBeInTheDocument();
});

it("signing in or out drops the private page this tab read", async () => {
  server.cookie = true;
  open();
  await screen.findByRole("heading", { level: 1, name: TITLE });
  const key = ["initiative", "example-raise", null];
  expect(qc.getQueryData(key)).toBeDefined();
  cleanup();
  clearPrivateQueries(qc);
  expect(qc.getQueryData(key)).toBeUndefined();
});

it("names its canonical address once it is open, and never while it is locked", async () => {
  const canonical = () =>
    [...document.querySelectorAll('link[rel="canonical"]')].map((l) => l.getAttribute("href"));
  // The shell every page without a file of its own starts from has this route's meta at most.
  expect(JSON.stringify(meta())).not.toContain("canonical");
  open();
  await screen.findByText(PRIVATE);
  expect(canonical()).toEqual([]);
  await enter(PASSWORD);
  await screen.findByRole("heading", { level: 1, name: TITLE });
  expect(canonical()).toEqual([`${SITE_URL}/example-raise`]);

  // Its password changed since: the gate is back over it.
  server.cookie = false;
  await act(() => qc.invalidateQueries());
  await screen.findByText(PRIVATE);
  expect(canonical()).toEqual([]);

  cleanup();
  Object.assign(server, { cookie: true, row: { rootPath: undefined, slug: "example-raise" } });
  open();
  await screen.findByRole("heading", { level: 1, name: TITLE });
  expect(canonical()).toEqual([`${SITE_URL}/initiative/example-raise`]);
});
