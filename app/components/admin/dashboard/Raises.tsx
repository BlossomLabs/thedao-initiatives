import { Link } from "react-router";
import type { AdminTodoRaise } from "~/lib/api-types";
import { usd } from "~/lib/format";
import RaiseDecision from "~/components/admin/raise/RaiseDecision";
import TodoSection, { TodoRow } from "./TodoSection";

const headline = (r: AdminTodoRaise) =>
  r.kind === "confirm"
    ? `${r.title} passed ${usd(r.minimumUsd)}`
    : r.state === "full"
    ? `${r.title} reached its maximum`
    : `${r.title} has closed`;

/** Raises to confirm or to close. Only there when one is waiting. */
export default function Raises({ rows }: { rows: AdminTodoRaise[] }) {
  if (!rows.length) return null;
  return (
    <TodoSection title="Raises" count={rows.length} note="nothing here can be undone" empty="">
      {rows.map((r) => (
        <TodoRow key={r.id} className="items-start">
          <div className="flex min-w-0 flex-[999_1_260px] flex-col gap-1.5">
            <h3 className="m-0 font-inter-tight text-[14px] font-medium">{headline(r)}</h3>
            <RaiseDecision raise={r} />
          </div>
          <Link className="btn btn-ghost btn-sm" to={`/admin/initiatives/${r.id}`}>Open page</Link>
        </TodoRow>
      ))}
    </TodoSection>
  );
}
