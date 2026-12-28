import { useId, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import {
  marksError,
  minimumOf,
  needsConfirming,
  type RaiseMark,
  shownUsd,
  takesMoney,
} from "@shared/raise";
import { fromLocalInput, localInput } from "~/components/admin/VoteSettings";
import { Button } from "~/components/ui/Button";
import { Input, Label } from "~/components/ui/Field";
import Status from "~/components/ui/Status";
import { When } from "~/components/vote/When";
import { useAdminApi } from "~/hooks/use-admin-api";
import { errorMessage } from "~/lib/api";
import type { AdminInitiativePage, PageRaise } from "~/lib/api-types";
import { parseUsd } from "~/lib/donate";
import { clock, dt, usd, zoneName } from "~/lib/format";
import RaiseDecision from "./RaiseDecision";

const MAX_MARKS = 6;

/** Saves settings of a raise, and says why it couldn't. */
function useSave(id: string) {
  const adminApi = useAdminApi();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const save = async (json: { closesAt: number } | { marks: RaiseMark[] }) => {
    setBusy(true);
    setError("");
    try {
      await adminApi(`/api/admin/initiatives/${id}/raise`, { method: "PATCH", json });
      void qc.invalidateQueries({ queryKey: ["admin"] });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, save, said: error && <Status kind="err" className="mt-3">{error}</Status> };
}

function ClosingTime({ id, raise }: { id: string; raise: PageRaise }) {
  const field = useId();
  const { busy, save, said } = useSave(id);
  const saved = localInput(raise.closesAt);
  const [value, setValue] = useState(saved);
  // Untouched, it keeps the seconds the field can't show.
  const at = value === saved ? raise.closesAt : fromLocalInput(value);
  const past = at !== null && at * 1000 <= Date.now();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (at !== null) void save({ closesAt: at });
      }}
    >
      <Label
        label={`Closes (your time, ${zoneName(at ?? raise.closesAt)})`}
        htmlFor={field}
      />
      <Input
        id={field}
        type="datetime-local"
        className="mt-1.5 [color-scheme:dark]"
        aria-describedby={`${field}-utc`}
        value={value}
        disabled={busy}
        onChange={(e) => setValue(e.target.value)}
      />
      <p id={`${field}-utc`} className="m-0 mt-2 small dim">
        {at !== null && `${dt(at, true)}, ${clock(at, true)} UTC`}
      </p>
      {past && value !== saved && (
        <p className="m-0 mt-2 small text-dao-amber">The closing time must be in the future.</p>
      )}
      {raise.state === "closing" && (
        <p className="m-0 mt-2 small dim">A later time opens the raise again.</p>
      )}
      <Button
        type="submit"
        variant="ghost"
        sm
        className="mt-3 w-full"
        loading={busy}
        disabled={at === null || past || value === saved}
      >
        Save closing time
      </Button>
      {said}
    </form>
  );
}

