import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { confettiBurst } from "~/components/donate/Celebration";
import { RowFigure } from "~/components/vote/GiveList";
import VoteEffects from "./vote.effects";

vi.mock("~/components/donate/Celebration", () => ({ confettiBurst: vi.fn() }));
vi.mock("~/hooks/use-initiative", () => ({ usePrefetchInitiative: () => () => {} }));
// The hero's count-up waits to be on screen.
vi.stubGlobal(
  "IntersectionObserver",
  class {
    constructor(private cb: (e: { isIntersecting: boolean }[]) => void) {}
    observe() {
      this.cb([{ isIntersecting: true }]);
    }
    unobserve() {}
    disconnect() {}
  },
);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function show() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <VoteEffects />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}
const card = (name: string) => within(screen.getByRole("region", { name }));

it("a lock-in figure counts to its new amount, as a gap does, and reads −$0 until known", {
  timeout: 20_000,
}, async () => {
  const { rerender, container } = render(<RowFigure kind="lock" usd={undefined} name="S-Tier" />);
  const figure = () => container.querySelector("[data-figure]")!;
  expect(figure()).toHaveTextContent("−$0to lock it in");
  expect(figure()).not.toHaveAttribute("title");
  rerender(<RowFigure kind="lock" usd={12_340} name="S-Tier" />);
  // Counting up from $0 (animation frames: slow on a busy machine).
  await waitFor(() => expect(figure()).toHaveTextContent("−$13kto lock it in"), { timeout: 6000 });
  expect(figure()).toHaveAttribute("title", "Already in S-Tier, $12,340 locks it in");
  rerender(<RowFigure kind="fund" usd={37_890} name="S-Tier" />);
  await waitFor(() => expect(figure()).toHaveTextContent("−$38kto be funded"), { timeout: 6000 });
  rerender(<RowFigure kind="lock" usd={0} name="S-Tier" />);
  await waitFor(() => expect(figure()).toHaveTextContent(/^locked in$/), { timeout: 6000 });
});

it("every effect has its card and a button that plays it", () => {
  vi.useFakeTimers();
  show();
  vi.mocked(confettiBurst).mockClear();

  fireEvent.click(card("Donation confirmed").getByRole("button", { name: "Play" }));
  expect(confettiBurst).toHaveBeenLastCalledWith();

  vi.mocked(confettiBurst).mockClear();
  const glow = vi.fn();
  globalThis.addEventListener("thedao:badge-glow", glow);
  const stampIn = () =>
    card("Ballot counted").getAllByText("Counted").find((el) => el.tagName === "SPAN");
  // A ballot that already counts: the stamp, still.
  expect(stampIn()).not.toHaveClass("animate-stamp-press");
  fireEvent.click(card("Ballot counted").getByRole("button", { name: "Play" }));
  expect(stampIn()).toHaveClass("animate-stamp-press");
  // The ballot itself doesn't move.
  expect(
    card("Ballot counted").getByRole("group", { name: /./ }).querySelector(
      ".animate-tier-gold, .animate-tier-land",
    ),
  ).toBeNull();
  expect(glow).toHaveBeenCalledOnce();
  globalThis.removeEventListener("thedao:badge-glow", glow);

  fireEvent.click(card("A tier settles").getByRole("button", { name: "Play" }));
  act(() => vi.advanceTimersByTime(100));
  expect(document.querySelectorAll("[data-gold-new]")).toHaveLength(3);

  fireEvent.click(card("Live tally moves").getByRole("button", { name: "Play" }));
  expect(
    within(card("Live tally moves").getByRole("region", { name: /^S · / })).getByLabelText(
      /^Audit fund/,
    ),
  ).toBeInTheDocument();
  card("Live tally moves").getByRole("button", { name: "Play back" });

  fireEvent.click(card("The vote finishes").getByRole("button", { name: "Play" }));
  expect(screen.getByRole("region", { name: "The vote finishes" }).querySelector("[data-finished]"))
    .not.toBeNull();
  // Gold for the vote: confetti only for the donation above.
  expect(confettiBurst).not.toHaveBeenCalled();

  expect(screen.getByRole("region", { name: "A gap closes" })).toBeInTheDocument();
  expect(screen.getByRole("region", { name: "TheDAO's ring" })).toBeInTheDocument();
  expect(screen.getByRole("region", { name: "Countdown's last minutes" })).toBeInTheDocument();
});
