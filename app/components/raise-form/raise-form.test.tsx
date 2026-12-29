import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ABOVE, parseRaiseBody, type RaiseBody } from "@shared/raise-body";
import { boardRaise } from "~/components/raise/fixtures";
import {
  checkRaise,
  draftMd,
  fromRaise,
  HEADING,
  pasteDraft,
  type RaisePayload,
  raisePayload,
  readDraft,
  tidyAmount,
} from "./raise-draft";
import RaiseForm from "./RaiseForm";

const line = { each: false, intro: "", tags: [], items: [] };
const BODY: RaiseBody = {
  intro: "Every harbour needs a lamp.",
  why: "- **Winter is close.**",
  budget: [
    {
      ...line,
      name: "Harbour crews",
      minUsd: 40_000,
      maxUsd: 300_000,
      each: true,
      intro: "Three crews.",
      tags: [{ name: "North Pier" }, { name: "lamp.js" }],
      items: [{ title: "Mend storm damage", text: "By morning.", tags: [{ name: "Blue Gull" }] }],
    },
    { ...line, name: "Spare parts", minUsd: 5000, maxUsd: 5000 },
  ],
  beyond: [{ title: "Lamp oil", text: "For later." }],
  example: {
    usd: 6_000_000,
    note: "A guess.",
    budget: [{ ...line, name: "Lamp school", minUsd: 1000, maxUsd: 1000 }],
  },
  budgetNote: "Ladders are shared.",
  how: "1. Order the lamps.",
  questions: [{ question: "Why new lamps?", answer: "The old ones burn oil." }],
};
const ROW = {
  title: "Example raise",
  summary: "New lamps.",
  status: "pending",
  approvedAt: null,
} as const;
const draft = (body = BODY) => fromRaise(ROW, boardRaise(), body);

it("a body goes through the form and comes back the same", () => {
  expect(parseRaiseBody(draftMd(draft()))).toEqual(BODY);
  const { example: _, beyond: __, ...plain } = BODY;
  expect(parseRaiseBody(draftMd(draft({ ...plain, budgetNote: "" }))))
    .toEqual({ ...plain, budgetNote: "" });
  expect(checkRaise(draft(), true).errors).toEqual([]);
});

it("the banner is edited while pending, and left alone once approved", () => {
  const raise = boardRaise({ draft: "Not final." });
  expect(raisePayload(fromRaise(ROW, raise, BODY)).draft).toBe("Not final.");
  const approved = fromRaise({ ...ROW, status: "approved" }, { ...raise, draft: "" }, BODY);
  expect("draft" in raisePayload(approved)).toBe(false);
});

it("amounts are read with or without the dollar sign", () => {
  expect(tidyAmount("150000")).toBe("$150,000");
  expect(tidyAmount("1,000 to $2000")).toBe("$1,000 to $2,000");
  expect(tidyAmount("a lot")).toBe("a lot");
  expect(tidyAmount(ABOVE)).toBe(ABOVE);
});

it("what is wrong is said on its own field", () => {
  const d = draft();
  d.budget[0].amount = "a lot";
  d.example.budget[0].amount = "$5 to $2";
  d.questions[0].answer = "";
  const fields = (submitted: boolean) => checkRaise(d, submitted).errors.map((e) => e.field);
  expect(fields(false)).toEqual(["line_0_amount", "ex_0_amount"]);
  expect(fields(true)).toEqual(["line_0_amount", "ex_0_amount", "q_0_answer"]);
  expect(checkRaise(d, false).body).toBeNull();
});

it("a heading inside an answer can't become a question of its own", () => {
  const d = draft();
  d.questions[0].answer = "Oil.\n\n### And more\n\nOf it.";
  expect(readDraft(d).body).toBeNull();
  expect(checkRaise(d, false).errors).toEqual([
    { field: "q_0_answer", msg: HEADING, kind: "content" },
  ]);
  d.questions[0].answer = "Oil.\n\n#### And more\n\nOf it.";
  expect(checkRaise(d, false).errors).toEqual([]);
});

function show() {
  const onSave = vi.fn((_: RaisePayload) => Promise.resolve());
  render(<RaiseForm r={ROW} raise={boardRaise()} body={BODY} onSave={onSave} />);
  return onSave;
}
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const field = (label: string, i = 0) => screen.getAllByLabelText(new RegExp(`^${label}`))[i];
const type = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });

