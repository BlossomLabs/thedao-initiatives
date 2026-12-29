import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ABOVE, parseRaiseBody, type RaiseBody } from "@shared/raise-body";
import { boardRaise } from "~/components/raise/fixtures";
import {
  draftMd,
  fromRaise,
  HEADING,
  pasteRaise,
  raiseFile,
  raiseOf,
  raisePayload,
  readDraft,
  tidyAmount,
} from "./raise-draft";
import InitiativeForm from "~/components/initiative-form/InitiativeForm";
import type { Draft } from "~/components/initiative-form/types";
import { emptyDraft, isEmptyDraft } from "~/components/initiative-form/useDraft";
import { reviveDraft, snapshot } from "~/components/initiative-form/useAutosave";
import { runChecks } from "~/components/initiative-form/useChecks";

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
  categories: ["opsec"],
  status: "pending" as const,
  approvedAt: null,
};
const draft = (body = BODY) => fromRaise(ROW, boardRaise(), body);
/** Its text as the parser reads it back. */
const bodyOf = (d: Draft) => parseRaiseBody(draftMd(raiseOf(d)));
const errors = (d: Draft) => runChecks(d, "edit", { categories: true }).errors;

it("a body goes through the form and comes back the same", () => {
  expect(bodyOf(draft())).toEqual(BODY);
  const { example: _, beyond: __, ...plain } = BODY;
  expect(bodyOf(draft({ ...plain, budgetNote: "" })))
    .toEqual({ ...plain, budgetNote: "" });
  expect(errors(draft())).toEqual([]);
});

it("only what can still change is sent, and the goals and closing time only when they did", () => {
  const raise = boardRaise({ draft: "Not final." });
  const was = fromRaise(ROW, raise, BODY);
  const sent = raisePayload(was, was);
  expect([sent.draft, "marks" in sent, "closesAt" in sent]).toEqual(["Not final.", false, false]);
  const marks = raiseOf(was).marks!.map((m, i) => i ? m : { ...m, amount: "$500,000" });
  const changed = raisePayload(
    { ...was, raise: { ...raiseOf(was), marks, closes: { text: "2029-01-01T10:00", at: 1 } } },
    was,
  );
  expect(changed.marks![0]).toEqual({ usd: 500_000, label: "Minimum" });
  expect(changed.closesAt).toBe(new Date("2029-01-01T10:00").getTime() / 1000);
  const approved = fromRaise({ ...ROW, status: "approved" }, raise, BODY);
  expect([raiseOf(approved).marks, "draft" in raisePayload(approved, approved)])
    .toEqual([null, false]);
  // Nothing pasted changes what is fixed.
  const pasted = pasteRaise(raiseFile(was), approved);
  expect([raiseOf(pasted).marks, raiseOf(pasted).draft]).toEqual([null, null]);
});

it("amounts are read with or without the dollar sign", () => {
  expect(tidyAmount("150000")).toBe("$150,000");
  expect(tidyAmount("1,000 to $2000")).toBe("$1,000 to $2,000");
  expect(tidyAmount("a lot")).toBe("a lot");
  expect(tidyAmount(ABOVE)).toBe(ABOVE);
});

it("what is wrong is said on its own field", () => {
  const d = draft();
  const p = raiseOf(d);
  p.budget[0].amount = "a lot";
  p.example.budget[0].amount = "$5 to $2";
  p.questions[0].answer = "";
  p.marks![1].amount = "$10";
  p.closes!.text = "2020-01-01T10:00";
  expect(errors({ ...d, categories: [] }).map((e) => [e.field, e.kind])).toEqual([
    ["categories", "missing"],
    ["marks", "content"],
    ["closes", "content"],
    ["line_0_amount", "content"],
    ["ex_0_amount", "content"],
    ["q_0_answer", "missing"],
  ]);
});

it("a heading inside an answer can't become a question of its own", () => {
  const d = draft();
  raiseOf(d).questions[0].answer = "Oil.\n\n### And more\n\nOf it.";
  expect(readDraft(raiseOf(d)).body).toBeNull();
  expect(errors(d)).toEqual([{ field: "q_0_answer", msg: HEADING, kind: "content" }]);
  raiseOf(d).questions[0].answer = "Oil.\n\n#### And more\n\nOf it.";
  expect(errors(d)).toEqual([]);
});

it("an autosaved raise comes back whole, and the empty one is no draft", () => {
  const d = pasteRaise(raiseFile(draft()), { ...emptyDraft(), asRaise: true });
  const back = reviveDraft(JSON.parse(JSON.stringify(snapshot(d))))!;
  expect(back.asRaise).toBe(true);
  expect(raiseFile(back)).toBe(raiseFile(d));
  expect(isEmptyDraft({ ...emptyDraft(), asRaise: true })).toBe(true);
});

function show() {
  const onSave = vi.fn((_: unknown, _draft: Draft) => Promise.resolve());
  render(
    <InitiativeForm
      mode="edit"
      initial={draft()}
      categories={{}}
      showTypePicker={false}
      submitLabel="Save as a new revision"
      onSubmit={onSave}
    />,
  );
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
  const sent = onSave.mock.calls[0][1];
  expect(sent.page.title).toBe("Brighter lamps");
  const body = bodyOf(sent);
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
  expect(bodyOf(onSave.mock.calls[0][1]).example).toBeUndefined();
});

