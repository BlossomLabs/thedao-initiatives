import { useRef, useState } from "react";
import { Link } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { FileText, Upload } from "lucide-react";
import { TYPE_LABEL } from "@shared/initiative-type";
import { Button } from "~/components/ui/Button";
import Status from "~/components/ui/Status";
import { useAdminApi } from "~/hooks/use-admin-api";
import { errorMessage } from "~/lib/api";
import type { ContentCheck, ContentSync } from "~/lib/api-types";
import { plural } from "~/lib/format";
import { cn } from "~/lib/utils";

const IMAGE = /\.(png|jpe?g|webp)$/i;
const LOGO_MAX_BYTES = 1024 * 1024;

interface Text {
  name: string;
  text: string;
}

/** What the upload would do, in a sentence or two. */
function plan({ existing, type, status }: ContentCheck): string {
  if (existing) {
    if (existing.status === "approved") {
      return "It is on the site: its page changes as soon as you upload.";
    }
    return existing.status === "pending"
      ? "It still waits for approval, hidden from the public."
      : `It stays ${existing.status}.`;
  }
  const what = `A new ${type ? TYPE_LABEL[type] : "initiative"}.`;
  return status === "approved"
    ? `${what} It goes on the site as soon as you upload.`
    : `${what} It waits for approval, hidden from the public.`;
}

/**
 * One initiative from its content file (content/initiatives/README.md) and its logos, as
 * `deno task sync-content` sends them. The file is checked as soon as it is chosen, so what
 * the upload will do shows before it is done.
 */
