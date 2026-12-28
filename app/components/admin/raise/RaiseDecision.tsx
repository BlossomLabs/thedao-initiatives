import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { shortMark, shownUsd } from "@shared/raise";
import { Button } from "~/components/ui/Button";
import Status from "~/components/ui/Status";
import { useAdminApi } from "~/hooks/use-admin-api";
import { errorMessage } from "~/lib/api";
import type { AdminTodoRaise, PossibleDouble } from "~/lib/api-types";
import { usd } from "~/lib/format";

const shown = (n: number) => usd(shownUsd(n));

/** Why some of the money may be in the total twice. */
function said({ kind, amountUsd, symbol, amount, companies }: PossibleDouble): string {
  if (kind === "unexplained") {
    const tokens = `${
      (amount ?? 0).toLocaleString("en-US", { maximumFractionDigits: 6 })
    } ${symbol}`;
    return `The Safe has ${
      shown(amountUsd)
    } (${tokens}) more than the recorded donations. If that is a pledge being paid, it is counted twice.`;
  }
  const donation = amountUsd > 0 ? `A ${shown(amountUsd)} donation` : "A donation";
  if (kind === "pending") {
    return `${donation} is still being checked. If it is a pledge being paid, it is counted twice.`;
  }
  return `${donation} may be the pledge of ${
    companies.join(" or ")
  }, already paid. If it is, it is counted twice: mark that pledge as received.`;
}

/**
 * Confirming that a raise reached its minimum, or closing it: what it is decided on, then the
 * button. Neither can be undone, so the total shown goes along, and the server refuses when
 * it is no longer the one it counts. The page then loads the new one.
 */
export default function RaiseDecision({ raise }: { raise: AdminTodoRaise }) {
  const adminApi = useAdminApi();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { kind, totalUsd, pledgedUsd, donatedUsd, minimumUsd, possibleDoubles } = raise;
  const confirming = kind === "confirm";
  const reached = raise.minimumConfirmed || totalUsd >= minimumUsd;

  // Ticked for this very list: another one has to be looked at again.
  const seen = possibleDoubles.map((d) => d.id);
  const list = JSON.stringify(seen);
  const [checked, setChecked] = useState("");
  const unchecked = seen.length > 0 && checked !== list;

  const act = async () => {
    const question = confirming
      ? `Confirm that the raise reached ${shown(minimumUsd)}, with ${shown(totalUsd)} in total?`
      : `Close the raise with ${shown(totalUsd)}${
        reached ? "" : " and withdraw every open pledge"
      }?`;
    if (!confirm([`${question} It can't be undone.`, ...possibleDoubles.map(said)].join("\n\n"))) {
      return;
    }
    setBusy(true);
    setError("");
    try {
      await adminApi(
        `/api/admin/initiatives/${raise.id}/raise/${confirming ? "confirm-minimum" : "close"}`,
        { method: "POST", json: confirming ? { totalUsd, seen } : { totalUsd, reached, seen } },
      );
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
      // Refused or not, what is shown may no longer be so.
      void qc.invalidateQueries({ queryKey: ["admin"] });
    }
  };
  return (
    <div className="flex min-w-0 flex-col items-start gap-2 text-[13px] leading-[1.5]">
      <p className="m-0">
        <strong>{shown(totalUsd)}</strong> in total: {shown(pledgedUsd)} pledged and{" "}
        {shown(donatedUsd)} donated.
      </p>
      {possibleDoubles.map((d) => <p key={d.id} className="m-0 text-dao-amber">{said(d)}</p>)}
      <p className="m-0 text-white/75">
        {confirming
          ? "Once confirmed, its pledges come due."
          : reached
          ? "It reached its minimum. Closing it makes this total final."
          : `It is under its ${
            shown(minimumUsd)
          } minimum. Closing it makes this total final and withdraws every open pledge.`}{" "}
        It can't be undone.
      </p>
      {seen.length > 0 && (
        <label className="flex cursor-pointer items-start gap-2">
          <input
            type="checkbox"
            className="mt-0.5 size-4 flex-none"
            checked={!unchecked}
            disabled={busy}
            onChange={(e) => setChecked(e.target.checked ? list : "")}
          />
          I checked this: nothing is counted twice.
        </label>
      )}
      <Button
        variant={confirming || reached ? "primary" : "danger"}
        sm
        loading={busy}
        disabled={unchecked}
        onClick={() => void act()}
      >
        {confirming ? `Confirm ${shortMark(minimumUsd)} was reached` : "Close the raise"}
      </Button>
      {error && <Status kind="err" className="w-full">{error}</Status>}
    </div>
  );
}
