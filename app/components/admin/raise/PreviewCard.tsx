import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "~/components/ui/Button";
import Status from "~/components/ui/Status";
import { useAdminApi } from "~/hooks/use-admin-api";
import { errorMessage } from "~/lib/api";
import type { AdminInitiativePage } from "~/lib/api-types";
import { When } from "~/components/vote/When";

/** Letters and digits without those that look alike: 0 and O, 1, l and I, i and o. */
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
const LENGTH = 20;

/** Every character equally likely: a byte past the last whole alphabet is drawn again. */
export function newPassword(): string {
  const limit = 256 - (256 % ALPHABET.length);
  let out = "";
  while (out.length < LENGTH) {
    for (const byte of crypto.getRandomValues(new Uint8Array(LENGTH))) {
      if (byte < limit && out.length < LENGTH) out += ALPHABET[byte % ALPHABET.length];
    }
  }
  return out;
}

/** The password a raise's readers need until it is approved. It is made here and shown once,
 * after it is saved: the server keeps only its hash. */
export default function PreviewCard({ page }: { page: AdminInitiativePage }) {
  const adminApi = useAdminApi();
  const qc = useQueryClient();
  const [password, setPassword] = useState("");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const setAt = page.previewPassword?.setAt ?? null;
  const known = Boolean(password) || Boolean(page.previewPassword?.set);

  const make = async () => {
    setBusy(true);
    setError("");
    setPassword("");
    setCopied(false);
    const next = newPassword();
    try {
      await adminApi(`/api/admin/initiatives/${page.initiative.id}/preview-password`, {
        method: "PUT",
        json: { password: next },
      });
      setPassword(next);
      void qc.invalidateQueries({ queryKey: ["admin"] });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="panel">
      <span className="k">Preview password</span>
      <p className="m-0 small dim">
        {known
          ? (
            <>
              Whoever has it can read the page before it is approved.
              {setAt !== null && (
                <>
                  {" "}Last changed <When at={setAt} year />.
                </>
              )}
            </>
          )
          : "No password yet: only admins and the proposer can read the page."}
      </p>
      {password && (
        <>
          <p className="mono m-0 mt-3 break-all rounded-lg border border-edge2 bg-white/5 px-3 py-2.5 text-[14px]">
            {password}
          </p>
          <p className="m-0 mt-2 small text-dao-amber">Shown once: copy it now.</p>
          <Button
            variant="ghost"
            sm
            className="mt-3 w-full"
            onClick={() =>
              void navigator.clipboard.writeText(password).then(
                () => setCopied(true),
                () => setError("It couldn't be copied. Select it and copy it by hand."),
              )}
          >
            {copied ? "Copied" : "Copy"}
          </Button>
        </>
      )}
      <Button variant="ghost" sm className="mt-3 w-full" loading={busy} onClick={() => void make()}>
        {known ? "Make a new password" : "Make a password"}
      </Button>
      {known && (
        <p className="m-0 mt-2.5 small dim">
          Changing it ends access for everyone who has the old one.
        </p>
      )}
      {error && <Status kind="err" className="mt-3">{error}</Status>}
    </div>
  );
}
