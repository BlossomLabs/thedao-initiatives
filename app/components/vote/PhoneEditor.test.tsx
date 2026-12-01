import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router";
import { useState } from "react";
import type { Tier } from "../../../shared/vote/ballot";
import type { Card } from "~/lib/api-types";
import TierBallot, { type BallotItem, type PhoneParts } from "./TierBallot";

// The card's bullets (#96) have their own test (BriefList.test.tsx): here none load, and
// the card shows the summary.
vi.mock("~/hooks/use-vote-briefs", () => ({
  useVoteBriefs: () => ({ isPending: false, data: {} }),
}));
import { SWIPE_PX, swipeStep } from "./PhoneCard";

vi.mock("~/hooks/use-initiative", () => ({ usePrefetchInitiative: () => () => {} }));
// What others say (reviews and comments) has its own test (OthersSay.test.tsx): here
// none load.
vi.mock("./OthersSay", async (actual) => ({
  ...(await actual<typeof import("./OthersSay")>()),
  useRating: () => undefined,
  useOthersSay: () => ({ reviews: [], comments: [], failed: false }),
}));

// A phone: every media query matches (the editor asks only for the phone's).
beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const items = ["alpha", "beta", "gamma"].map((slug) => ({ slug, title: slug.toUpperCase() }));

function Ballot(
  { start = {}, parts = {}, flags, list = items }: {
    list?: BallotItem[];
    start?: Partial<Record<string, Tier>>;
    parts?: Partial<PhoneParts>;
    flags?: ReadonlyMap<string, { tag: string; reason: string }>;
  },
) {
  const [tiers, setTiers] = useState(start);
  return (
    <MemoryRouter>
      <TierBallot
        items={list}
        tiers={tiers}
        disabled={false}
        onChange={(slug, t) =>
          setTiers((x) => {
            const next = { ...x };
            if (t) next[slug] = t;
            else delete next[slug];
            return next;
          })}
        actions={<p>Send panel</p>}
        flags={flags}
        phone={{
          head: <p>Ballot box</p>,
          round: <span>S-Tier starts settling</span>,
          roundSheet: <p>Round box</p>,
          send: { label: "Send my ballot", ready: true, summary: <p>Summary</p> },
          ...parts,
        }}
      />
    </MemoryRouter>
  );
}

it("lists the tiers, then the initiatives not ranked yet", () => {
  render(<Ballot start={{ beta: "A" }} />);
  expect(screen.getByText("Ballot box")).toBeInTheDocument();
  const a = screen.getByRole("list", { name: "A-Tier" });
  expect(within(a).getByText("BETA")).toBeInTheDocument();
  expect(screen.getByText("Nothing in S-Tier yet. Tap an initiative to place it."))
    .toBeInTheDocument();
  const rest = screen.getByRole("list", { name: "Not ranked yet" });
  expect(within(rest).getByText("ALPHA")).toBeInTheDocument();
  expect(within(rest).queryByText("BETA")).toBeNull();
});

it("places an initiative from its card and stays on it", () => {
  render(<Ballot />);
  fireEvent.click(screen.getByRole("button", { name: /ALPHA/ }));
  const card = screen.getByRole("dialog", { name: "ALPHA" });
  expect(within(card).getByText("1 of 3")).toBeInTheDocument();
  fireEvent.click(within(card).getByRole("button", { name: "S-Tier, Must fund" }));
  // Still ALPHA's card, now in S-Tier.
  expect(screen.getByRole("dialog", { name: "ALPHA" })).toBeInTheDocument();
  expect(within(card).getByRole("button", { name: "S-Tier, Must fund" }))
    .toHaveAttribute("aria-pressed", "true");
  fireEvent.click(within(card).getByRole("button", { name: "Back to the list" }));
  expect(within(screen.getByRole("list", { name: "S-Tier" })).getByText("ALPHA"))
    .toBeInTheDocument();
});

