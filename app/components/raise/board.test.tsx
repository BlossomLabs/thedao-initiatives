/** A raise on the front page: its card and its row in the list. */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import BoardList from "~/components/board/BoardList";
import InitiativeCard from "~/components/board/InitiativeCard";
import type { Card } from "~/lib/api-types";
import { sortCards } from "~/lib/board-view";
import { boardRaise, confirmed, raiseCard } from "./fixtures";

vi.mock("~/hooks/use-initiative", () => ({ usePrefetchInitiative: () => () => {} }));
vi.mock("~/hooks/use-admin-ratings", () => ({ usePostReview: () => vi.fn() }));
let started: (() => void) | undefined;
vi.mock("~/components/donate/DonateWidget", () => ({
  default: ({ onStarted, closed }: { onStarted?: () => void; closed?: boolean }) => {
    started = onStarted;
    return <p>donate widget{closed && ", closed"}</p>;
  },
}));
let support = true;
vi.mock("~/hooks/use-site-settings", () => ({ useSiteSettings: () => ({ data: { support } }) }));
const openPledgeRequest = vi.hoisted(() => vi.fn());
vi.mock("~/lib/support", () => ({ openPledgeRequest }));

const NOW = Date.UTC(2027, 5, 1, 12);
const VOTE = { show: true, floorPct: 25, capUsd: 200_000, qualifyBy: null };
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(NOW);
  support = true;
});
afterEach(() => vi.useRealTimers());

const final = (reached: boolean) => ({ at: 1, totalUsd: 3_100_000, reached });
const SHOWN = {
  open: raiseCard(boardRaise(), 500_000),
  unconfirmed: raiseCard(boardRaise(), 1_100_000),
  reached: raiseCard(confirmed(), 1_100_000),
  full: raiseCard(confirmed("full", { topMark: 3 }), 9_000_000),
  closing: raiseCard(confirmed("closing"), 1_100_000),
  // Prices moved since: the confirmed total stands.
  closed: raiseCard(confirmed("closed", { topMark: 1, final: final(true) }), 2_900_000),
  missed: raiseCard(boardRaise({ state: "missed", final: final(false) }), 400_000),
} satisfies Record<string, Card>;

const mountCard = (card: Card, props: Partial<Parameters<typeof InitiativeCard>[0]> = {}) =>
  render(
    <MemoryRouter>
      <InitiativeCard card={card} tokensOk vote={VOTE} rating={{ canRate: true }} {...props} />
    </MemoryRouter>,
  ).container;
const mountList = (card: Card, others: Card[] = []) => {
  const { container } = render(
    <MemoryRouter>
      <BoardList cards={[card, ...others]} vote={VOTE} ratings={{}} canRate />
    </MemoryRouter>,
  );
  return container.querySelector("li")!;
};
const VIEWS = { card: mountCard, row: mountList };
/** Its text, spaces as one. */
const said = (e: Element) => e.textContent!.replace(/\s+/g, " ");
const fill = (e: Element) => e.querySelector<HTMLElement>("[data-fill]")!.style.width;
const button = (name: string) => screen.queryByRole("button", { name });

describe.each(["card", "row"] as const)("a raise's %s", (view) => {
  const mount = (card: Card) => VIEWS[view](card);

  it("at $1.1M: the amount, the next goal, when it closes, and the bar of this stage", () => {
    const e = mount(SHOWN.reached);
    expect(said(e)).toContain("$1,100,000");
    expect(said(e)).toContain("Next goal: $3,000,000");
    expect(said(e)).toContain("Closes Mar 20, 2028");
    expect(e.querySelector("time")).toHaveAttribute("title", "Mar 20, 18:00 UTC");
    const bars = within(e as HTMLElement).getAllByRole("progressbar");
    expect(bars).toHaveLength(1);
    expect(bars[0]).toHaveAccessibleName(
      "$1,100,000 raised. $1,000,000 minimum goal reached. Next goal: $3,000,000.",
    );
    expect(fill(e)).toBe("18.33%"); // of the $6M that ends this stage
    expect(e.querySelectorAll("[data-goal-line]")).toHaveLength(1);
    expect(e.querySelector("[data-mark]")).toBeNull(); // the bar alone
    expect(within(e as HTMLElement).getByRole("link", { name: "Example raise" }))
      .toHaveAttribute("href", "/example-raise");
  });

  it("before the minimum, and until it is confirmed: of the minimum, nothing reached", () => {
    let e = mount(SHOWN.open);
    expect(said(e)).toMatch(/\$500,000 ?(raised )?of \$1,000,000/);
    expect(fill(e)).toBe("50%");
    cleanup();
    e = mount(SHOWN.unconfirmed);
    expect(said(e)).toMatch(/\$1,100,000 ?(raised )?of \$1,000,000/);
    expect(said(e)).not.toContain("Next goal");
    expect(fill(e)).toBe("100%");
  });

  it("rounds down beside a goal it has not met", () => {
    const e = mount(raiseCard(boardRaise(), 999_999.99));
    expect(said(e)).toContain("$999,999");
    expect(said(e)).not.toMatch(/\$1,000,000 (raised )?of|100/);
  });

  it.each(
    [
      ["full", "$9,000,000", "This raise reached its maximum."],
      ["closing", "$1,100,000", "Closed. We're confirming the final total."],
      ["closed", "$3,100,000", "This raise closed with $3,100,000."],
      ["missed", "$400,000", "This raise closed under $1M. No pledge comes due."],
    ] as const,
  )("%s: the page's words, no goal, no closing date, no way to give", (state, total, words) => {
    const e = mount(SHOWN[state]);
    expect(said(e)).toContain(total);
    expect(said(e)).toContain(words);
    expect(said(e)).not.toMatch(/Closes|Next goal|Maximum:/);
    expect(e.querySelector("time")).toBeNull();
    expect(button("Donate")).toBeNull();
    expect(button("Pledge")).toBeNull();
  });

  it.each(Object.keys(SHOWN) as (keyof typeof SHOWN)[])(
    "%s: nothing of a vote, a rating or being funded",
    (state) => {
      const e = mount(SHOWN[state]);
      expect(said(e)).not.toMatch(/funded|vote|qualif|ballot|tier|rate|review/i);
      expect(e.querySelector("[data-vote-fill], [data-awarded], .funded-chip, .bar")).toBeNull();
      expect(e.querySelector(".lucide-party-popper")).toBeNull();
      expect(e.innerHTML).not.toMatch(/text-vote|bg-vote|border-vote/);
      expect(screen.queryByRole("button", { name: /rat(e|ing)|review/i })).toBeNull();
    },
  );

  it("closes on time on a page left open", async () => {
    const closesAt = NOW / 1000 + 60;
    const e = mount(raiseCard(confirmed("reached", { closesAt }), 1_100_000));
    expect(said(e)).toContain("Closes Jun 1"); // this year: no year
    expect(said(e)).not.toContain("Closes Jun 1, 2027");
    await act(() => vi.advanceTimersByTimeAsync(61_000));
    expect(said(e)).toContain("Closed. We're confirming the final total.");
    expect(button("Donate")).toBeNull();
    expect(button("Pledge")).toBeNull();
  });
});

