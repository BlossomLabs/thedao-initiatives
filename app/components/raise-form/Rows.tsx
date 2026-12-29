import { useRef } from "react";
import { ABOVE } from "@shared/raise-body";
import {
  domId,
  edgeClass,
  FieldMsg,
  focusField,
  useFinding,
} from "~/components/initiative-form/findings";
import FormField from "~/components/initiative-form/FormField";
import { Button } from "~/components/ui/Button";
import { Input, Textarea } from "~/components/ui/Field";
import { emptyLine, emptyQuestion, type LineRow, type QuestionRow } from "./raise-draft";

/** A list of cards to add to, take from and reorder. */
function Rows<T extends { id: string }>(
  { rows, onChange, make, field, first, label, add, children }: {
    rows: T[];
    onChange: (rows: T[]) => void;
    make: () => T;
    /** The list's own field, for what is wrong with it as a whole. */
    field: string;
    /** The field to type in once row `i` is added. */
    first: (i: number) => string;
    /** "Line 1", "Question 1". */
    label: string;
    add: string;
    children: (row: T, i: number, set: (patch: Partial<T>) => void) => React.ReactNode;
  },
) {
  const f = useFinding(field);
  const list = useRef<HTMLDivElement>(null);
  const move = (i: number, to: number) => {
    const next = [...rows];
    next.splice(to, 0, ...next.splice(i, 1));
    onChange(next);
  };
  return (
    <div ref={list} id={domId(field)} data-field={field} className={`mt-5 ${edgeClass(f) ?? ""}`}>
      <ol className="m-0 flex list-none flex-col gap-3 p-0">
        {rows.map((row, i) => {
          const name = `${label} ${i + 1}`;
          return (
            <li key={row.id} className="rounded-2xl border border-edge bg-card px-5 py-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className="k m-0 flex-1">{name}</span>
                <Button
                  variant="ghost"
                  sm
                  disabled={i === 0}
                  aria-label={`Move ${name} up`}
                  onClick={() => move(i, i - 1)}
                >
                  Up
                </Button>
                <Button
                  variant="ghost"
                  sm
                  disabled={i === rows.length - 1}
                  aria-label={`Move ${name} down`}
                  onClick={() =>
                    move(i, i + 1)}
                >
                  Down
                </Button>
                <Button
                  variant="ghost"
                  sm
                  aria-label={`Remove ${name}`}
                  onClick={() =>
                    onChange(rows.filter((r) =>
                      r.id !== row.id
                    ))}
                >
                  Remove
                </Button>
              </div>
              {children(row, i, (patch) =>
                onChange(rows.map((r) => (r.id === row.id ? { ...r, ...patch } : r))))}
            </li>
          );
        })}
      </ol>
      <FieldMsg field={field} />
      <Button
        variant="ghost"
        sm
        className="mt-3"
        onClick={() => {
          onChange([...rows, make()]);
          setTimeout(() => focusField(first(rows.length)), 0);
        }}
      >
        {add}
      </Button>
    </div>
  );
}

export function LineRows(
  { rows, onChange, p, field, above }: {
    rows: LineRow[];
    onChange: (rows: LineRow[]) => void;
    /** What its fields' names start with. */
    p: string;
    field: string;
    /** Whether a line may be for what comes above the minimum. */
    above?: boolean;
  },
) {
  return (
    <Rows
      rows={rows}
      onChange={onChange}
      make={emptyLine}
      field={field}
      first={(i) => `${p}_${i}_name`}
      label="Line"
      add="Add line"
    >
      {(l, i, set) => (
        <>
          <div className="grid grid-cols-2 gap-x-4 max-[640px]:grid-cols-1">
            <FormField
              field={`${p}_${i}_name`}
              label="Name"
              required
              className="mt-3.5 first:mt-3.5"
            >
              <Input value={l.name} onChange={(e) => set({ name: e.target.value })} />
            </FormField>
            <FormField
              field={`${p}_${i}_amount`}
              label="Amount (USD)"
              required
              className="mt-3.5 first:mt-3.5"
            >
              <Input
                className="mono text-[14px]"
                placeholder="$50,000"
                value={l.amount}
                onChange={(e) => set({ amount: e.target.value })}
              />
            </FormField>
          </div>
          <p className="m-0 mt-1.5 small dim">
            One amount, or a range: "$50,000 to $90,000"
            {above && <>. "{ABOVE}" for a line without an amount</>}.
          </p>
          <label className="mt-2 flex cursor-pointer items-center gap-2 font-inter-tight text-[14px]">
            <input
              type="checkbox"
              checked={l.each}
              onChange={(e) => set({ each: e.target.checked })}
            />
            The amount is for each team
          </label>
          <FormField field={`${p}_${i}_text`} label="What it pays for" className="mt-3.5">
            <Textarea
              className="[field-sizing:content]"
              rows={5}
              value={l.text}
              onChange={(e) => set({ text: e.target.value })}
            />
          </FormField>
          <FormField
            field={`${p}_${i}_tags`}
            label="Teams"
            hint="Shown with their logos. Separate them with commas."
            className="mt-3.5"
          >
            <Input value={l.tags} onChange={(e) => set({ tags: e.target.value })} />
          </FormField>
        </>
      )}
    </Rows>
  );
}

export const QuestionRows = (
  { rows, onChange }: { rows: QuestionRow[]; onChange: (rows: QuestionRow[]) => void },
) => (
  <Rows
    rows={rows}
    onChange={onChange}
    make={emptyQuestion}
    field="questions"
    first={(i) => `q_${i}_question`}
    label="Question"
    add="Add question"
  >
    {(q, i, set) => (
      <>
        <FormField
          field={`q_${i}_question`}
          label="Question"
          required
          className="mt-3.5 first:mt-3.5"
        >
          <Input value={q.question} onChange={(e) => set({ question: e.target.value })} />
        </FormField>
        <FormField field={`q_${i}_answer`} label="Answer" required className="mt-3.5">
          <Textarea
            className="[field-sizing:content]"
            rows={4}
            value={q.answer}
            onChange={(e) => set({ answer: e.target.value })}
          />
        </FormField>
      </>
    )}
  </Rows>
);