/** The goals of a raise nobody approved yet. The last one is its funding goal. */
function Goals({ id, marks }: { id: string; marks: RaiseMark[] }) {
  const { busy, save, said } = useSave(id);
  const saved = marks.map((m, key) => ({ key, amount: String(m.usd), label: m.label }));
  const [rows, setRows] = useState(saved);
  const next = rows.map((r) => ({
    usd: parseUsd(r.amount.replace(/[$,\s]/g, "")),
    label: r.label.trim(),
  }));
  const problem = marksError(next);
  const dirty = JSON.stringify(next) !== JSON.stringify(marks);
  const edit = (key: number, patch: { amount?: string; label?: string }) =>
    setRows(rows.map((r) => r.key === key ? { ...r, ...patch } : r));
  return (
    <form
      className="mt-3.5 border-t border-edge pt-3.5"
      onSubmit={(e) => {
        e.preventDefault();
        void save({ marks: next });
      }}
    >
      <span className="label">Goals, from the minimum to the maximum</span>
      <ul className="m-0 mt-1.5 flex list-none flex-col gap-2 p-0">
        {rows.map((r, i) => (
          <li key={r.key} className="flex items-center gap-2">
            <Input
              className="min-w-0 flex-1 tnum"
              inputMode="decimal"
              aria-label={`Goal ${i + 1}, amount`}
              placeholder="$"
              value={r.amount}
              disabled={busy}
              onChange={(e) => edit(r.key, { amount: e.target.value })}
            />
            <Input
              className="min-w-0 flex-1"
              aria-label={`Goal ${i + 1}, label`}
              placeholder="Label"
              maxLength={40}
              value={r.label}
              disabled={busy}
              onChange={(e) => edit(r.key, { label: e.target.value })}
            />
            <button
              type="button"
              className="flex-none cursor-pointer border-0 bg-transparent p-1 text-muted hover:text-white disabled:cursor-default disabled:opacity-40"
              aria-label={`Remove goal ${i + 1}`}
              disabled={busy || rows.length <= 2}
              onClick={() => setRows(rows.filter((x) => x.key !== r.key))}
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
      {dirty && problem && <p className="m-0 mt-2 small text-dao-amber">{problem}</p>}
      <p className="m-0 mt-2.5 small dim">The amounts are fixed once the raise is approved.</p>
      <div className="mt-3 flex gap-2">
        <Button
          variant="ghost"
          sm
          className="flex-1"
          disabled={busy || rows.length >= MAX_MARKS}
          onClick={() =>
            setRows([...rows, {
              key: Math.max(...rows.map((r) => r.key)) + 1,
              amount: "",
              label: "",
            }])}
        >
          <Plus className="size-3.5" aria-hidden="true" /> Add a goal
        </Button>
        <Button
          type="submit"
          variant="ghost"
          sm
          className="flex-1"
          loading={busy}
          disabled={!dirty || problem !== null}
        >
          Save goals
        </Button>
      </div>
      {said}
    </form>
  );
}

/** A raise's closing time and goals and, once it is on the site, confirming its minimum and
 * closing it. */
export default function RaiseCard({ page }: { page: AdminInitiativePage }) {
  const { initiative: r, raise, summary } = page;
  if (!raise) return null;
  const { final, state } = raise;
  const kind = r.status !== "approved" || final
    ? null
    : state !== "closing" && needsConfirming(raise, summary.total)
    ? "confirm" as const
    : takesMoney(state)
    ? null
    : "close" as const;
  return (
    <div className="panel">
      <span className="k">Raise</span>
      {final
        ? (
          <p className="m-0 small">
            Closed for good with {usd(shownUsd(final.totalUsd))}
            {final.reached ? "" : ", under its minimum"}. Decided <When at={final.at} year />.
          </p>
        )
        : <ClosingTime key={raise.closesAt} id={r.id} raise={raise} />}
      {r.status === "pending"
        ? <Goals key={JSON.stringify(raise.marks)} id={r.id} marks={raise.marks} />
        : (
          <dl className="m-0 mt-3.5 flex flex-col gap-1.5 border-t border-edge pt-3.5 small">
            {raise.marks.map((m) => (
              <div key={m.usd} className="flex justify-between gap-3">
                <dt className="dim">{m.label}</dt>
                <dd className="m-0 font-semibold tnum">{usd(m.usd)}</dd>
              </div>
            ))}
          </dl>
        )}
      {raise.minimumReachedAt !== null && (
        <p className="m-0 mt-2.5 small dim">
          Minimum confirmed <When at={raise.minimumReachedAt} year />.
        </p>
      )}
      {kind && (
        <div className="mt-3.5 border-t border-edge pt-3.5">
          <RaiseDecision
            raise={{
              id: r.id,
              slug: r.slug,
              title: r.title,
              kind,
              totalUsd: summary.total,
              pledgedUsd: summary.pledged,
              donatedUsd: summary.donated,
              possibleDoubles: page.possibleDoubles ?? [],
              minimumUsd: minimumOf(raise),
              minimumConfirmed: raise.minimumReachedAt !== null,
              state,
            }}
          />
        </div>
      )}
    </div>
  );
}
