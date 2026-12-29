/** The initiative editor (InitiativeForm) for a raise: the same page, fields, checks and
 * preview, with a budget and questions in place of sections and milestones. */
import { useMemo, useState } from "react";
import { ArrowLeft, Send } from "lucide-react";
import { minimumOf } from "@shared/raise";
import { type BudgetTag, budgetTags, RAISE_HEADINGS, type RaiseBody } from "@shared/raise-body";
import ChecksCard from "~/components/initiative-form/ChecksCard";
import { FindingsProvider, firstOnPage, focusField } from "~/components/initiative-form/findings";
import FormField from "~/components/initiative-form/FormField";
import FormGroup from "~/components/initiative-form/FormGroup";
import { FormGrid } from "~/components/initiative-form/InitiativeForm";
import RaiseText from "~/components/raise/RaiseText";
import { Button } from "~/components/ui/Button";
import { Input, Textarea } from "~/components/ui/Field";
import Status from "~/components/ui/Status";
import { errorMessage } from "~/lib/api";
import type { Initiative, PageRaise } from "~/lib/api-types";
import { usdShort } from "~/lib/format";
import {
  checkRaise,
  emptyLine,
  fromRaise,
  type RaiseDraft,
  type RaisePayload,
  raisePayload,
} from "./raise-draft";
import RaisePaste from "./RaisePaste";
import { LineRows, QuestionRows } from "./Rows";

const SAVE = "Save as a new revision";

const NOTES: [keyof RaiseDraft["notes"], string, string][] = [
  ["goal", "Progress box", "until the minimum is reached"],
  ["goalReached", "Progress box", "after that, until the last goal before the maximum"],
  ["pledge", "Pledge card", "until the minimum is reached"],
  ["pledgeReached", "Pledge card", "after that"],
  ["donate", "Donate card", "until the minimum is reached"],
  ["donateReached", "Donate card", "after that"],
];

/** The draft's body with the logos the page has now; a new team's comes with the save. */
function withLogos(body: RaiseBody, stored: RaiseBody): RaiseBody {
  const cids = new Map(budgetTags(stored).map((t) => [t.name, t.logoCid]));
  const add = <T extends { tags: BudgetTag[] }>(x: T): T => ({
    ...x,
    tags: x.tags.map(({ name }) => ({ name, logoCid: cids.get(name) })),
  });
  const lines = (b: RaiseBody["budget"]) => b.map((l) => ({ ...add(l), items: l.items.map(add) }));
  return {
    ...body,
    budget: lines(body.budget),
    ...(body.example ? { example: { ...body.example, budget: lines(body.example.budget) } } : {}),
  };
}

