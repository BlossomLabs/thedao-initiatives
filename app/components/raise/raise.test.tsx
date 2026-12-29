import { MemoryRouter, Route, Routes } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RaiseBody } from "@shared/raise-body";
import { structuredRow } from "../../../test/fixtures";
import type { Initiative as Row, InitiativePage, PageRaise, Summary } from "~/lib/api-types";
import { diffRevisions } from "~/lib/revision-diff";
import Initiative from "~/routes/initiative";
import BudgetTable from "./BudgetTable";
import Questions from "./Questions";
import RaiseProgress from "./RaiseProgress";
import { CELEBRATE_MS, FILL_MS, useGoalCelebration } from "./useGoalCelebration";

const confetti = vi.hoisted(() => vi.fn());
vi.mock("~/components/donate/Celebration", () => ({ confettiBurst: confetti }));
vi.mock("~/context/session", () => ({
  useSession: () => ({ session: null, requireSession: vi.fn() }),
  sessionKey: () => null,
}));
vi.mock("~/context/wallet", () => ({ useWallet: () => ({ isConnected: false }) }));
vi.mock("~/components/wallet/Identity", () => ({ default: () => <span>identity</span> }));
vi.mock("~/components/wallet/ConnectInline", () => ({ default: () => null }));
vi.mock("~/hooks/use-identity", () => ({ useIdentity: () => ({ name: "" }) }));
vi.mock("~/components/donate/LazyDonate", async (real) => ({
  ...await real<typeof import("~/components/donate/LazyDonate")>(),
  DonateWidget: function DonateWidget(
    { closed, onStarted, onConfirmed }: {
      closed?: boolean;
      onStarted?: () => void;
      onConfirmed?: () => void;
    },
  ) {
    const [status, setStatus] = useState("");
    return (
      <>
        <button
          type="button"
          disabled={closed}
          onClick={() => {
            setStatus("Confirm in wallet");
            onStarted?.();
          }}
        >
          Donate now
        </button>
        <button
          type="button"
          onClick={() => {
            setStatus("Thank you");
            onConfirmed?.();
          }}
        >
          Mined
        </button>
        <p>{status}</p>
      </>
    );
  },
  preloadDonate: vi.fn(),
}));

const CLOSES = Date.UTC(2028, 2, 20, 18) / 1000;
const NOW = (CLOSES - 50 * 86_400 - 7_200) * 1000;
const RAISE: PageRaise = {
  marks: [
    { usd: 1_000_000, label: "Minimum" },
    { usd: 3_000_000, label: "Our target" },
    { usd: 6_000_000, label: "Our target" },
    { usd: 9_000_000, label: "Maximum" },
  ],
  closesAt: CLOSES,
  draft: "Two harbour masters are still on holiday.",
  notes: {
    goal: "One million lights the first lamp.",
    goalReached: "The first lamp is lit, on to the next harbour.",
    pledge: "Sign today, bring coins when the lamps arrive.",
    pledgeReached: "The lamps are ordered: send your coins this month.",
    donate: "Coins go in the box now. A small box buys candles.",
    donateReached: "Coins go in the box now, for lamps.",
  },
  minimumReachedAt: null,
  topMark: -1,
  final: null,
  state: "open",
};
const reachedRaise = (over: Partial<PageRaise> = {}): PageRaise => ({
  ...RAISE,
  minimumReachedAt: 1,
  topMark: 0,
  state: "reached",
  ...over,
});
const BODY: RaiseBody = {
  intro: "Every harbour needs a new lamp.",
  budget: [
    {
      name: "Harbour crews",
      minUsd: 40_000,
      maxUsd: 300_000,
      each: true,
      intro: "Three crews look after the lamps.",
      tags: [{ name: "North Pier", logoCid: "QmLamp" }, { name: "lamp.js" }],
      items: [
        { title: "Fit the new lamps", text: "Old out, new in.", tags: [] },
        { title: "Mend storm damage", text: "Swept up by morning.", tags: [{ name: "Blue Gull" }] },
      ],
    },
    {
      name: "Spare parts",
      minUsd: 0,
      maxUsd: 1_250_000,
      each: false,
      intro: "Wicks and glass.",
      tags: [],
      items: [],
    },
  ],
  budgetNote: "Ladders are shared between harbours.",
  beyond: [{ title: "Lamp oil for later", text: "The **harbour masters** look after it." }],
  why: "- **Winter is close.**",
  how: "1. Crews order the lamps.\n2. A keeper lights each one.",
  questions: [
    { question: "Why new lamps?", answer: "The old ones burn oil." },
    { question: "Who feeds the harbour cat?", answer: "The night keeper does." },
  ],
};
const sum = (total: number): Summary => ({
  pledged: total * 0.9,
  received: 0,
  donated: total * 0.1,
  total,
  live: true,
  ledger: 0,
  paidOut: 0,
});