it("adds, moves and removes lines and questions, and saves them", async () => {
  const onSave = show();
  type(field("Title"), "Brighter lamps");
  press("Add question");
  type(field("Question", 1), "Who feeds the cat?");
  type(field("Answer", 1), "The night keeper.");
  press("Move Question 2 up");
  fireEvent.click(screen.getAllByRole("button", { name: "Remove Line 2" })[0]);
  press("Save as a new revision");
  await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
  const sent = onSave.mock.calls[0][0];
  expect(sent.title).toBe("Brighter lamps");
  const body = parseRaiseBody(sent.body);
  expect(body.budget.map((l) => l.name)).toEqual(["Harbour crews"]);
  expect(body.questions.map((q) => q.question)).toEqual(["Who feeds the cat?", "Why new lamps?"]);
});

it("saves nothing while something is missing, and says why a save failed", async () => {
  const onSave = show();
  type(field("Title"), "");
  press("Save as a new revision");
  expect(onSave).not.toHaveBeenCalled();
  expect(screen.getAllByText("Add a title.").length).toBeGreaterThan(0);
  type(field("Title"), "Lamps");
  onSave.mockRejectedValueOnce(new Error("Someone else changed this text."));
  press("Save as a new revision");
  expect(await screen.findByRole("alert")).toHaveTextContent("Someone else changed this text.");
  expect(field("Title")).toHaveValue("Lamps");
});

it("the preview is the page's own text, and going back keeps the draft", () => {
  show();
  type(field("Summary"), "Every pier needs a lamp.");
  press("Preview");
  expect(screen.getByRole("heading", { name: "If we raise $6M (hypothetical)" })).toBeVisible();
  expect(within(document.body).getByText("Every pier needs a lamp.", { selector: "p" }))
    .toBeVisible();
  press("Back to editing");
  expect(field("Summary")).toHaveValue("Every pier needs a lamp.");
});

it("the example can be taken out", async () => {
  const onSave = show();
  press("Remove the example");
  press("Save as a new revision");
  await waitFor(() => expect(onSave).toHaveBeenCalled());
  expect(parseRaiseBody(onSave.mock.calls[0][0].body).example).toBeUndefined();
});

const FILE = `---
title: Brighter lamps
type: raise
status: pending
summary: Lamps for
  every pier.
goal_note: One million first.
marks:
  1000 | Minimum
---

${draftMd(draft())}`;

it("a whole file fills everything; the text alone leaves the title and the notes", () => {
  const old = { ...draft(), title: "Old", notes: { ...draft().notes, pledge: "Sign." } };
  const file = pasteDraft(FILE.replace(/\n/g, "\r\n"), old);
  expect([file.title, file.summary, file.notes.goal, file.notes.pledge])
    .toEqual(["Brighter lamps", "Lamps for every pier.", "One million first.", ""]);
  expect(parseRaiseBody(draftMd(file))).toEqual(BODY);
  const text = pasteDraft(draftMd(draft()), old);
  expect([text.title, text.notes.pledge]).toEqual(["Old", "Sign."]);
  // An approved raise's banner isn't here to change.
  expect(pasteDraft(FILE, { ...old, draft: null }).draft).toBeNull();
  expect(() => pasteDraft("## Summary\n\nHi", old)).toThrow("missing: Why fund this");
  expect(() => pasteDraft(FILE.replace("type: raise", "type: rfp"), old)).toThrow("another type");
});

it("pasting fills the fields, a bad text changes none, and undo puts them back", async () => {
  const onSave = show();
  const box = screen.getByLabelText(/^The whole text/);
  type(box, "## Summary\n\nOnly this");
  expect(screen.getByText(/Nothing was filled in: missing: Why fund this/)).toBeVisible();
  expect(field("Title")).toHaveValue(ROW.title);
  type(box, FILE.replace("Every harbour needs a lamp.", "Every pier needs one."));
  expect(screen.getByText(/Filled in: 4 budget lines and 1 question/)).toBeVisible();
  expect(field("Title")).toHaveValue("Brighter lamps");
  expect(field("Summary")).toHaveValue("Every pier needs one.");
  expect(onSave).not.toHaveBeenCalled();
  press("Undo");
  expect(field("Title")).toHaveValue(ROW.title);
  expect(field("Summary")).toHaveValue(BODY.intro);
  type(box, FILE);
  press("Save as a new revision");
  await waitFor(() => expect(onSave).toHaveBeenCalled());
  expect(onSave.mock.calls[0][0].title).toBe("Brighter lamps");
});
