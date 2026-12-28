import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ExternalLink } from "lucide-react";
import { motion } from "motion/react";
import { useRowMotion } from "~/components/board/Shuffle";
import BoardSearch from "~/components/board/BoardSearch";
import CategoryFilter from "~/components/board/filters/CategoryFilter";
import { DonateStandIn } from "~/components/board/InitiativeCard";
import type { Suggestion } from "~/components/donate/DonateWidget";
import {
  type BoardView,
  cardSearchRank,
  DEFAULT_VIEW,
  facetCounts,
  isFiltered,
  matches,
  rankBySearch,
} from "~/lib/board-view";
import CategoryDot from "~/components/ui/CategoryDot";
import Reveal from "~/components/ui/Reveal";
import InitiativeVideo from "~/components/ui/InitiativeVideo";
import type { NextTierEntry } from "~/hooks/use-vote";
import type { Card } from "~/lib/api-types";
import { usd, usdGap, usdShort, usdShortUp } from "~/lib/format";
import { lazyPart } from "~/lib/lazy-part";
import { openPledgeRequest } from "~/lib/support";
import { cn } from "~/lib/utils";
import type { JumpUsd } from "~/lib/threat-queue";
import type { LockInUsd, LockInView } from "~/lib/lock-in-work";
import { dollars } from "~/lib/vote-results";
import type { AiSearchResult } from "../../../shared/ai-search";
import { type Tier, tierName, TIERS } from "../../../shared/vote/ballot";
import { initiativePath } from "@shared/initiative-path";

const { Component: DonateWidget } = lazyPart(
  () => import("~/components/donate/DonateWidget"),
  DonateStandIn,
);
const { Component: TestDonate } = lazyPart(
  () => import("~/components/vote/TestDonate"),
  DonateStandIn,
);

export type GiveRow = {
  card: Card;
  /** What it asks the pool for on-chain, in dollars (its cost in the tally); absent while
   * the asks are being worked out. */
  askUsd?: number;
  /** Whole dollars covering the exact ask, before display rounding. */
  coverUsd?: number;
  /** Below the tier settling now: the donation that moves it up a tier. */
  entry?: NextTierEntry;
  /** In the tier settling now: a checked donation elsewhere that pushes it out, in
   * whole dollars. Null means none found, not safe; absent while not known. */
  threat?: number | null;
  /** Where TheDAO's ballot has it now, if anywhere. */
  now?: Tier;
};

/** The list's tabs: every row, those locked in already, by the tier each is in if the vote
 * ended now (not locked in), and those in none. */
type GiveTab = "all" | "locked" | Tier | "out";

/** Preserve the prior order while certificates are pending, and break equal-amount ties. */
const threatRank = (r: GiveRow) =>
  r.threat === undefined ? Infinity : r.threat === null ? Number.MAX_VALUE : r.threat;

/** Use the cheaper way to secure funding, consistently for the figure and its order. */
function greenFigure(r: GiveRow, lock?: LockInUsd): { kind: "lock" | "fund"; usd?: number } {
  if (!lock) return { kind: "lock" };
  const cover = r.coverUsd ?? (r.askUsd !== undefined ? Math.ceil(r.askUsd) : undefined);
  return lock.kind === "covered" || (cover !== undefined && cover <= lock.usd)
    ? { kind: "fund", usd: cover ?? lock.usd }
    : { kind: "lock", usd: lock.usd };
}

/** The gap in whole dollars; null when no donation alone gets it there. */
export const gapUsd = (e: NextTierEntry) => (e.gap === null ? null : dollars(e.gap));
/** A row's gap in whole dollars; null for a row ahead in its tier, or out of reach. */
const rowGap = (r: GiveRow) => (r.entry ? gapUsd(r.entry) : null);

/** What a donation does to the others, in one word, when it does one thing to all of
 * them: only pushes them out ("drops", red), only brings them in ("brings in", green);
 * otherwise, any moved or a mix, it "moves" them (yellow). */
export function knockOnVerb(
  e: { comesIn: unknown[]; moves: unknown[]; dropsOut: unknown[] },
): { verb: string; tone: string } {
  if (!e.moves.length && !e.comesIn.length) return { verb: "drops", tone: "text-[#ff8a88]" };
  if (!e.moves.length && !e.dropsOut.length) {
    return { verb: "brings in", tone: "text-[#a7e3a5]" };
  }
  return { verb: "moves", tone: "text-vote-pale" };
}

/** Who else a donation moves: who comes in (green), moves to another tier (yellow, up or
 * down) or drops out (red). */
function knockOnLines(entry: NextTierEntry) {
  return [
    ...entry.comesIn.map((o) => ({
      slug: o.slug,
      mark: "+",
      tone: "text-[#a7e3a5]",
      what: `comes into ${tierName(o.tier)}`,
    })),
    ...entry.moves.map((o) => ({
      slug: o.slug,
      mark: TIERS.indexOf(o.to) < TIERS.indexOf(o.from) ? "↑" : "↓",
      tone: "text-vote-pale",
      what: `${tierName(o.from)} → ${tierName(o.to)}`,
    })),
    ...entry.dropsOut.map((o) => ({
      slug: o.slug,
      mark: "↓",
      tone: "text-[#ff8a88]",
      what: `drops out of ${tierName(o.tier)}`,
    })),
  ];
}

/** How long a row's figure takes to count to a new value. */
const COUNT_MS = 800;