let still = false;
let served: InitiativePage;
beforeEach(() => {
  still = false;
  confetti.mockClear();
  localStorage.clear();
  vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW });
  vi.stubGlobal("matchMedia", (q: string) => ({
    matches: still && q.includes("reduced-motion"),
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal("fetch", (url: string) => {
    const body = url === "/api/board/settings"
      ? { support: true }
      : url.includes("/comments/experts")
      ? { experts: [], viewerCanVote: false }
      : url.includes("/comments")
      ? { entries: [], viewerCanVote: false, viewerRoles: [] }
      : url.includes("/reviews")
      ? { reviews: [] }
      : served;
    return Promise.resolve(Response.json(body));
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const newId = (() => {
  let n = 0;
  return () => `raise-${++n}`;
})();

const progress = (
  raise: PageRaise,
  total: number,
  id = newId(),
  status: Row["status"] = "approved",
) => <RaiseProgress id={id} raise={raise} summary={sum(total)} status={status} />;
/** After whatever was celebrated on the way in. */
const settle = (ms = CELEBRATE_MS) => act(() => vi.advanceTimersByTimeAsync(ms));
const bar = () => screen.getByRole("progressbar");
const fill = () => bar().querySelector<HTMLElement>("[data-fill]");

/** The whole page, from a served answer. */
async function open(raise: PageRaise, total: number, row: Partial<Row> = {}) {
  served = {
    initiative: {
      ...structuredRow(),
      id: newId(),
      slug: "example-raise",
      rootPath: true,
      title: "Example raise",
      type: "raise",
      status: "approved",
      approvedAt: 1,
      goalUsd: 9_000_000,
      safeAddress: "0x" + "1".repeat(40),
      sections: {},
      milestones: [],
      links: [],
      discourseUrl: "",
      raiseBody: BODY,
      ...row,
    } as Row,
    raise,
    revisions: [],
    pledges: [{
      id: "p",
      company: "Lamp Friends",
      amountUsd: 5000,
      status: "pledged",
      note: "",
      url: "",
      logoUrl: "",
      createdAt: 1,
    }],
    donations: [],
    summary: sum(total),
    pct: 0,
    funded: false,
    donationsEnabled: row.status !== "pending",
    ledger: null,
  };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={["/example-raise"]}>
        <Routes>
          <Route path="/:slug" element={<Initiative />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByRole("heading", { level: 1, name: "Example raise" });
  await screen.findByRole("button", { name: /Comment/i }).catch(() => null);
}

it("the page has a raise's sections in order, and nothing of a grant's", async () => {
  await open(reachedRaise(), 1_100_000);
  const heads = screen.getAllByRole("heading", { level: 2 }).map((h) =>
    h.textContent!.replace(/\(\d+\)$/, "")
  );
  expect(heads).toEqual([
    "Pledges",
    "Summary",
    "Why fund this",
    "What we're funding",
    "How it works",
    "FAQ",
    "Comments",
    "On-chain donations",
  ]);
  for (
    const gone of [
      "Key facts",
      "Rating",
      "What happens next",
      "How grants work",
      "Milestones",
      "Funded",
    ]
  ) expect(document.body).not.toHaveTextContent(gone);
});

it("the minimum confirmed: the site's bar for the next goal, when it closes, and the pill", async () => {
  render(progress(reachedRaise(), 1_100_000));
  await settle();
  expect(screen.getByText("$1,100,000")).toBeInTheDocument();
  expect(facts()).toMatch(
    /^\$1,100,000 of \$3,000,000\$990,000 pledged by backers\$110,000 donated on-chain36\.6% of goalCloses in 50 days\$1M minimum/,
  );
  expect(screen.getAllByRole("progressbar")).toHaveLength(1);
  expect(bar()).toHaveAccessibleName(
    "$1,100,000 raised. $1,000,000 minimum goal reached. Next goal: $3,000,000.",
  );
  expect(bar()).toHaveClass("bar", "bar-big");
  expect(bar().children).toHaveLength(1);
  expect(fill()!.style.width).toBe("36.6%");
  expect(screen.getByText("$1M minimum goal reached.")).toBeInTheDocument();
});

it("the minimum not confirmed: full, but nothing says it was reached", () => {
  render(progress(RAISE, 1_100_000));
  expect(facts()).toContain("$1,100,000 of $1,000,000");
  expect(bar()).toHaveAccessibleName("$1,100,000 raised of $1,000,000.");
  expect(fill()!.style.width).toBe("100%");
  expect(document.body).not.toHaveTextContent("reached");
});

it("nothing raised yet", () => {
  render(progress(RAISE, 0));
  expect(bar()).toHaveAccessibleName("$0 raised of $1,000,000.");
  expect(fill()).toBeNull();
});

it.each(
  [
    [3_000_000, "reached", "$3M target goal reached.", "of $6,000,000"],
    [6_000_000, "reached", "$6M target goal reached.", "of $9,000,000"],
    [9_000_000, "full", "This raise reached its maximum.", "raised"],
  ] as const,
)("at %d", async (total, state, pill, text) => {
  render(progress(reachedRaise({ state }), total));
  await settle();
  expect(within(screen.getByRole("status")).getByText(pill)).toBeInTheDocument();
  expect(screen.getByText(text)).toBeInTheDocument();
});

it("a price that dips takes no goal back", async () => {
  render(progress(reachedRaise({ topMark: 1 }), 2_900_000));
  await settle();
  expect(screen.getByText("$3M target goal reached.")).toBeInTheDocument();
  expect(facts()).toContain("$2,900,000 of $6,000,000");
});

it("the fill grows from zero on load, for another total and for another goal", async () => {
  const id = newId();
  const { rerender } = render(progress(RAISE, 400_000, id));
  const first = fill()!;
  expect(first).toHaveClass("animate-stage-fill", "motion-reduce:animate-none");
  rerender(progress(RAISE, 400_000, id));
  expect(fill()).toBe(first);
  rerender(progress(RAISE, 500_000, id));
  // A new element: its animation starts again.
  const second = fill()!;
  expect(second).not.toBe(first);
  expect(second.style.width).toBe("50%");
  rerender(progress(reachedRaise(), 1_100_000, id));
  expect(fill()).not.toBe(second);
  await settle();
});

it.each([
  [0, 1_100_000, "of $1,000,000", "36.6%", "of $3,000,000"],
  [1, 3_100_000, "of $3,000,000", "51.6%", "of $6,000,000"],
  [2, 6_100_000, "of $6,000,000", "67.7%", "of $9,000,000"],
])(
  "a goal just reached fills up first, then the next one's bar (mark %d)",
  async (mark, total, goal, after, next) => {
    render(progress(reachedRaise({ topMark: mark }), total));
    const full = fill()!;
    expect(full.style.width).toBe("100%");
    expect(screen.getByText(goal)).toBeInTheDocument();
    expect(facts()).toContain("100.0% of goal");
    expect(confetti).not.toHaveBeenCalled();
    await settle(FILL_MS);
    expect(confetti).toHaveBeenCalledTimes(1);
    await settle();
    expect(fill()).not.toBe(full);
    expect(fill()!.style.width).toBe(after);
    expect(screen.getByText(next)).toBeInTheDocument();
    expect(confetti).toHaveBeenCalledTimes(1);
  },
);

it("with reduced motion a goal has its line, and no confetti", async () => {
  still = true;
  render(progress(reachedRaise(), 1_100_000));
  await waitFor(() => expect(fill()!.style.width).toBe("36.6%"));
  expect(screen.getByText("$1M minimum goal reached.")).toBeInTheDocument();
  await settle();
  expect(confetti).not.toHaveBeenCalled();
});

it("a pending raise celebrates nothing", async () => {
  render(progress(reachedRaise(), 1_100_000, newId(), "pending"));
  await settle();
  expect(confetti).not.toHaveBeenCalled();
});

const celebrate = (id: string, topMark: number) =>
  renderHook(({ top }) => useGoalCelebration(id, top), { initialProps: { top: topMark } });

it("celebrates on the first visit after a goal, not on a reload", async () => {
  const id = newId();
  const first = celebrate(id, 0);
  expect(first.result.current).toBe(0);
  await settle();
  expect(first.result.current).toBeNull();
  expect(confetti).toHaveBeenCalledTimes(1);
  first.unmount();
  const again = celebrate(id, 0);
  expect(again.result.current).toBeNull();
  await settle();
  expect(confetti).toHaveBeenCalledTimes(1);
});

it("celebrates a goal reached while the page is open, and only the latest of several", async () => {
  const { result, rerender } = celebrate(newId(), -1);
  await settle();
  expect(confetti).not.toHaveBeenCalled();
  rerender({ top: 2 });
  expect(result.current).toBe(2);
  await settle();
  expect(confetti).toHaveBeenCalledTimes(1);
  rerender({ top: 1 });
  expect(result.current).toBeNull();
});

it("two goals since the last visit are one celebration, of the later", async () => {
  const id = newId();
  celebrate(id, 0).unmount();
  const { result } = celebrate(id, 2);
  expect(result.current).toBe(2);
  await settle();
  expect(confetti).toHaveBeenCalledTimes(1);
});

/** The tab goes to the background, or comes back. */
function tab(state: "hidden" | "visible") {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
}

it("a page left before the confetti celebrates on the next visit", async () => {
  const id = newId();
  const first = celebrate(id, 0);
  await settle(FILL_MS - 100);
  first.unmount();
  await settle();
  expect(confetti).not.toHaveBeenCalled();
  expect(celebrate(id, 0).result.current).toBe(0);
  await settle();
  expect(confetti).toHaveBeenCalledTimes(1);
});

it("a goal waits for a tab someone is looking at", async () => {
  tab("hidden");
  const { result } = celebrate(newId(), 0);
  await settle();
  expect(result.current).toBeNull();
  expect(confetti).not.toHaveBeenCalled();
  tab("visible");
  expect(result.current).toBe(0);
  // Away before the bar is full: from the start on return.
  await settle(FILL_MS - 100);
  tab("hidden");
  await settle();
  expect(result.current).toBeNull();
  expect(confetti).not.toHaveBeenCalled();
  tab("visible");
  await settle(FILL_MS);
  expect(confetti).toHaveBeenCalledTimes(1);
  await settle();
  tab("hidden");
  tab("visible");
  expect(result.current).toBeNull();
});

it("a browser without storage still shows the page", async () => {
  for (const m of ["getItem", "setItem"] as const) {
    vi.spyOn(Storage.prototype, m).mockImplementation(() => {
      throw new Error("denied");
    });
  }
  render(progress(reachedRaise(), 1_100_000));
  await settle();
  expect(confetti).toHaveBeenCalledTimes(1);
  expect(fill()!.style.width).toBe("36.6%");
});

const facts = () => screen.getByRole("region", { name: "Progress" }).textContent!;

it("counts down in days, then in hours and minutes, and closes on time", async () => {
  // Only this test moves the clock: a slow run must not eat the second before a day is left.
  vi.useFakeTimers({ now: NOW });
  render(progress(RAISE, 400_000));
  const timer = screen.getByRole("timer");
  expect(facts()).toContain("Closes in 50 days");
  // Not read out every second.
  expect(timer.closest('[aria-live="polite"], [role="status"]')).toBeNull();
  const date = document.querySelector("time")!;
  expect(date.dateTime).toBe("2028-03-20T18:00:00.000Z");
  expect(date.title).toMatch(/^Mar 2[01], 2028, \d\d:\d\d /);
  const at = async (left: number) => {
    vi.setSystemTime((CLOSES - left) * 1000);
    await settle(1000);
  };
  await at(86_401);
  expect(timer).toHaveTextContent(/^1 day$/);
  await at(5 * 3600 + 12 * 60 + 5);
  expect(timer).toHaveTextContent("5h 12m");
  await at(12 * 60 + 6);
  expect(timer).toHaveTextContent("12m 05s");
  await at(3);
  await settle(30_000);
  expect(screen.queryByRole("timer")).toBeNull();
  expect(screen.getByText("Closed. We're confirming the final total.")).toBeInTheDocument();
});

it("a full raise's date says its year only when it is another one", async () => {
  const full = reachedRaise({ state: "full", topMark: 3 });
  render(progress(full, 9_000_000));
  expect(document.querySelector("time")!.textContent).not.toContain("2028");
  cleanup();
  vi.setSystemTime(Date.UTC(2027, 5, 1));
  render(progress(full, 9_000_000));
  expect(document.querySelector("time")!.textContent).toMatch(/^Mar \d+, 2028, \d\d:\d\d /);
  await settle();
});

const final = (totalUsd: number, reached: boolean) => ({ at: CLOSES + 60, totalUsd, reached });
it.each(
  [
    [
      "full",
      reachedRaise({ state: "full" }),
      9_000_000,
      "Closes",
      "This raise reached its maximum.",
    ],
    [
      "closing",
      reachedRaise({ state: "closing", topMark: 1 }),
      4_000_000,
      "Closed",
      "Closed. We're confirming the final total.",
    ],
    [
      "closed",
      reachedRaise({ state: "closed", topMark: 1, final: final(4_200_000, true) }),
      4_100_000,
      "Closed",
      "This raise closed with $4,200,000.",
    ],
    [
      "missed",
      { ...RAISE, state: "missed", final: final(700_000, false) } as PageRaise,
      60_000,
      "Closed",
      "This raise closed under $1M. No pledge comes due.",
    ],
  ] as const,
)("%s: its line, the date, and no way to give", async (_, raise, total, label, line) => {
  await open(raise, total);
  expect(facts()).toMatch(new RegExp(`${label} Mar 2[01]`));
  expect(screen.queryByRole("timer")).toBeNull();
  expect(screen.getByText(line)).toBeInTheDocument();
  expect(screen.queryByText("Pledge to this initiative")).toBeNull();
  expect(screen.queryByText("Donate to this initiative")).toBeNull();
});

it("closed early: the day it closed, not the one it was due", async () => {
  const early = { at: CLOSES - 20 * 86_400, totalUsd: 9_000_000, reached: true };
  for (const state of ["closed", "missed"] as const) {
    render(progress(
      reachedRaise({ state, topMark: 3, final: { ...early, reached: state === "closed" } }),
      9_000_000,
    ));
    expect(document.querySelector("time")!.dateTime).toBe("2028-02-29T18:00:00.000Z");
    await settle();
    cleanup();
  }
});

it("at the foot of the progress box, a sentence before the minimum and one up to the last goal", () => {
  const { goal, goalReached } = RAISE.notes;
  const foot = (raise: PageRaise, total: number) => {
    render(progress(raise, total));
    const text = within(screen.getByRole("region", { name: "Progress" })).getByRole("status")
      .textContent;
    cleanup();
    return text;
  };
  expect(foot(RAISE, 400_000)).toBe(goal);
  expect(foot(reachedRaise(), 1_100_000)).toBe(`$1M minimum goal reached.${goalReached}`);
  expect(foot(reachedRaise({ topMark: 2 }), 6_100_000)).toBe("$6M target goal reached.");
  expect(foot({ ...RAISE, notes: { ...RAISE.notes, goal: "" } }, 1)).toBe("");
  // The first sentence is the strong one.
  render(progress({ ...RAISE, notes: { ...RAISE.notes, goal: "One lamp. Then ten." } }, 1));
  expect(screen.getByText("One lamp.").tagName).toBe("B");
  cleanup();
  // Unless the note says which part is.
  const marked = "One lamp. **Then ten.** Then a hundred.";
  render(progress({ ...RAISE, notes: { ...RAISE.notes, goal: marked } }, 1));
  const line = document.querySelector("[data-goal-note]")!;
  expect(line).toHaveTextContent("One lamp. Then ten. Then a hundred.");
  expect([...line.querySelectorAll("b")].map((b) => b.textContent)).toEqual(["Then ten."]);
});

it("closed: only the confirmed total, not parts that no longer add up to it", async () => {
  const raise = reachedRaise({ state: "closed", topMark: 1, final: final(4_200_000, true) });
  render(progress(raise, 4_100_000));
  expect(facts()).toContain("$4,200,000");
  expect(facts()).not.toMatch(/pledged|donated/);
  cleanup();
  render(progress(reachedRaise({ state: "closing", topMark: 1 }), 4_100_000));
  expect(facts()).toMatch(/\$3,690,000 pledged by backers\$410,000 donated on-chain/);
  await settle();
});

it("full, the minimum not confirmed: nothing says a goal was reached", async () => {
  render(progress({ ...RAISE, state: "full" }, 9_000_000));
  await settle();
  expect(screen.getByRole("status")).toBeEmptyDOMElement();
  expect(confetti).not.toHaveBeenCalled();
});

it("archived without a result: its total, and nothing about goals or closing", async () => {
  for (const state of ["open", "reached", "full", "closing"] as const) {
    const raise = state === "open" ? RAISE : reachedRaise({ state });
    await open(raise, 1_100_000, { status: "archived" });
    await settle();
    const region = screen.getByRole("region", { name: "Progress" });
    expect(region.textContent, state).toBe("$1,100,000 raised");
    expect(within(region).queryByRole("progressbar")).toBeNull();
    expect(screen.queryByRole("timer")).toBeNull();
    expect(confetti).not.toHaveBeenCalled();
    cleanup();
  }
});

it("a total just under a goal never reads as the goal", () => {
  render(progress(RAISE, 999_999.6));
  expect(facts()).toMatch(/^\$999,999 of \$1,000,000.*99\.9% of goal/);
  expect(bar()).toHaveAccessibleName("$999,999 raised of $1,000,000.");
  expect(bar()).toHaveAttribute("aria-valuenow", "99");
});

const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

it("the donation that fills the raise keeps its card and its thanks", async () => {
  await open(reachedRaise(), 8_900_000);
  await screen.findByRole("button", { name: "Donate now" });
  press("Donate now");
  served = { ...served, raise: reachedRaise({ state: "full" }), summary: sum(9_000_000) };
  served.donationsEnabled = false;
  press("Mined");
  await screen.findByText("This raise reached its maximum.");
  expect(screen.getByText("Thank you")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Donate now" })).toBeDisabled();
  expect(screen.getByText("New donations are closed.")).toBeInTheDocument();
  expect(screen.queryByText(RAISE.notes.donateReached)).toBeNull();
  expect(screen.queryByText("Pledge to this initiative")).toBeNull();
});

it.each([true, false])("closing time, a donation under way: %s", async (started) => {
  await open(RAISE, 400_000);
  await screen.findByRole("button", { name: "Donate now" });
  if (started) press("Donate now");
  vi.setSystemTime((CLOSES + 1) * 1000);
  await settle(30_000);
  await screen.findByText("Closed. We're confirming the final total.");
  if (started) {
    expect(screen.getByText("Confirm in wallet")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Donate now" })).toBeDisabled();
  } else expect(screen.queryByText("Donate to this initiative")).toBeNull();
});

it("open and reached: each card says its own note", async () => {
  await open(RAISE, 400_000);
  expect(screen.getByText(RAISE.notes.pledge)).toBeInTheDocument();
  expect(screen.getByText(RAISE.notes.donate)).toBeInTheDocument();
  expect(await screen.findByRole("button", { name: "Pledge" })).toBeEnabled();
  expect(screen.getAllByRole("button", { name: "Donate now" })).toHaveLength(1);
  expect(within(screen.getByRole("region", { name: "Progress" })).getByRole("status"))
    .not.toHaveTextContent("reached");
  cleanup();
  await open(reachedRaise(), 1_100_000);
  expect(screen.getByText(RAISE.notes.pledgeReached)).toBeInTheDocument();
  expect(screen.getByText(RAISE.notes.donateReached)).toBeInTheDocument();
});

it("pending: both cards are there, disabled, and the banner is its own", async () => {
  await open(RAISE, 0, { status: "pending", approvedAt: null, safeAddress: "" });
  expect(screen.getByRole("button", { name: "Pledge" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Donate" })).toBeDisabled();
  expect(screen.getAllByText("Opens when this proposal is approved.")).toHaveLength(2);
  expect(screen.getByRole("note", { name: "In review" })).toHaveTextContent(RAISE.draft);
  expect(document.body).not.toHaveTextContent("the milestones and any backers");
});

it("pending with nothing more to say: the banner is its heading", async () => {
  await open({ ...RAISE, draft: "" }, 0, { status: "pending", approvedAt: null, safeAddress: "" });
  const banner = screen.getByRole("note", { name: "In review" });
  expect(banner).toHaveTextContent(/^In review. Not approved yet.$/);
  expect(banner.querySelector("p")).toBeNull();
});

it("the budget's last row is what comes above the minimum, and the note is under them all", async () => {
  await open(reachedRaise(), 1_100_000);
  const table = screen.getByRole("table", { name: "" });
  const rows = within(table).getAllByRole("row");
  expect(rows.at(-2)).toHaveTextContent("Lamp oil for laterAbove $1M");
  expect(rows.at(-1)).toHaveTextContent("The harbour masters look after it.");
  expect(rows.at(-1)!.querySelector("strong")).toHaveTextContent("harbour masters");
  expect(table.compareDocumentPosition(screen.getByText(BODY.budgetNote)))
    .toBe(Node.DOCUMENT_POSITION_FOLLOWING);
});

it("an example of a larger total has its own table after the budget, its amounts starred", async () => {
  const example = {
    usd: 6_000_000,
    note: "Six million is a guess.",
    budget: [
      { ...BODY.budget[1], name: "All of the above" },
      { ...BODY.budget[0], name: "Lamp school" },
    ],
  };
  await open(RAISE, 0, { raiseBody: { ...BODY, example } });
  const inOrder = [
    screen.getByRole("heading", { name: "If we raise $1M" }),
    screen.getByText("Harbour crews"),
    screen.getByText(BODY.budgetNote),
    screen.getByRole("heading", { name: "An illustrative split at $6M" }),
    screen.getByText("Lamp school"),
    screen.getByText("* Six million is a guess."),
  ];
  for (const [i, el] of inOrder.slice(1).entries()) {
    expect(inOrder[i].compareDocumentPosition(el)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  }
  const [first, second] = screen.getAllByRole("table");
  expect(first).not.toHaveTextContent("*");
  expect(within(second).getByText("*").tagName).toBe("EM");
  expect(second).toHaveTextContent("$40k to $300k* each");
});

it("without an example the budget has no headings of its own", async () => {
  await open(RAISE, 0);
  expect(screen.getAllByRole("table")).toHaveLength(1);
  expect(screen.queryByRole("heading", { name: /If we raise|illustrative/ })).toBeNull();
});

it("the budget is a table: a name and an amount, and under them what it covers", () => {
  render(<BudgetTable budget={BODY.budget} />);
  const rows = screen.getAllByRole("row").slice(1); // the head is for screen readers
  const cells = (r: HTMLElement) => [...r.children].map((c) => c.textContent);
  expect(rows).toHaveLength(4);
  expect(cells(rows[0])).toEqual(["Harbour crews", "$40k to $300k each"]);
  expect(rows[1].children).toHaveLength(1);
  expect(rows[1]).toHaveTextContent("Three crews look after the lamps.");
  expect(rows[1]).toHaveTextContent("Mend storm damageSwept up by morning.");
  const tags = within(rows[1]).getAllByRole("listitem");
  expect(tags.map((t) => t.textContent)).toEqual(["North Pier", "lamp.js", "Blue Gull"]);
  expect(tags[0].firstElementChild).toHaveAttribute("alt", "");
  expect(tags[0].querySelector("img")!.src).toMatch(/\/ipfs\/QmLamp$/);
  expect(tags[1].querySelector("img")).toBeNull();
  expect(cells(rows[2])).toEqual(["Spare parts", "$0 to $1.25M "]);
  expect(rows[3]).toHaveTextContent("Wicks and glass.");
});

it("a budget line with one amount shows it once, and one with no text has no second row", () => {
  const line = { ...BODY.budget[0], maxUsd: 40_000, intro: "", tags: [], items: [] };
  render(<BudgetTable budget={[line]} />);
  expect(screen.getByRole("cell").textContent).toBe("$40k each");
  expect(screen.getAllByRole("row")).toHaveLength(2);
});

it("questions are closed, with their answers in the page", () => {
  render(<Questions questions={BODY.questions} />);
  const all = document.querySelectorAll("details");
  expect(all).toHaveLength(2);
  expect([...all].some((d) => d.open)).toBe(false);
  expect(document.body.innerHTML).toContain("The old ones burn oil.");
});

it("changes between two revisions mark a new budget amount", () => {
  const text = { ...structuredRow(), sections: {}, milestones: [], raiseBody: BODY };
  const next = structuredClone(text);
  next.raiseBody.budget[0].maxUsd = 350_000;
  const diff = diffRevisions(text, next, "raise").raise;
  expect(diff.filter((c) => c.removed).map((c) => c.value).join("")).toContain("300");
  expect(diff.filter((c) => c.added).map((c) => c.value).join("")).toContain("350");
  expect(diffRevisions(text, text, "raise").raise.some((c) => c.added || c.removed)).toBe(false);
});