export default function RaiseForm(
  { r, raise, body: stored, onSave, asideTop, asideBottom, footer }: {
    r: Pick<Initiative, "title" | "summary" | "status" | "approvedAt">;
    raise: PageRaise;
    body: RaiseBody;
    /** Throws to show why nothing was saved. */
    onSave: (payload: RaisePayload) => Promise<void>;
    asideTop?: React.ReactNode;
    asideBottom?: React.ReactNode;
    footer?: React.ReactNode;
  },
) {
  const [draft, setDraft] = useState(() => fromRaise(r, raise, stored));
  const [submitted, setSubmitted] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [alert, setAlert] = useState("");
  const checks = useMemo(() => checkRaise(draft, submitted), [draft, submitted]);
  const set = (patch: Partial<RaiseDraft>) => {
    setAlert("");
    setDraft((d) => ({ ...d, ...patch }));
  };
  const setExample = (patch: Partial<RaiseDraft["example"]>) =>
    set({ example: { ...draft.example, ...patch } });

  const top = () => globalThis.scrollTo?.({ top: 0, behavior: "smooth" });
  const jump = (field: string) => {
    setPreviewing(false);
    setTimeout(() => focusField(field), 0);
  };

  /** The page this draft makes, or null with every problem marked on its field. */
  const ready = () => {
    if (checks.body) return checks.body;
    setSubmitted(true);
    setPreviewing(false);
    const first = checkRaise(draft, true).errors.map((e) => e.field).filter(Boolean);
    setTimeout(() => {
      const at = firstOnPage(first);
      if (at) focusField(at);
    }, 0);
    return null;
  };

  async function save() {
    if (busy || !ready()) return;
    setBusy(true);
    setAlert("");
    try {
      await onSave(raisePayload(draft));
    } catch (e) {
      setAlert(errorMessage(e));
      setPreviewing(false);
      top();
    } finally {
      setBusy(false);
    }
  }

  const area = (
    field: "intro" | "why" | "how",
    rows: number,
  ) => (
    <FormField field={field} label={RAISE_HEADINGS[field]} required className="mt-7 first:mt-5">
      <Textarea
        className="[field-sizing:content]"
        rows={rows}
        value={draft[field]}
        onChange={(e) => set({ [field]: e.target.value })}
      />
    </FormField>
  );

  const main = (
    <>
      {alert && <div className="alert" role="alert">{alert}</div>}
      <form
        className="flex flex-col"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT") {
            e.preventDefault();
          }
        }}
      >
        <RaisePaste draft={draft} onDraft={set} />

        <FormGroup title="The page fields">
          The title, and the short summary on the board card.
        </FormGroup>
        <FormField field="title" label="Title" required>
          <Input value={draft.title} onChange={(e) => set({ title: e.target.value })} />
        </FormField>
        <FormField field="summary" label="Short summary" required>
          <Textarea
            className="[field-sizing:content]"
            rows={3}
            value={draft.summary}
            onChange={(e) => set({ summary: e.target.value })}
          />
        </FormField>
        {draft.draft !== null && (
          <FormField
            field="draft"
            label="Draft banner"
            hint="Shown at the top of the page while the text isn't final. Empty for none."
          >
            <Textarea
              className="[field-sizing:content]"
              rows={2}
              value={draft.draft}
              onChange={(e) => set({ draft: e.target.value })}
            />
          </FormField>
        )}

        <FormGroup title="The text">Bold, links and lists are welcome inside a field.</FormGroup>
        {area("intro", 6)}
        {area("why", 12)}

        <FormGroup title={RAISE_HEADINGS.budget}>
          The budget at the minimum: a row per line, with its total on the right.
        </FormGroup>
        <LineRows
          rows={draft.budget}
          onChange={(budget) => set({ budget })}
          p="line"
          field="budget"
          above
        />
        <FormField field="budget_note" label="Note under the table">
          <Textarea
            className="[field-sizing:content]"
            rows={2}
            value={draft.budgetNote}
            onChange={(e) => set({ budgetNote: e.target.value })}
          />
        </FormField>

        <FormGroup title="Example of a larger total">
          Optional. A second table, marked as hypothetical, with a * after each amount. A line named
          "All of the above" gets no *.
        </FormGroup>
        {draft.example.on
          ? (
            <>
              <FormField field="ex_usd" label="Total (USD)" required>
                <Input
                  className="mono max-w-[220px] text-[14px]"
                  placeholder="$6,000,000"
                  value={draft.example.usd}
                  onChange={(e) => setExample({ usd: e.target.value })}
                />
              </FormField>
              <LineRows
                rows={draft.example.budget}
                onChange={(budget) => setExample({ budget })}
                p="ex"
                field="example"
              />
              <FormField
                field="ex_note"
                label="Note under the table"
                hint="The page puts a * before it."
              >
                <Textarea
                  className="[field-sizing:content]"
                  rows={3}
                  value={draft.example.note}
                  onChange={(e) => setExample({ note: e.target.value })}
                />
              </FormField>
              <Button
                variant="ghost"
                sm
                className="mt-3 self-start"
                onClick={() => setExample({ on: false })}
              >
                Remove the example
              </Button>
            </>
          )
          : (
            <Button
              variant="ghost"
              sm
              className="mt-3 self-start"
              onClick={() =>
                setExample({
                  on: true,
                  budget: draft.example.budget.length ? draft.example.budget : [emptyLine()],
                })}
            >
              Add an example
            </Button>
          )}

        <FormGroup title="After the budget">A numbered list becomes numbered steps.</FormGroup>
        {area("how", 10)}

        <FormGroup title={RAISE_HEADINGS.questions}>Each question opens on its answer.</FormGroup>
        <QuestionRows rows={draft.questions} onChange={(questions) => set({ questions })} />

        <FormGroup title="Notes on the cards">
          One or two sentences each. Empty for none. They are not part of the revision history.
        </FormGroup>
        {NOTES.map(([key, label, when]) => (
          <FormField
            key={key}
            field={`note_${key}`}
            label={`${label}, ${when}`}
          >
            <Input
              value={draft.notes[key]}
              onChange={(e) => set({ notes: { ...draft.notes, [key]: e.target.value } })}
            />
          </FormField>
        ))}

        <Button type="submit" variant="primary" className="mt-6 w-full" loading={busy}>
          <Send className="size-4" />
          {SAVE}
        </Button>
        {submitted && checks.errors.length > 0 && (
          <p className="m-0 mt-2.5 text-center small text-[#ffd7d6]" role="status">
            {checks.errors.length === 1
              ? "One thing needs fixing, marked above."
              : `${checks.errors.length} things need fixing, marked above.`}
          </p>
        )}
        {footer}
      </form>
    </>
  );

  return (
    <FindingsProvider value={checks.byField}>
      {previewing && checks.body && (
        <div className="mt-4">
          <Status kind="wait" className="flex flex-wrap items-center justify-between gap-3">
            <span>Preview of the page's text. Nothing is saved yet.</span>
            <span className="flex flex-wrap items-center gap-2">
              <Button variant="ghost" sm onClick={() => setPreviewing(false)}>
                <ArrowLeft className="size-3.5" />Back to editing
              </Button>
              <Button variant="primary" sm loading={busy} onClick={() => void save()}>
                {!busy && <Send className="size-3.5" />}
                {SAVE}
              </Button>
            </span>
          </Status>
          <h1 className="m-0 mt-6 font-inter-tight text-[clamp(28px,4vw,44px)] font-bold leading-[1.1] tracking-[-.02em]">
            {draft.title}
          </h1>
          <div className="max-w-[760px]">
            <RaiseText
              body={withLogos(checks.body, stored)}
              minimum={usdShort(minimumOf(raise))}
            />
          </div>
        </div>
      )}
      <div hidden={previewing}>
        <FormGrid
          main={main}
          aside={
            <>
              {asideTop && (
                <div className="contents max-[960px]:order-first max-[960px]:block">{asideTop}</div>
              )}
              <ChecksCard
                checks={checks}
                submitted={submitted}
                failed={submitted}
                scope="edit"
                onJump={jump}
                onPreview={() => {
                  if (!ready()) return;
                  setPreviewing(true);
                  top();
                }}
              />
              {asideBottom}
            </>
          }
        />
      </div>
    </FindingsProvider>
  );
}