describe("a raise's row", () => {
  it("says how far it is to the minimum, then the last goal it reached", () => {
    const cell = (card: Card) => {
      const e = mountList(card);
      const texts = [...e.querySelectorAll("[data-raise-progress]")].map(said);
      cleanup();
      expect(new Set(texts).size).toBe(1); // the column, and the end of the bar on phones
      return texts[0];
    };
    expect(cell(SHOWN.open)).toBe("50.0% of the minimum");
    expect(cell(raiseCard(boardRaise(), 999_999.99))).toBe("99.9% of the minimum");
    expect(cell(SHOWN.unconfirmed)).toBe("100.0% of the minimum");
    expect(cell(SHOWN.reached)).toBe("$1M reached");
    expect(cell(raiseCard(confirmed("reached", { topMark: 1 }), 2_900_000))).toBe("$3M reached");
    expect(cell(SHOWN.full)).toBe("$9M reached");
    expect(cell(SHOWN.closed)).toBe("$3M reached");
    expect(cell(SHOWN.missed)).toBe("40.0% of the minimum");
  });

  it("on phones Closes has its own line, with no dot left before it", () => {
    const e = mountList(SHOWN.reached);
    const closes = e.querySelector("time")!.parentElement!;
    expect(closes).toHaveClass("@max-[460px]/list:block");
    const dots = [...closes.parentElement!.querySelectorAll("[aria-hidden]")];
    expect(dots.map((d) => closes.contains(d))).toEqual([false, true]);
    expect(dots[1]).toHaveClass("@max-[460px]/list:hidden");
  });

  it("the column is called Raised where a raise is listed, and Funded elsewhere", () => {
    mountList(SHOWN.reached);
    expect(screen.getByText("Raised")).toBeInTheDocument();
    expect(screen.queryByText("Funded")).toBeNull();
    cleanup();
    const grant = raiseCard(boardRaise(), 0, { raise: undefined });
    grant.initiative = { ...grant.initiative, type: "grant" };
    mountList(grant);
    expect(screen.getByText("Funded")).toBeInTheDocument();
  });
});

describe("a raise's card", () => {
  it("offers Donate and Pledge while it is open", async () => {
    mountCard(SHOWN.reached);
    fireEvent.click(button("Pledge")!);
    expect(openPledgeRequest).toHaveBeenCalledWith("raise-1");
    fireEvent.click(button("Donate")!);
    expect(await vi.waitFor(() => screen.getByText("donate widget"))).toBeInTheDocument();
  });

  it("links to its page when there is nothing to press", () => {
    mountCard(SHOWN.full);
    expect(screen.getByRole("link", { name: /Details/ })).toHaveAttribute("href", "/example-raise");
    cleanup();
    // Neither donations nor the pledge form work right now.
    support = false;
    mountCard(SHOWN.reached, { tokensOk: false });
    expect(button("Pledge")).toBeNull();
    expect(screen.getByRole("link", { name: /Details/ })).toBeInTheDocument();
  });

  it("a donation under way when it closes keeps its panel, for no new one", async () => {
    const closesAt = NOW / 1000 + 60;
    mountCard(raiseCard(confirmed("reached", { closesAt }), 1_100_000));
    fireEvent.click(button("Donate")!);
    await vi.waitFor(() => screen.getByText("donate widget"));
    act(() => started!());
    await act(() => vi.advanceTimersByTimeAsync(61_000));
    expect(screen.getByText("donate widget, closed")).toBeInTheDocument();
  });
});

it("closest to funded: over its minimum but unconfirmed, a raise counts toward its next goal", () => {
  const other = (title: string, pct: number): Card => {
    const { raise: _, ...card } = raiseCard(boardRaise(), 0);
    return { ...card, pct, initiative: { ...card.initiative, title, id: title, type: "grant" } };
  };
  const order = (raise: Card) =>
    sortCards([raise, other("half", 50), other("most", 90), other("none", 0)], "closest")
      .map((c) => c.initiative.title);
  // $1.1M of $3M, as once it is confirmed.
  for (const at of [SHOWN.unconfirmed, SHOWN.reached, raiseCard(boardRaise(), 1_000_000)]) {
    expect(order(at)).toEqual(["most", "half", "Example raise", "none"]);
  }
  expect(order(raiseCard(boardRaise(), 950_000))[0]).toBe("Example raise");
});
