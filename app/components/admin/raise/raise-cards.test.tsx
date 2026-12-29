import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { api, ApiError } from "~/lib/api";
import type { AdminInitiativePage } from "~/lib/api-types";
import { localInput } from "~/lib/local-input";
import { ON_BALLOT_ADDRESS } from "@shared/vote/ballot-facts";
import AddressCard from "./AddressCard";
import PreviewCard, { newPassword } from "./PreviewCard";
import RaiseCard from "./RaiseCard";
import { CLOSES, pageRaise, raisePage } from "./fixtures";

vi.mock("~/context/session", () => ({
  useSession: () => ({ session: { address: "0x1", isAdmin: true }, signIn: vi.fn() }),
  sessionKey: () => "admin",
}));
vi.mock("~/lib/api", async (original) => ({
  ...await original<typeof import("~/lib/api")>(),
  api: vi.fn(),
}));

const sent = () => vi.mocked(api).mock.calls.map(([path, o]) => [o?.method, path, o?.json]);
const base = "/api/admin/initiatives/1";
let client: QueryClient;
let refreshed: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.mocked(api).mockReset().mockResolvedValue({} as never);
  vi.stubGlobal("confirm", vi.fn(() => true));
  client = new QueryClient();
  refreshed = vi.fn();
  client.invalidateQueries = refreshed as never;
});
const show = (card: React.ReactNode) =>
  render(<QueryClientProvider client={client}>{card}</QueryClientProvider>);
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const text = () => document.body.textContent;

it("a password: 20 characters from the browser's random source, none that look alike", () => {
  const random = vi.spyOn(crypto, "getRandomValues");
  const many = Array.from({ length: 300 }, newPassword);
  expect(random).toHaveBeenCalled();
  random.mockRestore();
  expect(new Set(many).size).toBe(300);
  for (const p of many) expect(p).toMatch(/^[A-HJKMNP-Za-hjkmnp-z2-9]{20}$/);
  // Every character comes up: 6,000 draws of 54.
  expect(new Set(many.join("")).size).toBe(54);
});

it("a new password shows only once it is saved, with Copy, and is gone with the card", async () => {
  const writeText = vi.fn(() => Promise.resolve());
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  const page = raisePage({}, { status: "pending" }, {
    previewPassword: { set: true, setAt: CLOSES - 9e6 },
  });
  let save: (v: unknown) => void = () => {};
  vi.mocked(api).mockImplementation(() => new Promise((r) => (save = r)) as never);
  const view = show(<PreviewCard page={page} />);
  expect(text()).toContain("before it is approved. Last changed ");
  expect(text()).toContain("Saving replaces every password there was");
  click("Make a new password");
  await waitFor(() => expect(sent()).toHaveLength(1));
  const [method, path, json] = sent()[0];
  const { password } = json as { password: string };
  expect([method, path]).toEqual(["PUT", `${base}/preview-password`]);
  expect(password).toMatch(/^[A-Za-z2-9]{20}$/);
  expect(text()).not.toContain(password);
  save({ set: true });
  expect(await screen.findByText(password)).toBeInTheDocument();
  expect(text()).toContain("Shown once");
  click("Copy");
  expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
  expect(writeText).toHaveBeenCalledWith(password);
  view.unmount();
  show(<PreviewCard page={page} />);
  expect(text()).not.toContain(password);
});

it("a password of the admin's own: 8 characters or more, sent without the spaces around it", async () => {
  show(
    <PreviewCard
      page={raisePage({}, { status: "pending" }, { previewPassword: { set: false, setAt: null } })}
    />,
  );
  const field = screen.getByLabelText("Your own passwords");
  const save = screen.getByRole("button", { name: "Save this password" });
  fireEvent.change(field, { target: { value: "  7-chars  " } });
  expect(save).toBeDisabled();
  fireEvent.submit(field);
  expect(sent()).toEqual([]);
  vi.mocked(api).mockRejectedValueOnce(new ApiError(409, "Not now."));
  fireEvent.change(field, { target: { value: " a-lamp-for-a-test " } });
  fireEvent.click(save);
  // Refused: what was typed stays, to try again.
  expect(await screen.findByRole("alert")).toHaveTextContent("Not now.");
  expect(field).toHaveValue(" a-lamp-for-a-test ");
  fireEvent.click(save);
  expect(await screen.findByText("a-lamp-for-a-test")).toBeInTheDocument();
  expect(field).toHaveValue("");
  expect(sent().at(-1)).toEqual([
    "PUT",
    `${base}/preview-password`,
    { password: "a-lamp-for-a-test" },
  ]);
});