it("swipes to the next initiative in the order the list showed", () => {
  render(<Ballot />);
  fireEvent.click(screen.getByRole("button", { name: /ALPHA/ }));
  const article = screen.getByRole("heading", { name: "ALPHA" }).closest("article")!;
  fireEvent.pointerDown(article, { pointerId: 1, clientX: 300, clientY: 400 });
  fireEvent.pointerMove(article, { pointerId: 1, clientX: 280, clientY: 402 });
  fireEvent.pointerMove(article, { pointerId: 1, clientX: 180, clientY: 404 });
  fireEvent.pointerUp(article, { pointerId: 1, clientX: 180, clientY: 404 });
  expect(screen.getByRole("dialog", { name: "BETA" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Previous initiative" }));
  expect(screen.getByRole("dialog", { name: "ALPHA" })).toBeInTheDocument();
});

it("a swipe can start on the ‹ › row or the bullets; its click doesn't press the button", () => {
  render(<Ballot />);
  fireEvent.click(screen.getByRole("button", { name: /ALPHA/ }));
  const swipeFrom = (el: HTMLElement) => {
    fireEvent.pointerDown(el, { pointerId: 1, clientX: 300, clientY: 400 });
    fireEvent.pointerMove(el, { pointerId: 1, clientX: 280, clientY: 402 });
    fireEvent.pointerMove(el, { pointerId: 1, clientX: 180, clientY: 404 });
    fireEvent.pointerUp(el, { pointerId: 1, clientX: 180, clientY: 404 });
    // What the browser sends after a press and release on the same button.
    fireEvent.click(el, { detail: 1 });
  };
  const next = () => screen.getAllByRole("button", { name: "Next initiative" })[0];
  swipeFrom(next());
  // One step, the swipe's: the click that followed it didn't step again.
  expect(screen.getByRole("dialog", { name: "BETA" })).toBeInTheDocument();
  // A plain tap on › still steps.
  fireEvent.pointerDown(next(), { pointerId: 2, clientX: 300, clientY: 400 });
  fireEvent.pointerUp(next(), { pointerId: 2, clientX: 300, clientY: 400 });
  fireEvent.click(next(), { detail: 1 });
  expect(screen.getByRole("dialog", { name: "GAMMA" })).toBeInTheDocument();
  // The bullets' scroller lets the browser pan only up and down: sideways is the card's.
  const article = screen.getByRole("heading", { name: "GAMMA" }).closest("article")!;
  expect(article.querySelector(".overflow-y-auto")).toHaveClass("touch-pan-y");
});

it("throws the card out to the left, and brings the previous one back from there", () => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: !query.includes("reduced-motion"),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  render(<Ballot />);
  fireEvent.click(screen.getByRole("button", { name: /ALPHA/ }));
  const under = () => document.querySelector<HTMLElement>("[data-phone-under]")!;
  // At rest, the next card waits underneath, tilted.
  expect(under().dataset.phoneUnder).toBe("beta");
  expect(under().style.transform).toContain("rotate(4deg)");
  fireEvent.click(screen.getByRole("button", { name: "Next initiative" }));
  const article = screen.getByRole("heading", { name: "ALPHA" }).closest("article")!;
  expect(article.style.transform).toContain("rotate(-22deg)");
  // The third is already there, under the second, before the second comes up.
  expect(document.querySelector<HTMLElement>("[data-phone-after]")!.dataset.phoneAfter)
    .toBe("gamma");
  // As it flies, the one underneath straightens up.
  expect(under().style.transform).toContain("rotate(0deg)");
  act(() => vi.advanceTimersByTime(300));
  expect(screen.getByRole("dialog", { name: "BETA" })).toBeInTheDocument();
  // Underneath is always the next one; the one gone by waits off to the left.
  expect(under().dataset.phoneUnder).toBe("gamma");
  const prev = () => document.querySelector<HTMLElement>("[data-phone-prev]")!;
  expect(prev().dataset.phonePrev).toBe("alpha");
  expect(prev().style.transform).toContain("rotate(-22deg)");
  // Going back pulls it back on top, flat, and the open card sinks under it.
  fireEvent.click(screen.getByRole("button", { name: "Previous initiative" }));
  expect(prev().style.transform).toContain("rotate(0deg)");
  expect(screen.getByRole("heading", { name: "BETA" }).closest("article")!.style.transform)
    .toContain("rotate(4deg)");
  act(() => vi.advanceTimersByTime(300));
  expect(screen.getByRole("dialog", { name: "ALPHA" })).toBeInTheDocument();
  expect(under().dataset.phoneUnder).toBe("beta");
  vi.useRealTimers();
});

it("tells a swipe from a short drag, and stops at the ends", () => {
  expect(swipeStep(-SWIPE_PX, 0, 3)).toBe(1);
  expect(swipeStep(SWIPE_PX, 1, 3)).toBe(-1);
  expect(swipeStep(-SWIPE_PX + 1, 0, 3)).toBe(0);
  expect(swipeStep(SWIPE_PX, 0, 3)).toBe(0);
  expect(swipeStep(-SWIPE_PX, 2, 3)).toBe(0);
});

it("opens the send sheet, or says why it can't", () => {
  const onBlocked = vi.fn();
  const { unmount } = render(<Ballot />);
  fireEvent.click(screen.getByRole("button", { name: "Send my ballot" }));
  const sheet = screen.getByRole("dialog", { name: "Send my ballot" });
  expect(within(sheet).getByText("Summary")).toBeInTheDocument();
  expect(within(sheet).getByText("Send panel")).toBeInTheDocument();
  unmount();
  render(
    <Ballot parts={{ send: { label: "Send my ballot", ready: false }, onBlocked }} />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Send my ballot" }));
  expect(onBlocked).toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("opens the round box from the deadline", () => {
  render(<Ballot />);
  fireEvent.click(screen.getByRole("button", { name: "S-Tier starts settling" }));
  expect(within(screen.getByRole("dialog", { name: "Where the round is" })).getByText("Round box"))
    .toBeInTheDocument();
});

it("a withdrawn initiative is marked Withdrawn, and its card can't place it", () => {
  render(
    <MemoryRouter>
      <TierBallot
        items={items}
        tiers={{}}
        disabled={false}
        withdrawn={new Set(["beta"])}
        onChange={vi.fn()}
        phone={{
          head: <p>Ballot box</p>,
          round: <span>S-Tier starts settling</span>,
          roundSheet: <p>Round box</p>,
          send: { label: "Send my ballot", ready: true, summary: <p>Summary</p> },
        }}
      />
    </MemoryRouter>,
  );
  const row = screen.getByRole("button", { name: /BETA/ });
  expect(row).toHaveTextContent("Withdrawn");
  fireEvent.click(row);
  const card = screen.getByRole("dialog", { name: "BETA" });
  expect(card).toHaveTextContent("Withdrawn from the vote: it can't be ranked.");
  expect(within(card).getByRole("button", { name: "S-Tier, Must fund" })).toBeDisabled();
});

it("a row an affiliation rule blames says why under its ask, in red (#144)", () => {
  const reason = "Affiliated with colibri: over half of S-Tier";
  render(
    <Ballot
      start={{ alpha: "S", beta: "S" }}
      flags={new Map([["beta", { tag: "colibri", reason }]])}
    />,
  );
  const s = within(screen.getByRole("list", { name: "S-Tier" }));
  const beta = s.getByRole("button", { name: /BETA/ });
  expect(beta).toHaveTextContent(reason);
  expect(beta.className).toContain("border-dao-red-pale/70");
  expect(s.getByRole("button", { name: /ALPHA/ })).not.toHaveTextContent(reason);
});

it("a video plays on the top card only, and a drag on it doesn't swipe the card", () => {
  const list = items.map((i) => ({
    ...i,
    card: {
      initiative: {
        title: i.title,
        summary: "",
        categories: [],
        goalUsd: 1,
        videos: [{
          label: "720p MP4",
          cid: "bafybeia4e22smdnjxaspzd2i6ef6p4dv5yx7eq6i6yz6b2fkibyloj3pee",
        }],
      },
      logos: [],
    } as unknown as Card,
  }));
  render(<Ballot list={list} />);
  fireEvent.click(screen.getByRole("button", { name: /ALPHA/ }));
  const drag = (el: HTMLElement) => {
    fireEvent.pointerDown(el, { pointerId: 1, clientX: 300, clientY: 400 });
    fireEvent.pointerMove(el, { pointerId: 1, clientX: 280, clientY: 402 });
    fireEvent.pointerMove(el, { pointerId: 1, clientX: 180, clientY: 404 });
    fireEvent.pointerUp(el, { pointerId: 1, clientX: 180, clientY: 404 });
  };
  const videos = () =>
    [...document.querySelectorAll("video")].map((v) => v.getAttribute("aria-label"));
  expect(videos()).toEqual(["Video: ALPHA"]);
  drag(screen.getByLabelText("Video: ALPHA"));
  expect(screen.getByRole("dialog", { name: "ALPHA" })).toBeInTheDocument();
  drag(screen.getByRole("heading", { name: "ALPHA" }));
  expect(screen.getByRole("dialog", { name: "BETA" })).toBeInTheDocument();
  expect(videos()).toEqual(["Video: BETA"]);
});