/** A number shown counting to `target` over `ms` (eased), from where it was; at once on
 * the first render and with reduced motion. */
function useCountTo(target: number, ms: number): number {
  const [shown, setShown] = useState(target);
  const at = useRef(target);
  useEffect(() => {
    const from = at.current;
    const still = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (from === target || ms <= 0 || still || typeof requestAnimationFrame !== "function") {
      at.current = target;
      setShown(target);
      return;
    }
    const start = performance.now();
    let id = 0;
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / ms);
      const v = from + (target - from) * (1 - (1 - t) ** 3);
      at.current = v;
      setShown(v);
      if (t < 1) id = requestAnimationFrame(step);
    };
    id = requestAnimationFrame(step);
    return () => cancelAnimationFrame(id);
  }, [target, ms]);
  return shown;
}

/** Whole dollars, as the donate form's amounts: "$500", "$12,340". */
const wholeUsd = (n: number) => "$" + Math.round(n).toLocaleString("en-US");

/** The amount picked in an open row's form, whole dollars; undefined when none is. */
const pickedUsd = (amount: number | undefined) =>
  amount !== undefined && Number.isFinite(amount) && amount > 0 ? Math.round(amount) : undefined;

/** A row below the tier settling now, open, with an amount picked other than its first
 * step: what that amount does. The steps are the donations that get it into each tier
 * above it, lowest first. */
function gapSentence(
  picked: number,
  steps: { usd: number; tier: Tier }[],
  cover: number | undefined,
): React.ReactNode {
  const amt = (n: number) => <b className="font-semibold text-white">{wholeUsd(n)}</b>;
  if (cover !== undefined && picked >= cover) {
    return <>A donation of {amt(picked)} funds it in full, with nothing from the pool.</>;
  }
  const reached = steps.filter((x) => x.usd <= picked).at(-1);
  const next = steps.find((x) => x.usd > picked);
  const then = next && (
    <>
      ; {amt(next.usd)} brings it into{" "}
      <span className="whitespace-nowrap">{tierName(next.tier)}</span>
    </>
  );
  return reached
    ? (
      <>
        A donation of {amt(picked)} to it brings it into{" "}
        <span className="whitespace-nowrap">{tierName(reached.tier)}</span>{" "}
        if the vote ended now{then}.
      </>
    )
    : (
      <>
        A donation of {amt(picked)} to it lowers what it asks of the pool
        {cover !== undefined && <>{" "}to {wholeUsd(cover - picked)}</>}
        {then}.
      </>
    );
}

/** A row in the tier settling now, open: what the amount picked in its form does (the
 * figure's amount when none is). Only the certified amount is said to lock it in. */
function lockSentence(
  r: GiveRow,
  amount: number | undefined,
  { name, figure, lockAmount, cover, suggested }: {
    /** The tier settling now. */
    name: string;
    figure: { kind: "lock" | "fund"; usd?: number };
    lockAmount?: number;
    cover?: number;
    suggested?: Suggestion[];
  },
): React.ReactNode {
  const amt = (n: number) => <b className="font-semibold text-white">{wholeUsd(n)}</b>;
  const tier = <span className="whitespace-nowrap">{name}</span>;
  const locks = (n: number) => (
    <>
      A donation of {amt(n)} to it locks it into {tier}{" "}
      against any single donation to another initiative, with the current votes, pool and asks.
    </>
  );
  const picked = pickedUsd(amount);
  if (picked === undefined) {
    if (figure.usd === undefined) return <>Working out the donation that locks it into {tier}…</>;
    if (figure.usd === 0) {
      return (
        <>
          It is locked into{" "}
          {tier}: no single donation to another initiative moves it out, with the current votes,
          pool and asks.
        </>
      );
    }
    return figure.kind === "fund"
      ? <>A donation of {amt(figure.usd)} funds it in full, with nothing from the pool.</>
      : locks(figure.usd);
  }
  if (cover !== undefined && picked >= cover) {
    return <>A donation of {amt(picked)} funds it in full, with nothing from the pool.</>;
  }
  if (picked === lockAmount) return locks(picked);
  const chip = suggested?.find((x) => x.usd === picked && !r.entry);
  const left = cover !== undefined ? cover - picked : undefined;
  return (
    <>
      A donation of {amt(picked)} to it lowers what it asks of the pool
      {left !== undefined && <>{" "}to {wholeUsd(left)}</>}
      {chip?.note
        ? `; ${chip.note}.`
        : lockAmount !== undefined && picked < lockAmount
        ? <>; {amt(lockAmount)} locks it into {tier}.</>
        : "."}
    </>
  );
}

/** Gaps to a tier and lock-in figures: a change between the two flips the pill over. */
const family = (kind: "gap" | "lock" | "fund") => kind === "gap" ? "gap" : "green";

/**
 * A row's figure, money it still misses (negative): the gap to the next tier (red), or in
 * the tier settling now a certified lock-in amount (grey). The pill is always there and counts
 * to its new value; a closed gap counts down to $0, then flips over and counts to its
 * lock-in amount. A lock-in figure not worked out yet reads −$0 until it is; one locked in
 * already has no pill, only the words. The title and donation button keep the exact
 * amount that was certified.
 */
