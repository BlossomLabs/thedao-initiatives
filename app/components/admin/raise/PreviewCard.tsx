import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "~/components/ui/Button";
import { Input, Label } from "~/components/ui/Field";
import Status from "~/components/ui/Status";
import { useAdminApi } from "~/hooks/use-admin-api";
import { errorMessage } from "~/lib/api";
import type { AdminInitiativePage } from "~/lib/api-types";
import {
  PASSWORD_MAX,
  PASSWORD_MIN,
  PASSWORDS_MAX,
  passwordsError,
  splitPasswords,
} from "@shared/preview-passwords";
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

/** The password a raise's readers need until it is approved, or several that all work. Typed or
 * made here and shown once, after saving: the server keeps only the hashes. */
export default function PreviewCard({ page }: { page: AdminInitiativePage }) {
  const adminApi = useAdminApi();
  const qc = useQueryClient();
  const [password, setPassword] = useState("");
  const [typed, setTyped] = useState("");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState<"" | "typed" | "made">("");
  const [error, setError] = useState("");
  const setAt = page.previewPassword?.setAt ?? null;
  const known = Boolean(password) || Boolean(page.previewPassword?.set);

  const own = splitPasswords(typed);
  const ready = !passwordsError(own);

  const save = async (next: string, how: "typed" | "made") => {
    setBusy(how);
    setError("");
    setPassword("");
    setCopied(false);
    try {
      await adminApi(`/api/admin/initiatives/${page.initiative.id}/preview-password`, {
        method: "PUT",
        json: { password: next },
      });
      setPassword(next);
      setTyped("");
      void qc.invalidateQueries({ queryKey: ["admin"] });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy("");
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
      <form
        className="mt-3 flex flex-col gap-1.5"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready && !busy) void save(own.join(" | "), "typed");
        }}
      >
        <Label label="Your own passwords" htmlFor="preview-password" />
        <Input
          id="preview-password"
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          maxLength={PASSWORDS_MAX * (PASSWORD_MAX + 3)}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="one | another"
          aria-describedby="preview-password-hint"
        />
        <p id="preview-password-hint" className="m-0 small dim">
          {PASSWORD_MIN} characters or more. Put a | between several: each of them works.
        </p>
        <Button
          type="submit"
          variant="ghost"
          sm
          className="mt-1.5 w-full"
          loading={busy === "typed"}
          disabled={Boolean(busy) || !ready}
        >
          {own.length > 1 ? "Save these passwords" : "Save this password"}
        </Button>
      </form>
      <Button
        variant="ghost"
        sm
        className="mt-2 w-full"
        loading={busy === "made"}
        disabled={Boolean(busy)}
        onClick={() => void save(newPassword(), "made")}
      >
        {known ? "Make a new password" : "Make a password"}
      </Button>
      {known && (
        <p className="m-0 mt-2.5 small dim">
          Saving replaces every password there was, so type the ones to keep too. All readers enter
          theirs again.
        </p>
      )}
      {error && <Status kind="err" className="mt-3">{error}</Status>}
    </div>
  );
}