it("several passwords, a | between them, each long enough", async () => {
  show(
    <PreviewCard
      page={raisePage({}, { status: "pending" }, { previewPassword: { set: true, setAt: 5 } })}
    />,
  );
  const field = screen.getByLabelText("Your own passwords");
  fireEvent.change(field, { target: { value: "a-lamp-for-a-test | short" } });
  expect(screen.getByRole("button", { name: "Save these passwords" })).toBeDisabled();
  fireEvent.change(field, { target: { value: "a-lamp-for-a-test | dock/lmp |" } });
  fireEvent.click(screen.getByRole("button", { name: "Save these passwords" }));
  expect(await screen.findByText("a-lamp-for-a-test | dock/lmp")).toBeInTheDocument();
  expect(sent().at(-1)).toEqual([
    "PUT",
    `${base}/preview-password`,
    { password: "a-lamp-for-a-test | dock/lmp" },
  ]);
});

it("a password that wasn't saved is never shown", async () => {
  vi.mocked(api).mockRejectedValue(new ApiError(409, "Not now."));
  show(
    <PreviewCard
      page={raisePage({}, { status: "pending" }, { previewPassword: { set: false, setAt: null } })}
    />,
  );
  expect(text()).toContain("No password yet");
  click("Make a password");
  expect(await screen.findByRole("alert")).toHaveTextContent("Not now.");
  expect(text()).not.toContain((sent()[0][2] as { password: string }).password);
});

it("the address: saved, with what happens to the old one, or why it was refused", async () => {
  show(<AddressCard page={raisePage()} />);
  const field = screen.getByLabelText("Page address");
  expect(field).toHaveValue("example-raise");
  expect(text()).toContain("initiatives.thedao.fund/");
  expect(text()).toContain("The old address then leads to the new one.");
  const save = screen.getByRole("button", { name: "Save address" });
  expect(save).toBeDisabled();
  fireEvent.change(field, { target: { value: "Lamps!" } });
  expect(save).toBeDisabled();
  expect(text()).toMatch(/small letters/);
  fireEvent.change(field, { target: { value: "lamps" } });
  vi.mocked(api).mockRejectedValueOnce(
    new ApiError(409, "Another initiative has or had this address."),
  );
  fireEvent.click(save);
  expect(await screen.findByRole("alert")).toHaveTextContent("Another initiative has or had");
  fireEvent.click(save);
  await waitFor(() => expect(refreshed).toHaveBeenCalled());
  expect(sent().at(-1)).toEqual(["PUT", `${base}/slug`, { slug: "lamps" }]);
});

it("the address: fixed on the ballot, and one under /initiative/ can move to the root", () => {
  show(<AddressCard page={raisePage({}, {}, { onBallot: true })} />);
  expect(screen.getByLabelText("Page address")).toBeDisabled();
  expect(screen.getByRole("button", { name: "Save address" })).toBeDisabled();
  expect(text()).toContain(ON_BALLOT_ADDRESS);
  cleanup();
  show(<AddressCard page={raisePage({}, { type: "grant", rootPath: undefined })} />);
  expect(text()).toContain("Now at /initiative/example-raise");
  expect(screen.getByRole("button", { name: "Save address" })).toBeEnabled();
});

