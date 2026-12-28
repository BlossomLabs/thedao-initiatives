/**
 * What the board needs from an initiative's pledge and donation rows, kept as
 * one small value per initiative (#46) instead of two lists per card on every
 * build. It is a rebuildable copy, never the truth: every pledge or donation
 * write bumps the initiative's card version in the same atomic operation, the
 * summary carries the version it was built from, and a reader rebuilds from the
 * rows whenever the two differ. A bug can cost a rebuild, never a wrong number.
 * The lookup may be an eventual read; the rows a copy is built from never are.
 */
import { K, type ReadOptions } from "./keys.ts";
import type { Donation, Pledge, Revision } from "./types.ts";
import type { pledgesRepo } from "./pledges.ts";
import type { donationsRepo } from "./donations.ts";
import type { revisionsRepo } from "./revisions.ts";
import { type DaoPayment, daoPayments } from "../lib/dao-payment.ts";

export interface CardSummary {
  version: string;
  /** Active pledges (pledged or received), largest first, as pledges.list() orders them. */
  pledges: Pick<Pledge, "id" | "company" | "amountUsd" | "status" | "url" | "logoCid">[];
  /** Confirmed donation rows, their USD total, and distinct donor addresses. */
  donations: number;
  donatedUsd: number;
  donors: number;
  /** TheDAO's payments among them (award-funding.ts). Only with one. */
  dao?: DaoPayment[];
}

/** A revision without its text: what the page lists (lib/json.ts revisionMeta). */
export type RevisionMetaRow = Pick<
  Revision,
  | "n"
  | "author"
  | "source"
  | "archived"
  | "state"
  | "reviewedBy"
  | "reviewedAt"
  | "note"
  | "createdAt"
>;

/** What the initiative page reads besides the row, kept as one value: each pledge,
 * donation and revision row is a KV unit of its own, and the page polls every 15 s. The
 * same rebuildable copy as the card summary, retired by the same version, which revision
 * writes bump too. */
export interface PageRows {
  version: string;
  /** Not withdrawn, largest first (pledges.list()). */
  pledges: Pledge[];
  /** Confirmed and swap rows, newest first (donations.list()). */
  donations: Donation[];
  /** Live revisions, archived ones included, ascending (revisions.list(id, true)). */
  revisions: RevisionMetaRow[];
}
/** Under Deno KV's 64 KiB value cap; past it the page reads the rows. */
const PAGE_ROWS_MAX_CHARS = 60_000;

/** Initiatives whose page rows an isolate keeps. */
const PAGE_ROWS_KEPT = 200;

/** getMany takes ten keys: five initiatives (version and summary each) per trip. */
const PER_TRIP = 5;