export function RowFigure(
  { kind, usd: value, to, name }: {
    kind: "gap" | "lock" | "fund";
    /** Undefined while a green figure is being worked out. */
    usd: number | null | undefined;
    /** The tier the gap is to. */
    to?: string;
    /** The tier settling now. */
    name: string;
  },
) {
  const [view, setView] = useState({ kind, value });
  const [flip, setFlip] = useState(0);
  const was = useRef({ kind, value });
  // The gap's tier, kept while it counts down after the gap is gone.
  const lastTo = useRef(to);
  if (to) lastTo.current = to;
  useEffect(() => {
    const before = was.current;
    was.current = { kind, value };
    if (family(before.kind) === family(kind)) return setView({ kind, value });
    const still = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (before.kind === "gap" && !still) {
      // Closed: down to $0 first, then over to green.
      setView({ kind: "gap", value: 0 });
      const t = setTimeout(() => {
        setFlip((f) => f + 1);
        setView({ kind, value });
      }, COUNT_MS);
      return () => clearTimeout(t);
    }
    setFlip((f) => f + 1);
    setView({ kind, value });
  }, [kind, value]);
  const n = useCountTo(typeof view.value === "number" ? view.value : 0, COUNT_MS);
  // What someone may donate: rounded up, three digits from $100k (#151).
  const shown = n > 0.5 ? usdGap(n) : "$0";
  const known = typeof view.value === "number";
  return (
    <span
      data-figure={view.kind}
      // On hover, a few words with the exact amount.
      title={!known
        ? undefined
        : view.kind === "gap"
        ? view.value! > 0
          ? `${wholeUsd(view.value!)} brings it into ${to ?? lastTo.current}`
          : undefined
        : view.kind === "fund"
        ? `${wholeUsd(view.value!)} funds it`
        : view.value === 0
        ? `Already in ${name}, locked in`
        : `Already in ${name}, ${wholeUsd(view.value!)} locks it in`}
      className="flex flex-none items-center gap-1.5 whitespace-nowrap [perspective:400px]"
    >
      {!(view.kind === "lock" && view.value === 0 && n <= 0.5) && (
        <b
          key={flip}
          className={cn(
            // At least five characters wide, so counting doesn't jolt the row.
            "min-w-[calc(5ch+1rem)] rounded-md px-2 py-[3px] text-center font-inter-tight text-[15px] font-bold text-white tnum",
            // Red: money missing to move up a tier. Grey: in the tier settling now, what
            // would lock it in there.
            view.kind === "gap" ? "bg-[#c22d2b]" : "bg-white/[.22]",
            flip > 0 && "motion-safe:animate-figure-flip",
          )}
        >
          −{shown}
        </b>
      )}
      {
        // The words after the pill keep one width, so every pill lines up.
      }
      {view.kind === "gap"
        ? <small className="w-[58px] text-[12px] text-white/65">to {to ?? lastTo.current}</small>
        : (
          <small className="w-[58px] whitespace-normal text-[12px] text-white/65">
            {view.kind === "fund"
              ? "to be funded"
              : view.value === 0
              ? "locked in"
              : "to lock it in"}
          </small>
        )}
    </span>
  );
}

