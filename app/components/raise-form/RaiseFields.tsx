/** The form's questions for a raise, in place of the page facts, sections and milestones. */
import { RAISE_HEADINGS } from "@shared/raise-body";
import CategoryField from "~/components/initiative-form/CategoryField";
import { domId, FieldMsg } from "~/components/initiative-form/findings";
import FormField from "~/components/initiative-form/FormField";
import FormGroup from "~/components/initiative-form/FormGroup";
import type { Draft } from "~/components/initiative-form/types";
import type { DraftActions } from "~/components/initiative-form/useDraft";
import { Button } from "~/components/ui/Button";
import { Input, Textarea } from "~/components/ui/Field";
import { clock, dt, zoneName } from "~/lib/format";
import { AddMark, MarkRows } from "./MarkRows";
import { closesAtOf, emptyLine, raiseOf, type RaisePart } from "./raise-draft";
import { LineRows, QuestionRows } from "./Rows";

const NOTES: [keyof RaisePart["notes"], string, string][] = [
  ["goal", "Progress box", "until the minimum is reached"],
  ["goalReached", "Progress box", "after that, until the last goal before the maximum"],
  ["pledge", "Pledge card", "until the minimum is reached"],
  ["pledgeReached", "Pledge card", "after that"],
  ["donate", "Donate card", "until the minimum is reached"],
  ["donateReached", "Donate card", "after that"],
];

export default function RaiseFields(
  { draft, actions }: { draft: Draft; actions: DraftActions },
) {
  const p = raiseOf(draft);
  const { page } = draft;
  const set = actions.setRaise;
  const setExample = (patch: Partial<RaisePart["example"]>) =>
    set({ example: { ...p.example, ...patch } });
  const closesAt = p.closes && closesAtOf(p.closes);

  const area = (
    field: "intro" | "why" | "how",
    rows: number,
  ) => (
    <FormField field={field} label={RAISE_HEADINGS[field]} required className="mt-7 first:mt-5">
      <Textarea
        className="[field-sizing:content]"
        rows={rows}
        value={p[field]}
        onChange={(e) => set({ [field]: e.target.value })}
      />
    </FormField>
  );

  return (
    <>
      <FormGroup title="The page fields">
        The title and the short summary, which is the text on the board card.
      </FormGroup>
      <FormField field="title" label="Title" required>
        <Input value={page.title} onChange={(e) => actions.setPage("title", e.target.value)} />
      </FormField>
      <FormField field="summary" label="Short summary" required>
        <Textarea
          className="[field-sizing:content]"
          rows={3}
          value={page.summary}
          onChange={(e) => actions.setPage("summary", e.target.value)}
        />
      </FormField>
      <CategoryField draft={draft} actions={actions} />
      {p.marks && (
        <div className="mt-[18px]" id={domId("marks")} data-field="marks">
          <span className="label">
            Goals (USD), from the minimum to the maximum *
            <span className="hint">They are fixed once the raise is approved.</span>
          </span>
          <MarkRows rows={p.marks} onChange={(marks) => set({ marks })} />
          <FieldMsg field="marks" />
          <AddMark rows={p.marks} onChange={(marks) => set({ marks })} className="mt-3" />
        </div>
      )}
      {p.closes && (
        <FormField
          field="closes"
          label={`Closes (your time, ${zoneName(closesAt ?? Date.now() / 1000)})`}
          required
          hint={closesAt === null
            ? undefined
            : `${dt(closesAt, true)}, ${clock(closesAt, true)} UTC`}
        >
          <Input
            type="datetime-local"
            className="max-w-[260px] [color-scheme:dark]"
            value={p.closes.text}
            onChange={(e) => set({ closes: { ...p.closes!, text: e.target.value } })}
          />
        </FormField>
      )}
      {p.draft !== null && (
        <FormField
          field="draft"
          label="Draft banner"
          hint="Shown at the top of the page while the text isn't final. Empty for none."
        >
          <Textarea
            className="[field-sizing:content]"
            rows={2}
            value={p.draft}
            onChange={(e) => set({ draft: e.target.value })}
          />
        </FormField>
      )}

      <FormGroup title="The text">Bold, links and lists are welcome inside a field.</FormGroup>
      {area("intro", 6)}
      {area("why", 12)}

      <FormGroup title={RAISE_HEADINGS.budget}>
        The budget at the minimum: a row per line, with its total on the right.
      </FormGroup>
      <LineRows
        rows={p.budget}
        onChange={(budget) => set({ budget })}
        p="line"
        field="budget"
        above
      />
      <FormField field="budget_note" label="Note under the table">
        <Textarea
          className="[field-sizing:content]"
          rows={2}
          value={p.budgetNote}
          onChange={(e) => set({ budgetNote: e.target.value })}
        />
      </FormField>

      <FormGroup title="Example of a larger total">
        Optional. A second table, titled as illustrative, with a * after each amount. A line named
        "All of the above" gets no *.
      </FormGroup>
      {p.example.on
        ? (
          <>
            <FormField field="ex_usd" label="Total (USD)" required>
              <Input
                className="mono max-w-[220px] text-[14px]"
                placeholder="$6,000,000"
                value={p.example.usd}
                onChange={(e) => setExample({ usd: e.target.value })}
              />
            </FormField>
            <LineRows
              rows={p.example.budget}
              onChange={(budget) => setExample({ budget })}
              p="ex"
              field="example"
            />
            <FormField
              field="ex_note"
              label="Note under the table"
              hint="The page puts a * before it."
            >
              <Textarea
                className="[field-sizing:content]"
                rows={3}
                value={p.example.note}
                onChange={(e) => setExample({ note: e.target.value })}
              />
            </FormField>
            <Button
              variant="ghost"
              sm
              className="mt-3 self-start"
              onClick={() => setExample({ on: false })}
            >
              Remove the example
            </Button>
          </>
        )
        : (
          <Button
            variant="ghost"
            sm
            className="mt-3 self-start"
            onClick={() =>
              setExample({
                on: true,
                budget: p.example.budget.length ? p.example.budget : [emptyLine()],
              })}
          >
            Add an example
          </Button>
        )}

      <FormGroup title="After the budget">A numbered list becomes numbered steps.</FormGroup>
      {area("how", 10)}

      <FormGroup title={RAISE_HEADINGS.questions}>Each question opens on its answer.</FormGroup>
      <QuestionRows rows={p.questions} onChange={(questions) => set({ questions })} />

      <FormGroup title="Notes on the cards">
        One or two sentences each. Empty for none. They are not part of the revision history. In the
        progress box the first sentence is bold, or what you put in **asterisks**.
      </FormGroup>
      {NOTES.map(([key, label, when]) => (
        <FormField
          key={key}
          field={`note_${key}`}
          label={`${label}, ${when}`}
        >
          <Input
            value={p.notes[key]}
            onChange={(e) => set({ notes: { ...p.notes, [key]: e.target.value } })}
          />
        </FormField>
      ))}
    </>
  );
}
