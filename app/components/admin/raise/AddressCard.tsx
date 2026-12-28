import { useId, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { initiativePath, slugError } from "@shared/initiative-path";
import { ON_BALLOT_ADDRESS } from "@shared/vote/ballot-facts";
import { Button } from "~/components/ui/Button";
import { Input, Label } from "~/components/ui/Field";
import Status from "~/components/ui/Status";
import { SITE_URL } from "~/data/site";
import { useAdminApi } from "~/hooks/use-admin-api";
import { errorMessage } from "~/lib/api";
import type { AdminInitiativePage } from "~/lib/api-types";

/** An initiative's address at the root of the site. The one it had leads to it. */
export default function AddressCard({ page }: { page: AdminInitiativePage }) {
  const r = page.initiative;
  const adminApi = useAdminApi();
  const qc = useQueryClient();
  const id = useId();
  const [slug, setSlug] = useState(r.slug);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const next = slug.trim();
  const changed = next !== r.slug;
  const invalid = changed && next ? slugError(next) : null;

  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      await adminApi(`/api/admin/initiatives/${r.id}/slug`, {
        method: "PUT",
        json: { slug: next },
      });
      setMsg({ kind: "ok", text: "Address saved." });
      void qc.invalidateQueries({ queryKey: ["admin"] });
    } catch (e) {
      setMsg({ kind: "err", text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="panel"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <span className="k">Address</span>
      <Label label="Page address" htmlFor={id} />
      <span className="small dim mt-1.5 block">{new URL(SITE_URL).host}/</span>
      <Input
        id={id}
        className="mono mt-1 text-[12.5px]"
        autoComplete="off"
        spellCheck={false}
        aria-describedby={`${id}-note`}
        aria-invalid={Boolean(invalid)}
        value={slug}
        disabled={busy || page.onBallot}
        onChange={(e) => {
          setSlug(e.target.value);
          setMsg(null);
        }}
      />
      <p id={`${id}-note`} className="m-0 mt-2.5 small dim">
        {page.onBallot ? ON_BALLOT_ADDRESS : (
          <>
            {!r.rootPath && `Now at ${initiativePath(r)}. `}
            The old address then leads to the new one. It can't change once the initiative is on the
            ballot.
          </>
        )}
      </p>
      {invalid && <p className="m-0 mt-2 small text-dao-amber">Address: {invalid}.</p>}
      <Button
        type="submit"
        variant="ghost"
        sm
        className="mt-3 w-full"
        loading={busy}
        disabled={page.onBallot || !next || Boolean(invalid) || (!changed && r.rootPath)}
      >
        Save address
      </Button>
      {msg && <Status kind={msg.kind} className="mt-3">{msg.text}</Status>}
    </form>
  );
}