it("the closing time: entered in the admin's zone, UTC with its year beside it", async () => {
  show(<RaiseCard page={raisePage()} />);
  const field = screen.getByLabelText(/^Closes \(your time, /);
  expect(field).toHaveValue(localInput(CLOSES));
  expect(text()).toContain("Mar 20, 2028, 18:00 UTC");
  const save = screen.getByRole("button", { name: "Save closing time" });
  expect(save).toBeDisabled();
  fireEvent.change(field, { target: { value: "2020-01-01T10:00" } });
  expect(save).toBeDisabled();
  expect(text()).toContain("in the future");
  const later = CLOSES + 2 * 86_400;
  fireEvent.change(field, { target: { value: localInput(later) } });
  expect(text()).toContain("Mar 22, 2028, 18:00 UTC");
  fireEvent.click(save);
  await waitFor(() => expect(refreshed).toHaveBeenCalled());
  expect(sent()).toEqual([["PATCH", `${base}/raise`, { closesAt: later }]]);
});

it("the goals: edited while pending, only read after", async () => {
  show(<RaiseCard page={raisePage({}, { status: "pending" })} />);
  expect(screen.queryByRole("button", { name: /Confirm|Close the raise/ })).toBeNull();
  const save = screen.getByRole("button", { name: "Save goals" });
  expect(save).toBeDisabled();
  fireEvent.change(screen.getByLabelText("Goal 2, amount"), { target: { value: "$500,000" } });
  expect(text()).toContain("Each mark must be higher than the one before.");
  expect(save).toBeDisabled();
  click("Remove goal 2");
  fireEvent.change(screen.getByLabelText("Goal 1, label"), { target: { value: " First light " } });
  click("Add a goal");
  fireEvent.change(screen.getByLabelText("Goal 3, amount"), { target: { value: "9500000" } });
  fireEvent.change(screen.getByLabelText("Goal 3, label"), { target: { value: "Top" } });
  fireEvent.click(save);
  await waitFor(() => expect(refreshed).toHaveBeenCalled());
  expect(sent()).toEqual([["PATCH", `${base}/raise`, {
    marks: [
      { usd: 1_000_000, label: "First light" },
      { usd: 9_000_000, label: "Maximum" },
      { usd: 9_500_000, label: "Top" },
    ],
  }]]);
  cleanup();
  show(<RaiseCard page={raisePage()} />);
  expect(screen.queryByLabelText("Goal 1, amount")).toBeNull();
  expect(text()).toContain("Our target$3,000,000");
});

const DOUBLES = [
  {
    id: "d1",
    kind: "donation" as const,
    txHash: "0xab",
    amountUsd: 200_000,
    companies: ["Harbour Bank"],
  },
  { id: "p1", kind: "pending" as const, txHash: "0xcd", amountUsd: 0, companies: [] },
  {
    id: "u1",
    kind: "unexplained" as const,
    symbol: "ETH",
    amount: 300,
    amountUsd: 600_000,
    companies: [],
  },
];

it("confirming the minimum: the total and its parts first, then asked once more", async () => {
  show(<RaiseCard page={raisePage()} />);
  expect(text()).toContain("$1,100,000 in total: $900,000 pledged and $200,000 donated.");
  expect(text()).toContain("It can't be undone.");
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByRole("button", { name: "Close the raise" })).toBeNull();
  vi.mocked(confirm).mockReturnValueOnce(false);
  click("Confirm $1M was reached");
  expect(sent()).toEqual([]);
  expect(vi.mocked(confirm).mock.calls[0][0]).toBe(
    "Confirm that the raise reached $1,000,000, with $1,100,000 in total? It can't be undone.",
  );
  click("Confirm $1M was reached");
  await waitFor(() => expect(refreshed).toHaveBeenCalled());
  expect(sent()).toEqual([
    ["POST", `${base}/raise/confirm-minimum`, { totalUsd: 1_100_000.75, seen: [] }],
  ]);
});