const FILE = `---
title: Brighter lamps
type: raise
status: pending
summary: Lamps for
  every pier.
categories: defi
goal_note: One million first.
marks:
  1000 | Minimum
  2000 | Maximum
closes: 2029-05-01 09:30 UTC
safe: 0x1111111111111111111111111111111111111111
---

${draftMd(raiseOf(draft()))}`;

it("a whole file fills everything; the text alone leaves the lines at the top", () => {
  const d = draft();
  const old = { ...d, page: { ...d.page, title: "Old" } };
  raiseOf(old).notes.pledge = "Sign.";
  const file = pasteRaise(FILE.replace(/\n/g, "\r\n"), old);
  const p = raiseOf(file);
  expect([file.page.title, file.page.summary, file.categories, p.notes.goal, p.notes.pledge])
    .toEqual(["Brighter lamps", "Lamps for every pier.", ["defi"], "One million first.", ""]);
  expect(p.marks!.map((m) => [m.amount, m.label]))
    .toEqual([["$1,000", "Minimum"], ["$2,000", "Maximum"]]);
  expect(raisePayload(file, d).closesAt).toBe(Date.UTC(2029, 4, 1, 9, 30) / 1000);
  expect(bodyOf(file)).toEqual(BODY);
  const text = pasteRaise(draftMd(raiseOf(draft())), old);
  expect([text.page.title, raiseOf(text).notes.pledge]).toEqual(["Old", "Sign."]);
  // A new raise keeps the lines the form has no field for; an edit has them in Admin.
  expect(raiseFile(file)).not.toContain("safe:");
  expect(raiseFile(pasteRaise(FILE, { ...emptyDraft(), asRaise: true }))).toContain("safe: 0x11");
  expect(() => pasteRaise("## Summary\n\nHi", old)).toThrow("missing: Why fund this");
  expect(() => pasteRaise(FILE.replace("type: raise", "type: rfp"), old)).toThrow("another type");
});

const box = () => screen.getByLabelText(/^Your whole draft as one text/) as HTMLTextAreaElement;
const paste = (text: string) => {
  fireEvent.focus(box());
  type(box(), text);
  fireEvent.paste(box());
};

it("the box shows the raise's file, follows the fields, and fills them", async () => {
  const onSave = show();
  expect(box().value).toBe(raiseFile(draft()));
  type(field("Title"), "Lamps again");
  expect(box().value).toContain("title: Lamps again");

  paste("## Summary\n\nOnly this");
  expect(await screen.findByText(/This text fills nothing yet: missing: Why fund this/))
    .toBeVisible();
  fireEvent.blur(box());
  type(field("Title"), "Lamps once more");
  expect(box().value).toBe("## Summary\n\nOnly this");
  press("Show the fields' text");
  expect(box().value).toContain("title: Lamps once more");

  paste(FILE.replace("Every harbour needs a lamp.", "Every pier needs one."));
  expect(await screen.findByText(/4 budget lines and 1 question/)).toBeVisible();
  expect(field("Title")).toHaveValue("Brighter lamps");
  expect(field("Summary")).toHaveValue("Every pier needs one.");
  fireEvent.blur(box());
  press("Undo the paste");
  expect(field("Title")).toHaveValue("Lamps once more");
  expect(field("Summary")).toHaveValue(BODY.intro);

  paste(FILE);
  await screen.findByText(/4 budget lines and 1 question/);
  type(field("Title"), "Lamps at last");
  // Undo would take this back too.
  expect(screen.queryByRole("button", { name: "Undo the paste" })).toBeNull();
  press("Save as a new revision");
  await waitFor(() => expect(onSave).toHaveBeenCalled());
  expect(onSave.mock.calls[0][1].page.title).toBe("Lamps at last");
});

it("Raise is a type for admins only, and switching keeps what the others hold", () => {
  const form = (allowRaise: boolean) => (
    <InitiativeForm
      mode="submit"
      allowRaise={allowRaise}
      autosaveKey={null}
      categories={{}}
      submitLabel={(raise) => raise ? "Add the raise" : "Submit for review"}
      onSubmit={() => Promise.resolve()}
    />
  );
  const { unmount } = render(form(false));
  expect(screen.queryByRole("radio", { name: /^Raise/ })).toBeNull();
  unmount();
  render(form(true));
  type(field("Title"), "Lamps");
  type(field("Funding goal"), "500");
  fireEvent.click(screen.getByRole("radio", { name: /^Raise/ }));
  expect(field("Title")).toHaveValue("Lamps");
  expect(screen.getByLabelText("Goal 1, label")).toHaveValue("Minimum");
  expect(screen.queryByLabelText(/^Funding goal/)).toBeNull();
  press("Add the raise");
  expect(screen.getAllByText("Set the closing time.").length).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole("radio", { name: /^RFP/ }));
  expect(field("Funding goal")).toHaveValue("500");
});