export default function UploadInitiative() {
  const adminApi = useAdminApi();
  const qc = useQueryClient();
  const [file, setFile] = useState<Text | null>(null);
  const [logos, setLogos] = useState<File[]>([]);
  const [check, setCheck] = useState<ContentCheck | null>(null);
  const [over, setOver] = useState(false);
  /** What is under way, in words; "" for nothing. */
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState<{ title: string; slug: string | null } | null>(null);
  /** The latest choice: an answer about an earlier file is dropped. */
  const turn = useRef(0);

  const ask = (f: Text) => adminApi<ContentCheck>("/api/admin/check-content", { json: f });

  const choose = async (list: FileList | null) => {
    const files = [...list ?? []];
    if (!files.length || busy) return;
    setError("");
    setDone(null);
    const texts = files.filter((f) => /\.md$/i.test(f.name));
    const images = files.filter((f) => IMAGE.test(f.name));
    const bad = files.find((f) => !texts.includes(f) && !images.includes(f));
    const big = images.find((f) => f.size > LOGO_MAX_BYTES);
    if (texts.length > 1) return setError("Upload one initiative at a time: choose one .md file.");
    if (bad) return setError(`${bad.name}: only an .md file and png, jpg or webp logos.`);
    if (big) return setError(`${big.name}: a logo must be under 1 MB.`);
    const names = new Set(images.map((f) => f.name.toLowerCase()));
    setLogos((have) => [...have.filter((f) => !names.has(f.name.toLowerCase())), ...images]);
    if (!texts.length) return;
    const mine = ++turn.current;
    setCheck(null);
    setBusy("Checking the file…");
    try {
      const next = { name: texts[0].name, text: await texts[0].text() };
      setFile(next);
      const answer = await ask(next);
      if (mine === turn.current) setCheck(answer);
    } catch (e) {
      setFile(null);
      setError(errorMessage(e));
    } finally {
      setBusy("");
    }
  };

  const upload = async () => {
    if (!file || !check || check.error) return;
    setError("");
    try {
      // Logos first: the text's tags and backers find theirs by name.
      for (const [i, logo] of logos.entries()) {
        setBusy(`Uploading logo ${i + 1} of ${logos.length}…`);
        const form = new FormData();
        form.set("name", logo.name.toLowerCase());
        form.set("image", logo);
        try {
          await adminApi("/api/admin/logos", { form });
        } catch (e) {
          throw new Error(
            `The logo ${logo.name}: ${errorMessage(e)} The initiative was not uploaded.`,
          );
        }
      }
      setBusy("Uploading the initiative…");
      const out = await adminApi<ContentSync>("/api/admin/sync-content", {
        json: { files: [file] },
      });
      if (out.errors.length) throw new Error(`Nothing was changed. ${out.errors.join(" ")}`);
      // Its address: a new one has it only now.
      const now = await ask(file).catch(() => null);
      setDone({ title: check.title, slug: now?.existing?.slug ?? null });
      setFile(null);
      setLogos([]);
      setCheck(null);
      void qc.invalidateQueries({ queryKey: ["admin"] });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy("");
    }
  };

  const chosen = new Set(logos.map((f) => f.name.toLowerCase()));
  const missing = check?.missingLogos.filter((n) => !chosen.has(n)) ?? [];
  const live = check?.existing?.status === "approved";
  const shows = live || (check?.existing === null && check.status === "approved");
  return (
    <div>
      <p className="m-0 small dim">
        One initiative's .md file and, if it has them, its logos. The file's name says which
        initiative it is: upload a file of the same name again to change its text.
      </p>
      <input
        id="initiative-files"
        type="file"
        multiple
        accept=".md,.png,.jpg,.jpeg,.webp"
        className="peer sr-only"
        disabled={Boolean(busy)}
        onChange={(e) => {
          void choose(e.target.files);
          // The same file, edited since, can be chosen again.
          e.target.value = "";
        }}
      />
      <label
        htmlFor="initiative-files"
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          void choose(e.dataTransfer.files);
        }}
        className={cn(
          "mt-3.5 flex cursor-pointer flex-col items-center gap-1.5 rounded-xl border border-dashed border-white/25 px-5 py-7 text-center hover:border-white/50 peer-focus-visible:border-dao-green",
          over && "border-dao-green bg-dao-green/10",
        )}
      >
        <FileText className="size-6 text-white/70" aria-hidden="true" />
        <span className="font-inter-tight text-[15px] font-semibold">
          {file ? file.name : "Choose the files, or drop them here"}
        </span>
        <span className="small dim">
          {logos.length
            ? `${plural(logos.length, "logo")} chosen`
            : "An .md file, and png, jpg or webp logos under 1 MB"}
        </span>
      </label>

      {check?.error && (
        <Status kind="err" className="mt-3.5">
          The file can't be uploaded: {check.error}
        </Status>
      )}
      {check && !check.error && (
        <div className="mt-3.5 rounded-xl border border-edge2 bg-white/5 px-4 py-3.5 text-[14px] leading-[1.55]">
          <p className="m-0 font-semibold">
            {check.existing ? "Changes: " : ""}
            {check.title}
          </p>
          <p className={cn("m-0", shows ? "text-dao-amber" : "text-soft")}>{plan(check)}</p>
          {check.editedOnSite && (
            <p className="m-0 mt-1.5 text-dao-amber">
              Its text was last edited on the site. The file replaces those edits.
            </p>
          )}
          {check.kept && (
            <p className="m-0 mt-1.5 text-soft">
              It is on the ballot: its goal, type and affiliations stay as they are.
            </p>
          )}
          {check.words.length > 0 && (
            <p className="m-0 mt-1.5 text-dao-amber">
              Words the site avoids for a raise: {check.words.join(", ")}.
            </p>
          )}
          {missing.length > 0 && (
            <p className="m-0 mt-1.5 text-dao-amber">
              No logo yet: {missing.join(", ")}. Those names show without one.
            </p>
          )}
        </div>
      )}
      {error && <Status kind="err" className="mt-3.5">{error}</Status>}
      {done && (
        <Status kind="ok" className="mt-3.5">
          Uploaded: {done.title}.{" "}
          {done.slug && (
            <Link className="underline" to={`/admin/initiatives/${done.slug}`}>
              Open it in Admin
            </Link>
          )}
        </Status>
      )}
      <div className="mt-3.5 flex flex-wrap items-center justify-end gap-3">
        {busy && <span role="status" className="small dim">{busy}</span>}
        {(file || logos.length > 0) && !busy && (
          <Button
            variant="ghost"
            sm
            onClick={() => {
              turn.current++;
              setFile(null);
              setLogos([]);
              setCheck(null);
              setError("");
            }}
          >
            Clear
          </Button>
        )}
        <Button
          loading={Boolean(busy)}
          disabled={Boolean(busy) || !check || Boolean(check.error)}
          onClick={() => void upload()}
        >
          <Upload className="size-4" aria-hidden="true" />
          {live ? "Change the live page" : "Upload"}
        </Button>
      </div>
    </div>
  );
}
