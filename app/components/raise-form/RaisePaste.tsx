import { useState } from "react";
import { Button } from "~/components/ui/Button";
import Status from "~/components/ui/Status";
import { plural } from "~/lib/format";
import { pasteDraft, type RaiseDraft } from "./raise-draft";

/** The whole text in one go: every field below is filled from it, or none when it can't be
 * read. */
export default function RaisePaste(
  { draft, onDraft }: { draft: RaiseDraft; onDraft: (d: RaiseDraft) => void },
) {
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  /** What was filled, and the draft from before it. */
  const [done, setDone] = useState<{ said: string; before: RaiseDraft } | null>(null);

  const read = (t: string) => {
    setText(t);
    setError("");
    if (!t.trim()) return;
    try {
      const next = pasteDraft(t, draft);
      const lines = next.budget.length + (next.example.on ? next.example.budget.length : 0);
      onDraft(next);
      setDone({
        said: `${plural(lines, "budget line")} and ${plural(next.questions.length, "question")}`,
        before: done?.before ?? draft,
      });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="mt-3" data-field="paste">
      <label className="label" htmlFor="f-paste">
        The whole text in one go
        <span className="hint">
          Paste the raise's .md file, or its text from "## Summary" on. It fills every field below.
        </span>
      </label>
      <textarea
        id="f-paste"
        className="field mono mt-1.5 min-h-[120px] text-[13px] leading-[1.5]"
        rows={6}
        spellCheck={false}
        value={text}
        // The next paste replaces what is here.
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => read(e.target.value)}
      />
      <p className="hint m-0 mt-1.5">
        The goals, closing date, Safe, address and categories in a file are not read here.
      </p>
      {error && (
        <Status kind="err" className="mt-2.5">
          Nothing was filled in: {error}.
        </Status>
      )}
      {done && !error && (
        <Status kind="ok" className="mt-2.5 flex flex-wrap items-center justify-between gap-3">
          <span>Filled in: {done.said}. Nothing is saved yet.</span>
          <Button
            variant="ghost"
            sm
            onClick={() => {
              onDraft(done.before);
              setDone(null);
              setText("");
            }}
          >
            Undo
          </Button>
        </Status>
      )}
    </div>
  );
}
