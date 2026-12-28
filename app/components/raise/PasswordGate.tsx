import { useRef, useState } from "react";
import PageMain from "~/components/layout/PageMain";
import { Button } from "~/components/ui/Button";
import { Field, Input } from "~/components/ui/Field";
import { api, ApiError, errorMessage } from "~/lib/api";

/** What stands in for a private raise's page until its password is given. The browser then
 * holds a cookie no script can read, and the page reads itself again (`onOpen`). */
export default function PasswordGate(
  { slug, onOpen }: { slug: string; onOpen: () => Promise<unknown> },
) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLInputElement>(null);

  async function open() {
    setBusy(true);
    setError("");
    try {
      await api(`/api/initiatives/${encodeURIComponent(slug)}/unlock`, { json: { password } });
      await onOpen();
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 0;
      // Nothing to unlock: it was approved or taken down meanwhile, and the page says which.
      if (status === 404) return void (await onOpen());
      setError(
        status === 401
          ? "That password isn't right."
          : status === 429
          ? "Too many tries. Try again in an hour."
          : errorMessage(e),
      );
      field.current?.focus();
    } finally {
      setBusy(false);
    }
  }

  return (
    <PageMain detail className="min-h-[50vh]">
      <meta name="robots" content="noindex" />
      <form
        className="panel mx-auto mt-2 max-w-md"
        onSubmit={(e) => {
          e.preventDefault();
          if (password && !busy) void open();
        }}
      >
        <h1 className="m-0 font-inter-tight text-[15px] font-semibold">
          This proposal is private. Enter the password to read it.
        </h1>
        <Field label="Password" htmlFor="raise-password">
          <Input
            ref={field}
            id="raise-password"
            type="password"
            autoComplete="current-password"
            required
            aria-invalid={Boolean(error)}
            aria-describedby={error ? "raise-password-error" : undefined}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        {error && <p id="raise-password-error" className="alert" role="alert">{error}</p>}
        <Button type="submit" variant="primary" className="mt-4" loading={busy}>Open</Button>
      </form>
    </PageMain>
  );
}
