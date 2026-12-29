import { Plus, X } from "lucide-react";
import { Button } from "~/components/ui/Button";
import { Input } from "~/components/ui/Field";
import { emptyMark, type MarkRow } from "./raise-draft";

const MAX_MARKS = 6;

/** The goals of a raise, from the minimum to the maximum: an amount and a label each. */
export function MarkRows(
  { rows, onChange, disabled }: {
    rows: MarkRow[];
    onChange: (rows: MarkRow[]) => void;
    disabled?: boolean;
  },
) {
  const edit = (id: string, patch: Partial<MarkRow>) =>
    onChange(rows.map((r) => r.id === id ? { ...r, ...patch } : r));
  return (
    <ul className="m-0 mt-1.5 flex list-none flex-col gap-2 p-0">
      {rows.map((r, i) => (
        <li key={r.id} className="flex items-center gap-2">
          <Input
            className="min-w-0 flex-1 tnum"
            inputMode="decimal"
            aria-label={`Goal ${i + 1}, amount`}
            placeholder="$"
            value={r.amount}
            disabled={disabled}
            onChange={(e) => edit(r.id, { amount: e.target.value })}
          />
          <Input
            className="min-w-0 flex-1"
            aria-label={`Goal ${i + 1}, label`}
            placeholder="Label"
            maxLength={40}
            value={r.label}
            disabled={disabled}
            onChange={(e) => edit(r.id, { label: e.target.value })}
          />
          <button
            type="button"
            className="flex-none cursor-pointer border-0 bg-transparent p-1 text-muted hover:text-white disabled:cursor-default disabled:opacity-40"
            aria-label={`Remove goal ${i + 1}`}
            disabled={disabled || rows.length <= 2}
            onClick={() => onChange(rows.filter((x) => x.id !== r.id))}
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </li>
      ))}
    </ul>
  );
}

export const AddMark = (
  { rows, onChange, disabled, className }: {
    rows: MarkRow[];
    onChange: (rows: MarkRow[]) => void;
    disabled?: boolean;
    className?: string;
  },
) => (
  <Button
    variant="ghost"
    sm
    className={className}
    disabled={disabled || rows.length >= MAX_MARKS}
    onClick={() => onChange([...rows, emptyMark()])}
  >
    <Plus className="size-3.5" aria-hidden="true" /> Add a goal
  </Button>
);