it("money that may count twice: said in words, ticked off, repeated, and sent along", async () => {
  const view = show(<RaiseCard page={raisePage({}, {}, { possibleDoubles: DOUBLES })} />);
  const said = [
    "A $200,000 donation may be the pledge of Harbour Bank, already paid. If it is, it is counted twice: mark that pledge as received.",
    "A donation is still being checked. If it is a pledge being paid, it is counted twice.",
    "The Safe has $600,000 (300 ETH) more than the recorded donations. If that is a pledge being paid, it is counted twice.",
  ];
  for (const s of said) expect(text()).toContain(s);
  const button = () => screen.getByRole("button", { name: "Confirm $1M was reached" });
  expect(button()).toBeDisabled();
  fireEvent.click(
    screen.getByRole("checkbox", { name: "I checked this: nothing is counted twice." }),
  );
  fireEvent.click(button());
  for (const s of said) expect(vi.mocked(confirm).mock.calls[0][0]).toContain(s);
  await waitFor(() => expect(sent()).toHaveLength(1));
  expect(sent()[0][2]).toEqual({ totalUsd: 1_100_000.75, seen: ["d1", "p1", "u1"] });
  // Another list is not the one that was ticked off.
  await waitFor(() => expect(button()).toBeEnabled());
  view.rerender(
    <QueryClientProvider client={client}>
      <RaiseCard
        page={raisePage({}, {}, { possibleDoubles: [{ ...DOUBLES[2], id: "u2", amount: 301 }] })}
      />
    </QueryClientProvider>,
  );
  expect(button()).toBeDisabled();
  expect(screen.getByRole("checkbox")).not.toBeChecked();
});

it("no Confirm under the minimum or once confirmed; no Close while it is open", () => {
  const under = { summary: { ...raisePage().summary, total: 999_999.99 } };
  show(<RaiseCard page={raisePage({}, {}, under)} />);
  expect(screen.queryByRole("button", { name: /^Confirm|Close the raise/ })).toBeNull();
  cleanup();
  show(<RaiseCard page={raisePage({ minimumReachedAt: 5, topMark: 0, state: "reached" })} />);
  expect(screen.queryByRole("button", { name: /^Confirm|Close the raise/ })).toBeNull();
  expect(text()).toContain("Minimum confirmed");
});

it("closing under the minimum says the pledges go, asks once more, and sends what was shown", async () => {
  const summary = { ...raisePage().summary, total: 420_000, pledged: 300_000, donated: 120_000 };
  const page: AdminInitiativePage = raisePage({ state: "closing" }, {}, { summary });
  show(<RaiseCard page={page} />);
  expect(text()).toContain("under its $1,000,000 minimum");
  expect(text()).toContain("withdraws every open pledge");
  vi.mocked(confirm).mockReturnValueOnce(false);
  click("Close the raise");
  expect(sent()).toEqual([]);
  expect(vi.mocked(confirm).mock.calls[0][0]).toMatch(/\$420,000.*withdraw/s);
  vi.mocked(api).mockRejectedValueOnce(
    new ApiError(409, "The total changed. Look at it, then try again.", { totalUsd: 430_000 }),
  );
  click("Close the raise");
  expect(await screen.findByRole("alert")).toHaveTextContent("The total changed.");
  expect(refreshed).toHaveBeenCalled(); // the new total comes in before a second try
  expect(sent()).toEqual([
    ["POST", `${base}/raise/close`, { totalUsd: 420_000, reached: false, seen: [] }],
  ]);
});

it("closing: reached by the total or by an earlier confirmation; nothing once it is final", async () => {
  show(<RaiseCard page={raisePage({ state: "closing" })} />);
  expect(text()).toContain("It reached its minimum");
  expect(screen.queryByRole("button", { name: /^Confirm/ })).toBeNull();
  click("Close the raise");
  await waitFor(() => expect(sent()).toHaveLength(1));
  expect(sent()[0][2]).toEqual({ totalUsd: 1_100_000.75, reached: true, seen: [] });
  cleanup();
  const summary = { ...raisePage().summary, total: 950_000 };
  show(
    <RaiseCard
      page={raisePage({ state: "closing", minimumReachedAt: 5, topMark: 0 }, {}, { summary })}
    />,
  );
  click("Close the raise");
  await waitFor(() => expect(sent()).toHaveLength(2));
  expect(sent()[1][2]).toEqual({ totalUsd: 950_000, reached: true, seen: [] });
  cleanup();
  const final = { at: CLOSES + 60, totalUsd: 950_000, reached: false };
  show(<RaiseCard page={raisePage({ ...pageRaise(), state: "missed", final })} />);
  expect(screen.queryAllByRole("button")).toEqual([]);
  expect(text()).toContain("Closed for good with $950,000, under its minimum.");
});
