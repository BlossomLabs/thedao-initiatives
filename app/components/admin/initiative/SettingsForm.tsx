import { useEffect, useState } from "react";
import { Button } from "~/components/ui/Button";
import { Field, Input, Textarea } from "~/components/ui/Field";
import { useAdminApi } from "~/hooks/use-admin-api";
import type { AdminInitiative } from "~/lib/api-types";
import type { Run } from "./run";
import { completedLines } from "../../../../shared/completed";
import { videoLines } from "../../../../shared/videos";
import { ON_BALLOT } from "../../../../shared/vote/ballot-facts";

/** Two fields side by side on shared grid rows, so the inputs line up when one hint wraps
 * (the pairs of the initiative form's PageFields do the same). */
const PAIR = "grid grid-cols-[1fr_1fr] gap-x-4 max-[640px]:grid-cols-1";
const PAIRED = "row-span-2 grid grid-rows-subgrid first:mt-[18px]";

const settingsOf = (r: AdminInitiative) => ({
  proposer: r.proposer,
  sortRank: r.sortRank ? String(r.sortRank) : "",
  paidOutUsd: r.paidOutUsd ? String(r.paidOutUsd) : "",
  affiliations: (r.affiliations ?? []).join(", "),
  videos: videoLines(r.videos ?? []).join("\n"),
  videoThumbnail: r.videoThumbnail ?? "",
  completed: completedLines(
    r.milestones ?? [],
    r.completed ?? [],
    r.type === "grant" && r.topup,
  ).join("\n"),
});

/**
 * What only the team sets: owner, board pin, paid out, affiliations, videos and completed
 * milestones. Only the fields that changed are sent, so the wallet is asked to sign again only for the
 * two that need it (owner, paid out).
 */
export default function SettingsForm(
  { r, run, onBallot = false }: {
    r: AdminInitiative;
    run: Run;
    /** On the production ballot (#149): the affiliations are the round's. */
    onBallot?: boolean;
  },
) {
  const adminApi = useAdminApi();
  const [saved, setSaved] = useState(() => settingsOf(r));
  const [form, setForm] = useState(saved);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const next = settingsOf(r);
    setSaved(next);
    setForm(next);
  }, [
    r.proposer,
    r.sortRank,
    r.paidOutUsd,
    r.affiliations?.join(", "),
    settingsOf(r).videos,
    r.videoThumbnail,
    settingsOf(r).completed,
  ]);
  // On the ballot the affiliations are the round's: a draft of them is never sent (#149).
  const keys = (Object.keys(saved) as (keyof typeof saved)[])
    .filter((k) => !(onBallot && k === "affiliations"));
  const changed = Object.fromEntries(
    keys.filter((k) => form[k].trim() !== saved[k]).map((k) => [k, form[k].trim()]),
  );
  const dirty = Object.keys(changed).length > 0;
  const set =
    (k: keyof typeof saved) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setForm((s) => ({ ...s, [k]: e.target.value }));

  return (
    <form
      className="panel"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (!dirty || busy) return;
        setBusy(true);
        void run(async () => {
          const { initiative } = await adminApi<{ initiative?: AdminInitiative }>(
            `/api/admin/initiatives/${r.id}`,
            { method: "PATCH", json: changed },
          );
          if (!initiative) return;
          // As stored, also when that is no news and the page's data stays the same; what was
          // typed since stays.
          const next = settingsOf(initiative);
          setSaved(next);
          setForm((now) =>
            Object.fromEntries(
              (Object.keys(now) as (keyof typeof now)[])
                .map((k) => [k, k in changed && now[k] === form[k] ? next[k] : now[k]]),
            ) as typeof now
          );
        }, "Settings saved.").finally(() => setBusy(false));
      }}
    >
      <Field
        label="Owner"
        htmlFor="s-owner"
        hint="Wallet address or ENS name. Shown publicly as “Proposed by”, and the wallet that can edit the initiative; blank to hide."
      >
        <Input
          id="s-owner"
          maxLength={100}
          placeholder="0x… or name.eth"
          className="mono"
          value={form.proposer}
          onChange={set("proposer")}
        />
      </Field>
      <div className={PAIR}>
        <Field
          label="Pin to board position"
          htmlFor="s-pin"
          hint="1 = top; blank = sort by money raised."
          className={PAIRED}
        >
          <Input
            id="s-pin"
            inputMode="numeric"
            placeholder="Not pinned"
            value={form.sortRank}
            onChange={set("sortRank")}
          />
        </Field>
        <Field
          label="Paid out to the team (USD)"
          htmlFor="s-paid"
          hint="“Raised” is the Safe's balance plus this, so a milestone payment does not lower it."
          className={PAIRED}
        >
          <Input
            id="s-paid"
            inputMode="decimal"
            placeholder="0"
            value={form.paidOutUsd}
            onChange={set("paidOutUsd")}
          />
        </Field>
      </div>
      {r.type === "grant" && (
        <Field
          label="Affiliations"
          htmlFor="s-affiliations"
          hint={onBallot
            ? ON_BALLOT
            : "Comma-separated, e.g. Seal. Projects that share one count as one for the vote's S-Tier rules. Never shown on the site."}
        >
          <Input
            id="s-affiliations"
            disabled={onBallot}
            maxLength={400}
            placeholder="None"
            value={form.affiliations}
            onChange={set("affiliations")}
          />
        </Field>
      )}
      <Field
        label="Videos"
        htmlFor="s-videos"
        hint="On IPFS, one per line: a name and a CID. Public: in the initiative's data and its .md file."
      >
        <Textarea
          id="s-videos"
          rows={3}
          maxLength={2000}
          placeholder="- 1080p WEBM Qm…&#10;- 720p MP4 Qm…"
          className="mono"
          value={form.videos}
          onChange={set("videos")}
        />
      </Field>
      <Field
        label="Video thumbnail"
        htmlFor="s-video-thumbnail"
        hint="An image on IPFS: its CID. Public, like the videos."
      >
        <Input
          id="s-video-thumbnail"
          maxLength={500}
          placeholder="Qm…"
          className="mono"
          value={form.videoThumbnail}
          onChange={set("videoThumbnail")}
        />
      </Field>
      {(r.status === "approved" || r.status === "archived") && r.milestones?.length > 0 && (
        <Field
          label="Milestones"
          htmlFor="s-completed"
          hint="Put an x in the box when a milestone is completed. A link after | is optional and shows as a megaphone."
        >
          <Textarea
            id="s-completed"
            rows={Math.min(12, r.milestones.length + 1)}
            maxLength={40_000}
            className="mono"
            value={form.completed}
            onChange={set("completed")}
          />
        </Field>
      )}
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <Button type="submit" sm loading={busy} disabled={!dirty}>Save settings</Button>
        {r.contact && (
          <span className="small dim">
            Contact, private: <span className="text-soft">{r.contact}</span>
          </span>
        )}
      </div>
    </form>
  );
}