/** The list the row's "moves N other initiatives" opens. */
function KnockOnList(
  { lines, titleOf }: {
    lines: ReturnType<typeof knockOnLines>;
    titleOf: (slug: string) => string;
  },
) {
  return (
    <ul className="m-0 flex list-none flex-col gap-1.5 rounded-[10px] bg-black/[.16] px-3 py-2.5">
      {lines.map((l) => (
        <li key={l.slug} className="flex items-center gap-2 text-[13px] leading-snug">
          <b aria-hidden="true" className={cn("w-4 flex-none text-center", l.tone)}>
            {l.mark}
          </b>
          <i className="min-w-0 flex-1 truncate text-white">{titleOf(l.slug)}</i>
          <span className="flex-none text-white/65">{l.what}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * The vote results' call to action: every open initiative in one list, each with the money
 * it still misses as a negative figure, smallest first: below the tier settling now, in
 * red, what moves it up a tier (into B-Tier when it isn't funded); in it, in grey, what locks it in
 * against any single donation elsewhere, or funds it in full if that costs less. Tabs pick
 * all, those locked in already, those in S-Tier, A-Tier or B-Tier if the vote ended now,
 * or those in none. Rows locked in already and those no donation alone moves up share
 * one expansion link at the end (an open row stays). Opening one shows the donate form,
 * starting from that amount; what it would change is previewed on TheDAO's ballot beside it.
 */
/** The share of the goal raised, from what it still needs: floored, so it
 * says 100% only once nothing is left. */
function raisedPct(goalUsd: number, needUsd: number): number {
  return Math.min(100, Math.max(0, Math.floor((1 - needUsd / goalUsd) * 100)));
}

export default function GiveList(
  {
    tier,
    rows,
    open,
    onOpen,
    onAmount,
    effect,
    canDonate,
    example,
    test,
    stale,
    onDonated,
    yours,
    search = {},
    steps,
    onGreenOrder,
    jumps,
    lockIn,
    locks,
    shownLocks,
    amount,
  }: {
    /** The tier settling now. */
    tier: Tier;
    /** In any order: sorted here. Undefined while the figures are worked out. */
    rows: GiveRow[] | undefined;
    open?: string;
    onOpen: (slug: string | undefined) => void;
    onAmount: (usd: number) => void;
    /** What the amount picked would do, under the form. */
    effect?: React.ReactNode;
    /** Donations are on (the board's flags). */
    canDonate: boolean;
    /** An example page: the donate form shows, but nothing is donated from it. */
    example?: boolean;
    /** A test round: donations are test dollars on Sepolia, minted to the initiative's
     * account (`badge`: the voter's, for a gas top-up), never real money. */
    test?: { badge?: number };
    /** The figures are from before the latest change on-chain, being worked out again. */
    stale?: boolean;
    /** A donation went through on a row: its initiative and dollars. */
    onDonated?: (slug: string, usd: number) => void;
    /** What this visitor gave each initiative from the page (#100), said on its open row. */
    yours?: ReadonlyMap<string, number>;
    /** The board's AI search flags: the box offers AI only while it is on. */
    search?: { ai?: boolean; aiAuto?: boolean };
    /** For the open row, when the page could work them out: the donation that gets it
     * into each tier above it, lowest first. The donate form suggests them all. */
    steps?: { usd: number; tier: Tier }[];
    /** The green rows shown and the others (slugs, each in display order), each time
     * either changes: the page works out their jumps in that order. */
    onGreenOrder?: (visible: string[], rest: string[]) => void;
    /** Green rows' jumps on the current figures, by slug: the donate form suggests them.
     * A green row absent from it is still being worked out; undefined when the page can't
     * work them out (no tally inputs). */
    jumps?: Map<string, JumpUsd[]>;
    /** A certificate for the open proposal, on the current complete tally inputs. */
    lockIn?: LockInView;
    /** Certificates on the same input snapshot: the green rows' donation buttons. */
    locks?: ReadonlyMap<string, LockInUsd | undefined>;
    /** The green figures shown, and their order: the last whole batch of certificates,
     * kept while new inputs are being worked out (as the red gaps are), so they change
     * all together. */
    shownLocks?: ReadonlyMap<string, LockInUsd | undefined>;
    /** The open row's amount in its donate form: "Pledge instead" opens the pledge form with it. */
    amount?: number;
  },
) {
  const name = tierName(tier);
  const rowMotion = useRowMotion();
  const [showAll, setShowAll] = useState(false);
  /** The row whose "moves N other initiatives" list is open. */
  const [knock, setKnock] = useState<string>();
  // The ballot editor's search (keywords, or AI) and category filter, over the list.
  const [view, setView] = useState<BoardView>({ ...DEFAULT_VIEW });
  const [aiResult, setAiResult] = useState<AiSearchResult | null>(null);
  const [asking, setAsking] = useState(false);
  const ai = Boolean(aiResult?.scores.length);
  // While the AI order is on, the model ranked everything: the words stop filtering, but
  // the rows they match still come first, title matches first (#145).
  const shownView = useMemo(
    () => (ai || (search.aiAuto && asking) ? { ...view, q: "" } : view),
    [view, ai, asking, search.aiAuto],
  );
  const all = useMemo(() => rows ?? [], [rows]);
  const titles = useMemo(
    () => new Map(all.map((r) => [r.card.initiative.slug, r.card.initiative.title])),
    [all],
  );
  const titleList = useMemo(() => [...titles.values()], [titles]);
  const titleOf = (slug: string) => titles.get(slug) ?? slug;
  const counts = useMemo(() => facetCounts(all.map((r) => r.card), shownView), [all, shownView]);
  const filtered = isFiltered(shownView);
  // AI asked as the visitor types: about to filter, so the list doesn't fold meanwhile.
  const aiAsking = Boolean(search.aiAuto && asking);
  const found = all.filter((r) => matches(r.card, shownView));
  // Closest first; with the AI order on, the best matches first.
  const score = new Map(aiResult?.scores.map(({ id, score }) => [id, score]) ?? []);
  const of = (r: GiveRow) => score.get(r.card.initiative.id) ?? -1;
  /** Each group in search order once words are typed; its own order among equals. */
  const searched = (rows: GiveRow[]) =>
    rankBySearch(rows, view.q, (r) => cardSearchRank(view.q, r.card), ai ? of : undefined);
  const lockFor = (r: GiveRow) =>
    stale
      ? undefined
      : r.card.initiative.slug === open && lockIn?.status === "ready"
      ? lockIn.value
      : locks?.get(r.card.initiative.slug);
  // A row whose proof couldn't be finished shows what funds it in full: always true.
  const shownFor = (r: GiveRow): LockInUsd | undefined => {
    const slug = r.card.initiative.slug;
    if (!shownLocks?.has(slug)) return undefined;
    const cover = r.coverUsd ?? (r.askUsd !== undefined ? Math.ceil(r.askUsd) : undefined);
    return shownLocks.get(slug) ??
      (cover !== undefined ? { kind: "covered", usd: cover } : undefined);
  };
  /** A green row's figure in whole dollars; undefined while it is $0 or not known. */
  const greenUsd = (r: GiveRow) => {
    const amount = greenFigure(r, shownFor(r)).usd;
    return amount !== undefined && amount > 0 ? amount : undefined;
  };
  /** Already locked into the tier settling now: no donation keeps it there. */
  const lockedIn = (r: GiveRow) => {
    const lock = !r.entry ? shownFor(r) : undefined;
    return lock?.kind === "tier" && lock.usd === 0;
  };
  const tabOf = (r: GiveRow): Exclude<GiveTab, "all"> => lockedIn(r) ? "locked" : r.now ?? "out";
  /** One list: what each row still misses, smallest first. Then rows in
   * the tier settling now not worked out yet, those locked in already (or, until worked
   * out, with no donation elsewhere found that pushes them out), and last those out of
   * reach. */
  const group = (r: GiveRow) =>
    r.entry
      ? rowGap(r) === null ? 3 : 0
      : lockedIn(r)
      ? 2
      : greenUsd(r) !== undefined
      ? 0
      : shownFor(r) === undefined && r.threat === null
      ? 2
      : 1;
  const amountOf = (r: GiveRow) => (r.entry ? rowGap(r) : greenUsd(r)) ?? 0;
  const compare = (a: GiveRow, b: GiveRow) =>
    group(a) - group(b) || amountOf(a) - amountOf(b) ||
    (group(a) === 3 ? a.card.initiative.title.localeCompare(b.card.initiative.title) : 0) ||
    Number(Boolean(a.entry)) - Number(Boolean(b.entry)) || threatRank(a) - threatRank(b) || 0;
  const [tab, setTab] = useState<GiveTab>("all");
  const tabCounts = new Map<GiveTab, number>([["all", found.length]]);
  for (const r of found) tabCounts.set(tabOf(r), (tabCounts.get(tabOf(r)) ?? 0) + 1);
  const inTab = found.filter((r) => tab === "all" || tabOf(r) === tab);
  const sorted = searched([...inTab].sort((a, b) => ai ? 0 : compare(a, b)));
  const searching = filtered || ai || aiAsking;
  const expanded = showAll || searching || tab !== "all";
  // Folded until asked for: those locked in already and those out of reach (an open row
  // stays).
  const shown = expanded
    ? sorted
    : sorted.filter((r) => group(r) < 2 || r.card.initiative.slug === open);
  // A tab shows all its rows: no link.
  const moreCount = tab !== "all"
    ? 0
    : sorted.filter((r) => group(r) >= 2 && r.card.initiative.slug !== open).length;
  // The page works out the green rows shown first, then the others, in list order.
  const greenShown = new Set(shown.filter((r) => !r.entry).map((r) => r.card.initiative.slug));
  const visibleKey = shown.filter((r) => !r.entry).map((r) => r.card.initiative.slug).join("\n");
  const restKey = all.filter((r) => !r.entry && !greenShown.has(r.card.initiative.slug))
    .sort(compare)
    .map((r) => r.card.initiative.slug).join("\n");
  const onGreenOrderRef = useRef(onGreenOrder);
  onGreenOrderRef.current = onGreenOrder;
  useEffect(() => {
    const split = (k: string) => (k ? k.split("\n") : []);
    onGreenOrderRef.current?.(split(visibleKey), split(restKey));
  }, [visibleKey, restKey]);
  const tabs: { id: GiveTab; label: string }[] = [
    { id: "all", label: "All" },
    { id: "locked", label: "Locked in" },
    ...TIERS.map((t) => ({ id: t, label: tierName(t) })),
    { id: "out", label: "Not included" },
  ];

  return (
    <section aria-labelledby="give-heading" className="min-w-0">
      <h2
        id="give-heading"
        className="m-0 font-inter-tight text-[20px] font-semibold leading-tight tracking-[-.01em] text-white"
      >
        What it takes to move up
      </h2>
      <p className="m-0 mt-1.5 text-[14px] leading-snug text-white/65">
        {name}{" "}
        is the tier settling now. Donations count in the next tally: the number is what each
        initiative still misses to move up a tier if the vote ended now. In{" "}
        {name}, it is what locks it in against any single donation elsewhere, with the current
        votes, pool and asks, or funds it in full if that costs less.
      </p>
      {rows !== undefined && rows.length > 0 && (
        <div className="mt-4">
          <div className="mb-3 flex min-h-7 items-center gap-2 px-1">
            <span className="text-[12px] uppercase tracking-[.08em] text-white/55">
              Open initiatives
            </span>
            <span className="whitespace-nowrap text-[12px] text-white/40 tnum">
              {filtered || ai ? `${found.length} of ` : ""}
              {all.length} {all.length === 1 ? "initiative" : "initiatives"}
            </span>
            <div className="ml-auto shrink-0">
              <CategoryFilter
                value={view.cats}
                counts={counts.cats}
                onChange={(cats) => setView((v) => ({ ...v, cats }))}
                align="end"
                className="max-[641px]:h-7 max-[641px]:gap-1.5 max-[641px]:pl-2 max-[641px]:pr-1.5 max-[641px]:text-[12px]"
              />
            </div>
          </div>
          <BoardSearch
            compact
            view={view}
            onFilter={(next) => setView((v) => ({ ...v, ...next }))}
            aiEnabled={Boolean(search.ai)}
            aiAuto={Boolean(search.aiAuto)}
            titles={titleList}
            active={ai}
            onResults={setAiResult}
            onAsking={setAsking}
          />
          <div
            role="tablist"
            aria-label="Which initiatives"
            className="mt-3 flex flex-wrap gap-1.5"
          >
            {tabs.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                onClick={() => setTab(t.id)}
                className={cn(
                  "min-h-8 whitespace-nowrap rounded-full border px-3 text-[12.5px] transition-colors",
                  tab === t.id
                    ? "border-white/40 bg-white/10 text-white"
                    : "border-white/15 text-white/75 hover:border-white/30 hover:text-white",
                )}
              >
                {t.label} <span className="text-white/45 tnum">{tabCounts.get(t.id) ?? 0}</span>
              </button>
            ))}
          </div>
        </div>
      )}
      {stale && rows !== undefined && rows.length > 0 && (
        <p role="status" className="m-0 mt-3 text-[13px] text-white/60" data-figures-stale="">
          Something changed on-chain: these figures are being updated.
        </p>
      )}
      {rows === undefined
        ? <p className="mt-5 text-[14px] text-white/55">Working out what each initiative needs…</p>
        : rows.length === 0
        ? <p className="mt-5 text-[14px] text-white/55">No initiative is left open.</p>
        : sorted.length === 0
        ? (
          <p className="px-1 py-6 text-center text-[13px] text-white/45">
            {asking
              ? "Asking AI for the best matches…"
              : found.length > 0
              ? "No initiatives here"
              : "No initiatives match"}
          </p>
        )
        : (
          <ul
            aria-busy={stale || undefined}
            className={cn(
              "m-0 mt-3 flex list-none flex-col gap-1.5 p-0 transition-opacity",
              stale && "opacity-70",
            )}
          >
            {shown.map((r) => {
              const i = r.card.initiative;
              const isOpen = open === i.slug;
              const gap = rowGap(r);
              const to = r.entry && tierName(r.entry.tier);
              const lines = r.entry && gap !== null ? knockOnLines(r.entry) : [];
              const knockOpen = knock === i.slug && isOpen;
              // What it does to the others: drops them (red), brings them in (green) or
              // moves them (yellow).
              const knockKind = r.entry ? knockOnVerb(r.entry) : undefined;
              const cat = i.categories[0];
              const need = r.askUsd;
              // Never more than it still needs: given all of it, it is funded in full.
              const cover = r.coverUsd ?? (need !== undefined ? Math.ceil(need) : undefined);
              const cap = cover !== undefined && cover > 0
                ? {
                  usd: cover,
                  note: "all it still needs: funded in full, nothing from the pool",
                  label: "to be funded",
                }
                : undefined;
              // A green row: the donations at which its number jumps, once worked out (a
              // row with no threat found has none). A red row: what gets it into each tier above it.
              const rowJumps = r.entry ? undefined : jumps?.get(i.slug);
              const lock = lockFor(r);
              const lockAmount = lock?.kind === "tier" && lock.usd > 0 &&
                  cover !== undefined && lock.usd < cover
                ? lock.usd
                : undefined;
              const figure = greenFigure(r, shownFor(r));
              // In the tier settling now the form starts from what locks it in, or funds it
              // in full when that is no dearer (none when it is locked in already).
              const certified = lock && greenFigure(r, lock);
              // A red row's sentence follows the amount picked in its form too.
              const redPicked = r.entry && isOpen ? pickedUsd(amount) : undefined;
              const redSteps = steps?.length
                ? steps
                : r.entry && gap !== null
                ? [{ usd: gap, tier: r.entry.tier }]
                : [];
              const greyPick = lockAmount ??
                (certified?.kind === "fund" && certified.usd ? certified.usd : undefined);
              const working = !r.entry && r.threat !== null && jumps !== undefined &&
                rowJumps === undefined;
              let suggested: Suggestion[] | undefined = !r.entry
                // A jump with no threat found is left out: it isn't proved, and only
                // the lock-in (or funding in full) says a row is safe.
                ? rowJumps?.flatMap((j) =>
                  j.threat === null ? [] : [{
                    usd: j.usd,
                    note: `then a donation of ${
                      usd(j.threat)
                    } elsewhere could move it out of ${name}; smaller donations may also do so`,
                  }]
                )
                : steps?.length
                ? steps.map((x) => ({
                  usd: x.usd,
                  note: `brings it into ${tierName(x.tier)}`,
                  label: `to ${tierName(x.tier)}`,
                }))
                : gap === null
                ? undefined
                : [{ usd: gap, note: `brings it into ${to}`, label: `to ${to}` }];
              if (lockAmount !== undefined) {
                const certified: Suggestion = {
                  usd: lockAmount,
                  label: "to lock it in",
                  note:
                    `locks it into ${name} against any single donation elsewhere, with the current votes, pool and asks`,
                };
                const other = (suggested ?? []).filter((s) => s.usd < lockAmount);
                // Keep all three tier entry amounts. When all four suggestions apply,
                // the form drops the full-funding chip, while retaining its limit.
                suggested = [...other, certified];
              }
              return (
                // Rows glide to their new place when the figures reorder them.
                <motion.li
                  {...rowMotion}
                  key={i.slug}
                  data-give-row={i.slug}
                  className={cn(
                    "scroll-mt-6 rounded-xl border transition-colors",
                    isOpen ? "border-white/25 bg-white/[.07]" : "border-white/[.08] bg-white/[.04]",
                    r.entry && gap === null && !isOpen && "opacity-70",
                  )}
                >
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    aria-controls={`give-${i.slug}`}
                    onClick={() => onOpen(isOpen ? undefined : i.slug)}
                    className="flex min-h-14 w-full cursor-pointer items-center gap-3 rounded-xl px-3.5 py-2.5 text-left outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white/70"
                  >
                    {cat ? <CategoryDot slug={cat} className="flex-none" /> : (
                      <span
                        className="size-2 flex-none rounded-full bg-white/30"
                        aria-hidden="true"
                      />
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[14px] text-white">{i.title}</span>
                      <span className="mt-0.5 block truncate text-[12px] text-white/55 tnum">
                        {need !== undefined && `Needs ${usd(need)} · `}
                        {r.now
                          ? (
                            // Funded if the vote ended now: green, against "not included" in red.
                            <span className="text-[#a7e3a5]" data-now-in="">
                              now in {tierName(r.now)}
                            </span>
                          )
                          : (
                            // Not funded if the vote ended now: red, as the money it misses.
                            <span className="text-[#ff8a88]" data-not-included="">
                              not included
                            </span>
                          )}
                      </span>
                    </span>
                    {r.entry && gap === null
                      ? (
                        <span className="flex-none text-[12.5px] text-white/60">
                          Out of reach for <span className="whitespace-nowrap">{to}</span>
                        </span>
                      )
                      : (
                        <RowFigure
                          kind={r.entry ? "gap" : figure.kind}
                          usd={r.entry ? gap ?? 0 : figure.usd}
                          to={to}
                          name={name}
                        />
                      )}
                    <ChevronDown
                      className={cn(
                        "size-4 flex-none text-white/50 transition-transform",
                        isOpen && "rotate-180",
                      )}
                      aria-hidden="true"
                    />
                  </button>
                  <Reveal show={isOpen} id={`give-${i.slug}`}>
                    <div className="flex flex-col gap-3 px-3.5 pb-4">
                      <InitiativeVideo r={i} className="rounded-xl" />
                      {
                        /* Its page, to read about it before giving: a new tab, so the
                        amount picked here and the preview stay. */
                      }
                      <p className="-mt-1 mb-0 text-[12.5px] text-white/55 tnum">
                        {
                          /* The goal as context, without repeating the row's "Needs"
                          amount: the share of it raised so far. */
                        }
                        {i.goalUsd > 0 && need !== undefined && (
                          <span data-goal="">
                            {raisedPct(i.goalUsd, need)}% of {usdShort(i.goalUsd)} goal raised.
                          </span>
                        )}{" "}
                        <a
                          href={initiativePath(i)}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label={`${i.title}: initiative page`}
                          className="inline-flex items-center gap-1 whitespace-nowrap text-white/70 underline decoration-white/30 underline-offset-[3px] hover:text-white hover:decoration-white/70"
                        >
                          Initiative page
                          <ExternalLink className="size-3.5" aria-hidden="true" />
                        </a>
                      </p>
                      <p className="m-0 text-[13.5px] leading-snug text-white/75">
                        {!r.entry
                          ? (
                            // What the amount picked in the form does; none picked: what
                            // the row's figure says.
                            lockSentence(r, isOpen ? amount : undefined, {
                              name,
                              figure,
                              lockAmount,
                              cover,
                              suggested,
                            })
                          )
                          : gap === null
                          ? (
                            <>
                              No donation alone brings it into {to}{" "}
                              now. It still counts toward its goal.
                            </>
                          )
                          : redPicked !== undefined &&
                              redPicked !== redSteps[0]?.usd
                          ? gapSentence(redPicked, redSteps, cover)
                          : (
                            <>
                              A donation of{" "}
                              <b className="font-semibold text-white">
                                {wholeUsd(steps?.length ? steps[0].usd : gap!)}
                              </b>{" "}
                              to it brings it into{" "}
                              <span className="whitespace-nowrap">
                                {steps?.length ? tierName(steps[0].tier) : to}
                              </span>{" "}
                              if the vote ended now{lines.length === 0 ? "." : (
                                <>
                                  , and{" "}
                                  <span className="whitespace-nowrap">
                                    <button
                                      type="button"
                                      aria-expanded={knockOpen}
                                      aria-controls={`knock-${i.slug}`}
                                      onClick={() => setKnock(knockOpen ? undefined : i.slug)}
                                      className={cn(
                                        "cursor-pointer underline decoration-dotted underline-offset-2 hover:text-white",
                                        knockKind?.tone,
                                      )}
                                    >
                                      {knockKind?.verb} {lines.length === 1
                                        ? "another initiative"
                                        : `${lines.length} other initiatives`}
                                    </button>.
                                  </span>
                                </>
                              )}
                            </>
                          )}
                      </p>
                      {lines.length > 0 && (
                        <Reveal show={knockOpen} id={`knock-${i.slug}`}>
                          <KnockOnList lines={lines} titleOf={titleOf} />
                        </Reveal>
                      )}
                      {isOpen && yours?.get(i.slug) !== undefined && (
                        <p className="m-0 text-[13px] font-semibold text-[#a7e3a5]" data-yours>
                          +{usd(yours.get(i.slug)!)} yours so far.
                        </p>
                      )}
                      {isOpen && working && (
                        <p className="m-0 text-[13px] text-white/60" role="status">
                          Working out what a donation does…
                        </p>
                      )}
                      {test && !example
                        ? (
                          isOpen && (
                            <Suspense fallback={<DonateStandIn />}>
                              <TestDonate
                                slug={i.slug}
                                suggested={suggested}
                                preselect={r.entry ? true : greyPick ?? false}
                                onAmount={onAmount}
                                onDonated={(usd) => onDonated?.(i.slug, usd)}
                                badge={test.badge}
                                accent={r.entry ? "red" : "grey"}
                                cap={cap}
                                lockIn={lockAmount}
                              />
                            </Suspense>
                          )
                        )
                        : canDonate || example
                        ? (
                          isOpen && (
                            <Suspense fallback={<DonateStandIn />}>
                              <DonateWidget
                                initiativeId={i.id}
                                slug={i.slug}
                                safeAddress={i.safeAddress}
                                onConfirmed={(r) =>
                                  r.amountUsd > 0 && onDonated?.(i.slug, r.amountUsd)}
                                suggested={suggested}
                                preselect={r.entry ? true : greyPick ?? false}
                                onAmount={onAmount}
                                example={example}
                                accent={r.entry ? "red" : "grey"}
                                cap={cap}
                                lockIn={lockAmount}
                              />
                            </Suspense>
                          )
                        )
                        : (
                          <p className="m-0 text-[13px] text-white/60">
                            Donations are paused right now.
                          </p>
                        )}
                      {isOpen && (
                        // Pledging instead (#128): the pledge form, on this initiative and
                        // with the amount above. One centred link under the button, saying
                        // why one would (#136).
                        <p className="m-0 text-center text-[12.5px]">
                          <button
                            type="button"
                            aria-haspopup="dialog"
                            onClick={() =>
                              openPledgeRequest(i.id, amount && amount > 0 ? amount : undefined)}
                            className="cursor-pointer text-dao-green/90 underline decoration-dao-green/40 underline-offset-[3px] hover:text-dao-green hover:decoration-dao-green"
                          >
                            Pledge instead to pay only once it's fully funded
                          </button>
                        </p>
                      )}
                      {isOpen && effect}
                    </div>
                  </Reveal>
                </motion.li>
              );
            })}
          </ul>
        )}
      {!searching && moreCount > 0 && (
        <button
          type="button"
          aria-expanded={showAll}
          onClick={() => setShowAll(!showAll)}
          className="mt-2 cursor-pointer text-[13px] text-white/55 underline-offset-2 hover:text-white hover:underline"
        >
          {showAll
            ? "Show fewer"
            : `+ ${moreCount} more ${moreCount === 1 ? "initiative" : "initiatives"}`}
        </button>
      )}
    </section>
  );
}

/** How close counts as "within reach" in the box's summary line. */
const NEAR_USD = 10_000;

/**
 * Beside the round box on the vote results: the call to action at a glance. The three
 * initiatives closest to the tier settling now, each with what it misses (picking one opens
 * it in the list, with the donate form), how many are within $10K of it, and a way down to
 * the whole list.
 */
export function ClosestBox(
  { tier, rows, onPick }: {
    tier: Tier;
    rows: GiveRow[] | undefined;
    onPick: (slug: string) => void;
  },
) {
  const name = tierName(tier);
  // Only those one step below it: a donation moves the others up to a lower tier first.
  const near = (rows ?? []).filter((r) => r.entry?.tier === tier && rowGap(r) !== null)
    .sort((a, b) => rowGap(a)! - rowGap(b)!);
  const within = near.filter((r) => rowGap(r)! <= NEAR_USD).length;
  return (
    <section
      aria-labelledby="closest-heading"
      className="flex flex-col rounded-xl border border-white/15 bg-white/[.04] p-4 text-left"
    >
      <h2
        id="closest-heading"
        className="m-0 font-inter-tight text-[17px] font-semibold tracking-[-.01em] text-white"
      >
        Closest to <span className="whitespace-nowrap">{name}</span>
      </h2>
      {rows === undefined
        ? <p className="m-0 mt-2 text-[13.5px] text-white/55">Working out what each needs…</p>
        : near.length === 0
        ? (
          <p className="m-0 mt-2 text-[13.5px] text-white/55">
            No donation alone brings another initiative into {name} now.
          </p>
        )
        : (
          <>
            <ul className="m-0 mt-3 flex list-none flex-col gap-1.5 p-0">
              {near.slice(0, 3).map((r) => {
                const i = r.card.initiative;
                const cat = i.categories[0];
                return (
                  <li key={i.slug}>
                    <button
                      type="button"
                      onClick={() => onPick(i.slug)}
                      className="flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-lg border border-white/[.08] bg-white/[.04] px-3 py-2 text-left transition-colors hover:border-white/25 hover:bg-white/[.08] focus-visible:outline-2 focus-visible:outline-dao-red"
                    >
                      {cat ? <CategoryDot slug={cat} className="flex-none" /> : (
                        <span
                          className="size-2 flex-none rounded-full bg-white/30"
                          aria-hidden="true"
                        />
                      )}
                      <span className="min-w-0 flex-1 truncate text-[13.5px] text-white">
                        {i.title}
                      </span>
                      <b className="flex-none rounded-md bg-[#c22d2b] px-1.5 py-[2px] font-inter-tight text-[13.5px] font-bold text-white tnum">
                        −{usdGap(rowGap(r)!)}
                      </b>
                    </button>
                  </li>
                );
              })}
            </ul>
            <p className="m-0 mt-3 text-[13px] leading-snug text-white/65">
              {within === 0 ? <>None is within {usdShortUp(NEAR_USD)} of {name} yet.</> : (
                <>
                  <b className="font-semibold text-white">
                    {within} {within === 1 ? "initiative is" : "initiatives are"}
                  </b>{" "}
                  within {usdShortUp(NEAR_USD)} of{" "}
                  <span className="whitespace-nowrap">{name}</span>.
                </>
              )}
            </p>
          </>
        )}
      <a
        href="#give-heading"
        className="mt-auto pt-3 text-[13px] text-white/70 underline-offset-2 hover:text-white hover:underline"
      >
        See all {rows ? rows.length : ""} ↓
      </a>
    </section>
  );
}