export function cardsRepo(
  kv: Deno.Kv,
  read: ReadOptions,
  pledges: ReturnType<typeof pledgesRepo>,
  donations: ReturnType<typeof donationsRepo>,
  revisions: ReturnType<typeof revisionsRepo>,
) {
  async function build(rfpId: string, version: string): Promise<CardSummary> {
    // Strong reads: the version was read first, so a write that lands after it
    // bumps the version and retires this copy; a replica behind that write must
    // not hand us rows the version says are already there.
    const [ps, ds] = await Promise.all([
      pledges.list(rfpId, false, true),
      donations.list(rfpId, true, true),
    ]);
    const dao = daoPayments(ds);
    const summary: CardSummary = {
      version,
      pledges: ps.map(({ id, company, amountUsd, status, url, logoCid }) => ({
        id,
        company,
        amountUsd,
        status,
        url,
        logoCid,
      })),
      donations: ds.length,
      donatedUsd: Math.round(ds.reduce((s, d) => s + d.amountUsd, 0) * 100) / 100,
      donors: new Set(ds.map((d) => d.donor.toLowerCase()).filter(Boolean)).size,
      ...(dao.length ? { dao } : {}),
    };
    // No check needed: a write in between bumped the version, so this copy is skipped.
    await kv.set(K.cardSummary(rfpId), summary);
    return summary;
  }

  /** One summary per id, in the order asked; misses are built from the rows and stored. */
  async function summaries(ids: string[]): Promise<CardSummary[]> {
    const groups: string[][] = [];
    for (let i = 0; i < ids.length; i += PER_TRIP) groups.push(ids.slice(i, i + PER_TRIP));
    const entries = (await Promise.all(
      groups.map((g) =>
        kv.getMany(g.flatMap((id) => [K.cardVersion(id), K.cardSummary(id)]), read)
      ),
    )).flat();
    return Promise.all(ids.map((id, i) => {
      const version = (entries[2 * i].value as string | null) ?? "";
      const summary = entries[2 * i + 1].value as CardSummary | null;
      return summary && summary.version === version ? summary : build(id, version);
    }));
  }

  const summary = async (rfpId: string): Promise<CardSummary> => (await summaries([rfpId]))[0];

  /** The rows this isolate last served per initiative: while the version holds, a poll
   * reads only the version key (the stored copy is a few KB, more units every 15 s). */
  const kept = new Map<string, PageRows>();
  const keep = (rfpId: string, rows: PageRows) => {
    if (!rows.version) return rows;
    kept.delete(rfpId);
    if (kept.size >= PAGE_ROWS_KEPT) kept.delete(kept.keys().next().value!);
    kept.set(rfpId, rows);
    return rows;
  };

  /** A version for an initiative that has none yet (no pledge, donation or revision
   * written since versions began), set only while still missing and before its rows are
   * read: a write meanwhile sets its own. "" when it can't be (a read-only moment). */
  async function firstVersion(rfpId: string): Promise<string> {
    const key = K.cardVersion(rfpId);
    const fresh = crypto.randomUUID();
    try {
      const ok = (await kv.atomic().check({ key, versionstamp: null }).set(key, fresh).commit())
        .ok;
      return ok ? fresh : "";
    } catch {
      return "";
    }
  }

  /** The page's rows, from a copy when its version holds, else read and stored. */
  async function pageRows(rfpId: string): Promise<PageRows> {
    const mine = kept.get(rfpId);
    // A missing version (never written, or before a restore) is never trusted.
    if (mine?.version) {
      const v = await kv.get<string>(K.cardVersion(rfpId), read);
      if ((v.value ?? "") === mine.version) return mine;
    }
    const [v, saved] = await kv.getMany<[string, PageRows]>(
      [K.cardVersion(rfpId), K.pageRows(rfpId)],
      read,
    );
    const version = v.value ?? await firstVersion(rfpId);
    if (saved.value && saved.value.version === version) return keep(rfpId, saved.value);
    // Strong reads, as for the summary: a write after the version read retires this copy.
    const [ps, ds, rs] = await Promise.all([
      pledges.list(rfpId, false, true),
      donations.list(rfpId, false, true),
      revisions.list(rfpId, true, false, true),
    ]);
    const rows: PageRows = {
      version,
      pledges: ps,
      donations: ds.filter((d) => d.status === "confirmed" || d.status === "swap"),
      revisions: rs.map((
        { n, author, source, archived, state, reviewedBy, reviewedAt, note, createdAt },
      ) => ({ n, author, source, archived, state, reviewedBy, reviewedAt, note, createdAt })),
    };
    // Not awaited: a copy for the next read, never this one's (a lost write costs a rebuild).
    if (JSON.stringify(rows).length <= PAGE_ROWS_MAX_CHARS) {
      kv.set(K.pageRows(rfpId), rows).catch(() => {});
    }
    return keep(rfpId, rows);
  }

  /** The version every pledge and donation write changes; null before the first. */
  const version = async (rfpId: string): Promise<string | null> =>
    (await kv.get<string>(K.cardVersion(rfpId))).value;

  return { version, summary, summaries, pageRows };
}
