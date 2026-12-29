import { collect, K, OLD_STATUS_INDEX, type ReadOptions, STATUS_INDEX } from "./keys.ts";
import { slugError } from "../../shared/initiative-path.ts";
import { TYPE_LABEL } from "../../shared/initiative-type.ts";
import type { Initiative, InitiativeStatus, Pledge, Revision, RevisionSource } from "./types.ts";
import { newId } from "../lib/ids.ts";
import { HttpError } from "../lib/errors.ts";
import { slugify } from "../lib/slug.ts";
import { ballotSlot, ON_BALLOT_ADDRESS } from "../services/ballot-lock.ts";
import { roundOf, type VoteRoundSetting, voteSettingKey } from "../services/vote-active.ts";
import { isStructured, sameStructured } from "../../shared/draft/mod.ts";
import { sameRaiseBody } from "../../shared/raise-body.ts";
import { type Raise, reachedMark } from "../../shared/raise.ts";
import { DatasetAbort, stageDataset } from "./dataset.ts";

/** Longer than any stored slug (a title's, a file name's, an archive's), and well inside
 * what a KV key can hold: such a name is never looked up. */
export const MAX_SLUG_CHARS = 500;

/** Reviewed and public: listed or linked from the site, and open to search engines. */
export const isPublished = (r: Pick<Initiative, "status">) =>
  r.status === "approved" || r.status === "archived";

export type InitiativeInput = Partial<Omit<Initiative, "id" | "createdAt" | "revision">> & {
  title: string;
};

/** The public text fields: the only thing a revision holds. `details` is the
 * legacy markdown body; a structured row has sections/milestones/links and
 * `details: ""`; a raise has `raiseBody` and no other body. */
export type InitiativeText = Pick<
  Initiative,
  "title" | "summary" | "details" | "sections" | "milestones" | "links" | "raiseBody"
>;
export type RevisionOrigin = { author: string; source: RevisionSource };
/** What `revise` accepts: the legacy trio always, the structured fields
 * defaulting to empty (a legacy caller keeps writing legacy rows). */
export type InitiativeTextInput =
  & Pick<InitiativeText, "title" | "summary" | "details">
  & Partial<InitiativeText>;

/** The text fields of a record (row, revision or input), with defaults for
 * rows written before the structured body existed. */
export function pickText(r: Partial<InitiativeText>): InitiativeText {
  return {
    title: r.title ?? "",
    summary: r.summary ?? "",
    details: r.details ?? "",
    sections: r.sections ?? {},
    milestones: r.milestones ?? [],
    links: r.links ?? [],
    ...(r.raiseBody ? { raiseBody: r.raiseBody } : {}),
  };
}

export const sameText = (a: Partial<InitiativeText>, b: Partial<InitiativeText>): boolean => {
  const x = pickText(a);
  const y = pickText(b);
  return x.title === y.title && x.summary === y.summary && x.details === y.details &&
    sameStructured(x, y) && sameRaiseBody(x.raiseBody, y.raiseBody);
};

/** What `revise` accepts: the text, and the categories and the goal when
 * they change with it. */
export type RevisionInput = InitiativeTextInput & { categories?: string[]; goalUsd?: number };

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** The fields a board card, the funding summary, the ledger status and the admin to-do list read from a row. */
export const CARD_FIELDS = [
  "id",
  "slug",
  "rootPath",
  "title",
  "summary",
  "goalUsd",
  "status",
  "type",
  "sortRank",
  "safeAddress",
  "paidOutUsd",
  "categories",
  "recipientTeam",
  "affiliations",
  "videos",
  "videoThumbnail",
  "createdAt",
  "approvedAt",
  "pendingRevision",
  "withdrawalsOpen",
  "raise",
] as const;
export type CardRow = Pick<Initiative, typeof CARD_FIELDS[number]>;
export function cardRow(r: Initiative): CardRow {
  const out: Partial<CardRow> = {};
  for (const k of CARD_FIELDS) if (r[k] !== undefined) (out as Record<string, unknown>)[k] = r[k];
  return out as CardRow;
}

/** In the mark under meta: the status index (#47) is complete at this shape. Missing (a database
 * from before it, or one restored from a backup) means the next cards() read rebuilds it. */
// Raise it with the name (STATUS_INDEX). 2: cards carry recipientTeam; 3: and vote affiliations; 4: and pendingRevision; 5: and raise
const STATUS_INDEX_VERSION = 5;
/** In the mark's place while an instance rebuilds the index. */
interface IndexClaim {
  rebuilding: string;
  /** Unix seconds. */
  at: number;
  /** The second build, which also deletes the index before this one. */
  last: boolean;
}
/** The mark after a first build. An instance of the version before may still run and change
 * rows this index doesn't hear of, so it holds until then and is built once more. */
interface IndexFirst {
  /** Unix seconds. */
  until: number;
}
type IndexMark = number | IndexClaim | IndexFirst;
const INDEX_CLAIM_SECS = 60;
const INDEX_FIRST_SECS = 3600;
/** Between the last read that trusts a first build and the second one: reads under way end. */
const INDEX_REST_SECS = 10;
const isFirst = (m: IndexMark | null): m is IndexFirst =>
  typeof m === "object" && m !== null && "until" in m;

export type RaiseRow = Initiative & { raise: Raise };
export interface RaiseChange {
  raise: Raise;
  goalUsd?: number;
  /** Every pledge still open becomes withdrawn, in the same write. */
  withdrawPledges?: boolean;
}
/** What a raise's total was counted from: read before it. */
export interface RaiseCount {
  version: string | null;
  row: Initiative;
}

/** Pledges per commit, under Deno KV's limits on one (800 KB, and 80 KB of keys). */
function pledgeBatches(pledges: Pledge[]): Pledge[][] {
  const batches: Pledge[][] = [];
  let bytes = 0;
  for (const p of pledges) {
    const size = new TextEncoder().encode(JSON.stringify(p)).length + 1024;
    const batch = batches.at(-1);
    if (batch && batch.length < 500 && bytes + size <= 700_000) {
      batch.push(p);
      bytes += size;
    } else {
      batches.push([p]);
      bytes = size;
    }
  }
  return batches;
}

export function initiativesRepo(kv: Deno.Kv, now: () => number, read: ReadOptions = undefined) {
  /** Every row write also writes its card under its status, off the old status when it moved. */
  const indexRow = (op: Deno.AtomicOperation, before: Initiative | null, next: Initiative) => {
    if (before && before.status !== next.status) {
      op.delete(K.initiativeByStatus(before.status, before.id));
    }
    return op.set(K.initiativeByStatus(next.status, next.id), cardRow(next));
  };
  // Public reads; every writer re-reads what it checks with strong consistency.
  const get = async (id: string): Promise<Initiative | null> =>
    (await kv.get<Initiative>(K.initiative(id), read)).value;

  const idBySlug = async (slug: string): Promise<string | null> =>
    slug.length > MAX_SLUG_CHARS
      ? null
      : (await kv.get<string>(K.initiativeBySlug(slug), read)).value;

  const bySlug = async (slug: string): Promise<Initiative | null> => {
    const id = await idBySlug(slug);
    return id ? get(id) : null;
  };

  const isReusedSlug = async (slug: string): Promise<boolean> =>
    (await kv.get<boolean>(K.reusedInitiativeSlug(slug))).value === true;

  /** Source filenames retain their original target even when a public URL is reused.
   * Bind older rows lazily, checking the URL index against concurrent reclamation. */
  async function bySourceSlug(slug: string): Promise<Initiative | null> {
    for (let retry = 0; retry < 8; retry++) {
      const source = await kv.get<string>(K.initiativeBySourceSlug(slug));
      if (source.value) {
        const row = await get(source.value);
        if (!row) throw new Error(`missing source proposal: ${slug}`);
        return row;
      }
      const index = await kv.get<string>(K.initiativeBySlug(slug));
      if (!index.value) return null;
      const row = await kv.get<Initiative>(K.initiative(index.value));
      if (!row.value) throw new Error(`missing proposal: ${slug}`);
      // An address of its own is not a file's name: its file, if any, is bound already.
      if (row.value.rootPath) return null;
      const res = await kv.atomic().check(source, index, row)
        .set(K.initiativeBySourceSlug(slug), row.value.id).commit();
      if (res.ok) return row.value;
    }
    throw new Error("source binding conflict");
  }

  /**
   * The initiative a Safe belongs to. Rows imported from the SQLite MVP
   * predate the by-Safe index, so a miss falls back to a scan and writes the
   * index for next time.
   */
  const bySafe = async (addr: string): Promise<Initiative | null> => {
    const id = (await kv.get<string>(K.initiativeBySafe(addr))).value;
    if (id) return get(id);
    const low = addr.toLowerCase();
    const all = await collect(kv.list<Initiative>({ prefix: ["rfp"] }));
    const hit = all.find((r) => r.safeAddress.toLowerCase() === low) ?? null;
    if (hit) await kv.set(K.initiativeBySafe(hit.safeAddress), hit.id);
    return hit;
  };

  const revisionOf = (
    initiative: Initiative,
    n: number,
    text: InitiativeText,
    categories: string[],
    origin: RevisionOrigin,
    createdAt: number,
  ): Revision => ({
    rfpId: initiative.id,
    n,
    ...pickText(text),
    categories,
    state: "live",
    author: origin.author,
    source: origin.source,
    archived: false,
    createdAt,
  });

  /**
   * Insert with a unique slug (atomic check on the slug index). Revision 1 is
   * written in the same commit, so every initiative has a history from birth.
   */
  async function insert(
    fields: InitiativeInput,
    slug?: string,
    origin: RevisionOrigin = { author: fields.proposer ?? "", source: "submit" },
    options: {
      reclaimArchivedSlug?: boolean;
      createdAt?: number;
      /** Its content file's name, when the row's slug is another (an address of its own). */
      sourceSlug?: string;
    } = {},
  ): Promise<Initiative> {
    const base = slug ?? slugify(fields.title);
    const id = newId();
    for (let attempt = 0; attempt < 8; attempt++) {
      const s = attempt === 0
        ? base
        : attempt < 4
        ? `${base}-${attempt + 1}`
        : `${base}-${1000 + Math.floor(Math.random() * 9000)}`;
      if (slug && attempt > 0) throw new Error(`slug already exists: ${slug}`);
      const t = options.createdAt ?? now();
      const status: InitiativeStatus = fields.status ?? "pending";
      const initiative: Initiative = {
        id,
        slug: s,
        ...(fields.rootPath ? { rootPath: true } : {}),
        safeDeploymentKey: origin.source === "import" ? s : `rfp:${id}`,
        ...pickText(fields),
        discourseUrl: fields.discourseUrl ?? "",
        goalUsd: fields.goalUsd ?? 0,
        contact: fields.contact ?? "",
        funders: fields.funders ?? "",
        proposer: fields.proposer ?? "",
        status,
        type: fields.type ?? "rfp",
        sortRank: fields.sortRank ?? null,
        safeAddress: fields.safeAddress ?? "",
        paidOutUsd: fields.paidOutUsd ?? 0,
        durationMonths: fields.durationMonths ?? null,
        recipientTeam: fields.recipientTeam ?? "",
        recipientUrl: fields.recipientUrl ?? "",
        topup: fields.topup ?? false,
        milestoneReviewer: fields.milestoneReviewer ?? "",
        categories: fields.categories ?? [],
        ...(fields.raise ? { raise: fields.raise } : {}),
        ...(fields.videos?.length ? { videos: fields.videos } : {}),
        ...(fields.videoThumbnail ? { videoThumbnail: fields.videoThumbnail } : {}),
        revision: 1,
        createdAt: t,
        approvedAt: fields.approvedAt ?? (status === "approved" ? t : null),
      };
      if (initiative.type === "raise" && initiative.approvedAt) initiative.approvedRevision = 1;
      for (let retry = 0; retry < 8; retry++) {
        const index = await kv.get<string>(K.initiativeBySlug(s));
        const owner = index.value ? await kv.get<Initiative>(K.initiative(index.value)) : null;
        if (index.value && !owner?.value) throw new Error(`missing proposal: ${s}`);
        const reclaim = slug === undefined && attempt === 0 && options.reclaimArchivedSlug &&
          owner?.value?.status === "archived" && owner.value.archiveSlug !== s &&
          !owner.value.rootPath;
        if (index.value && !reclaim) break;

        const op = kv.atomic().check(index)
          .check({ key: K.initiative(id), versionstamp: null })
          .check({ key: K.revision(id, 1), versionstamp: null })
          .set(K.initiativeBySlug(s), id)
          .set(K.initiative(id), initiative)
          .set(K.cardVersion(id), crypto.randomUUID())
          .set(
            K.revision(id, 1),
            revisionOf(initiative, 1, initiative, initiative.categories ?? [], origin, t),
          );
        indexRow(op, null, initiative);
        if (reclaim && owner?.value) {
          const old = owner.value;
          const archiveBase = `${s}-archived-${old.id.toLowerCase()}`;
          let archiveSlug = old.archiveSlug ?? archiveBase;
          let suffix = 2;
          let archiveIndex = await kv.get<string>(K.initiativeBySlug(archiveSlug));
          while (archiveIndex.value !== null && archiveIndex.value !== old.id) {
            archiveSlug = `${archiveBase}-${suffix++}`;
            archiveIndex = await kv.get<string>(K.initiativeBySlug(archiveSlug));
          }
          const moved: Initiative = {
            ...old,
            slug: archiveSlug,
            archiveSlug,
            safeDeploymentKey: old.safeDeploymentKey ?? old.slug,
          };
          op.check(owner)
            .check(archiveIndex)
            .set(K.initiativeBySlug(archiveSlug), old.id)
            .set(K.initiative(old.id), moved)
            .set(K.reusedInitiativeSlug(s), true);
          indexRow(op, old, moved);
          // Pin even legacy filenames before handing their public URL away.
          const source = await kv.get<string>(K.initiativeBySourceSlug(s));
          op.check(source);
          if (!source.value) op.set(K.initiativeBySourceSlug(s), old.id);
        }
        if (origin.source === "content" || origin.source === "import") {
          const file = options.sourceSlug ?? s;
          const source = await kv.get<string>(K.initiativeBySourceSlug(file));
          if (source.value) throw new Error(`source already exists: ${file}`);
          op.check(source).set(K.initiativeBySourceSlug(file), id);
        }
        if (initiative.safeAddress) {
          if ((await kv.get(K.initiativeBySafe(initiative.safeAddress))).value) {
            throw new Error(`Safe already assigned: ${initiative.safeAddress}`);
          }
          op.check({ key: K.initiativeBySafe(initiative.safeAddress), versionstamp: null })
            .set(K.initiativeBySafe(initiative.safeAddress), id);
        }
        if ((await op.commit()).ok) return initiative;
        if (retry === 7) throw new Error("proposal insertion conflict");
      }
    }
    throw new Error("could not allocate a unique slug");
  }

  const list = async (statuses: InitiativeStatus[]): Promise<Initiative[]> => {
    const all = await collect(kv.list<Initiative>({ prefix: ["rfp"] }, read));
    return all.filter((r) => statuses.includes(r.status))
      .sort((a, b) => b.createdAt - a.createdAt);
  };

  /**
   * The cards of every row in one status, newest first, from the index: one
   * list of small values instead of every full row of every status (#47). The
   * mark under meta says the index is complete; without it (a database from
   * before the index, or just restored) the index is rebuilt from a full scan,
   * keeping any entry a concurrent writer put there meanwhile, and the scan is the answer.
   */
  async function cards(status: InitiativeStatus): Promise<CardRow[]> {
    // The mark first: entries read before it could be from a build still going on.
    const { value: mark } = await kv.get<IndexMark>(K.meta(STATUS_INDEX), read);
    const whole = mark === STATUS_INDEX_VERSION || (isFirst(mark) && now() < mark.until);
    const found = whole
      ? await collect(kv.list<CardRow>({ prefix: K.initiativesByStatus(status) }, read))
      : (await rebuildIndex()).filter((r) => r.status === status);
    return found.sort((a, b) => b.createdAt - a.createdAt);
  }

  /** One instance at a time: it first puts its claim in the mark's place, so nobody trusts the
   * index until it is whole, and every write checks that claim. Anyone else meanwhile answers
   * from the rows; a claim older than a minute is taken over. */
  async function rebuildIndex(): Promise<CardRow[]> {
    const key = K.meta(STATUS_INDEX);
    const scan = async () => (await collect(kv.list<Initiative>({ prefix: ["rfp"] }))).map(cardRow);
    const mark = await kv.get<IndexMark>(key);
    const first = isFirst(mark.value) ? mark.value : null;
    const other = typeof mark.value === "object" && !isFirst(mark.value) ? mark.value : null;
    if (
      mark.value === STATUS_INDEX_VERSION || (other && now() - other.at < INDEX_CLAIM_SECS) ||
      (first && now() < first.until + INDEX_REST_SECS)
    ) return await scan();
    const last = Boolean(first || other?.last);
    const mine: IndexClaim = { rebuilding: crypto.randomUUID(), at: now(), last };
    if (!(await kv.atomic().check(mark).set(key, mine).commit()).ok) return await scan();
    const claim = await kv.get<IndexClaim>(key);
    if (claim.value?.rebuilding !== mine.rebuilding) return await scan();

    // Out with entries a restore may have left under a status the row no longer has.
    const clear = async (prefix: string) => {
      let op = kv.atomic().check(claim);
      let n = 0;
      for await (const e of kv.list({ prefix: [prefix] })) {
        op.delete(e.key);
        if (++n % 500 === 0) {
          await op.commit();
          op = kv.atomic().check(claim);
        }
      }
      if (n % 500) await op.commit();
    };
    await clear(STATUS_INDEX);
    const all = await scan();
    // A commit has 100 checks at most: these, the claim's and the dataset's own.
    for (let i = 0; i < all.length; i += 98) {
      const batch = all.slice(i, i + 98);
      const entry = (r: CardRow, o: Deno.AtomicOperation) =>
        o.check({ key: K.initiativeByStatus(r.status, r.id), versionstamp: null })
          .set(K.initiativeByStatus(r.status, r.id), r);
      const o = kv.atomic().check(claim);
      for (const r of batch) entry(r, o);
      if (!(await o.commit()).ok) {
        // A writer got there first for some row: its entry is newer, keep it.
        for (const r of batch) await entry(r, kv.atomic().check(claim)).commit();
      }
    }
    if (last) {
      // Its mark first: a version that still reads it would build it again, not trust half of it.
      await kv.atomic().check(claim).delete(K.meta(OLD_STATUS_INDEX)).commit();
      await clear(OLD_STATUS_INDEX);
    }
    const done: IndexMark = last ? STATUS_INDEX_VERSION : { until: now() + INDEX_FIRST_SECS };
    await kv.atomic().check(claim).set(key, done).commit();
    return all;
  }

  /** Restore with a freshly allocated title slug; archive URLs remain aliases.
   * Unlike submission, restoring never displaces another archived proposal. A row with an
   * address of its own keeps it. `allow` as in update(). `safe`: the signers its Safe has now,
   * confirmed by an admin; the Safe itself stays. */
  async function unarchive(
    id: string,
    allow?: (current: Initiative) => void,
    safe?: Initiative["safe"],
  ): Promise<Initiative> {
    for (let retry = 0; retry < 8; retry++) {
      const cur = await kv.get<Initiative>(K.initiative(id));
      if (!cur.value) throw new Error("rfp not found");
      const old = cur.value;
      allow?.(old);
      // Approving a pending row or repeating the action keeps its URL. Read
      // status inside this transaction so a concurrent archive gets retried.
      const base = old.status === "archived" && !old.rootPath ? slugify(old.title) : old.slug;
      let slug = base;
      let suffix = 2;
      let index = await kv.get<string>(K.initiativeBySlug(slug));
      while (index.value !== null && index.value !== id) {
        slug = `${base}-${suffix++}`;
        index = await kv.get<string>(K.initiativeBySlug(slug));
      }
      const next: Initiative = {
        ...old,
        slug,
        status: "approved",
        approvedAt: old.approvedAt ?? now(),
        ...(safe ? { safe } : {}),
        ...(old.type === "raise" && !old.approvedAt
          ? { approvedRevision: Math.max(1, old.revision ?? 0) }
          : {}),
        safeDeploymentKey: old.safeDeploymentKey ?? old.slug,
      };
      const op = kv.atomic().check(cur, index).set(K.initiative(id), next)
        .set(K.initiativeBySlug(slug), id);
      indexRow(op, old, next);
      if (slug !== old.slug) {
        const source = await kv.get<string>(K.initiativeBySourceSlug(old.slug));
        op.check(source);
        if (!source.value) op.set(K.initiativeBySourceSlug(old.slug), id);
        if (old.slug !== old.archiveSlug) {
          const previous = await kv.get<string>(K.initiativeBySlug(old.slug));
          if (previous.value !== id) continue;
          op.check(previous).delete(K.initiativeBySlug(old.slug))
            .set(K.reusedInitiativeSlug(old.slug), true);
        }
      }
      if ((await op.commit()).ok) return next;
    }
    throw new Error("unarchive conflict");
  }

  /** The production round's setting, as an entry a write can check. */
  const roundSetting = () => kv.get<VoteRoundSetting>(K.meta(voteSettingKey("production")));

  /** Whether another initiative than `row` has this slug, had it, has a content file of that
   * name, or stands under it on the production ballot (whoever holds the address now). */
  async function slugTaken(
    slug: string,
    setting: VoteRoundSetting | null,
    row?: Initiative,
  ): Promise<boolean> {
    if (slug !== row?.slug && roundOf(setting)?.manifest.slugs.includes(slug)) return true;
    const [index, source, reused] = await Promise.all([
      kv.get<string>(K.initiativeBySlug(slug)),
      kv.get<string>(K.initiativeBySourceSlug(slug)),
      isReusedSlug(slug),
    ]);
    return reused || [index.value, source.value].some((x) => x !== null && x !== row?.id);
  }

  /**
   * Give a row an address of its own: its page moves to /<slug>. The address it had stays
   * an alias. Refused (409) when another initiative has or had the slug, and while the row is
   * on the production ballot, whose slugs were fixed with the round.
   */
  async function setSlug(id: string, slug: string): Promise<Initiative> {
    const invalid = slugError(slug);
    if (invalid) throw new HttpError(400, `Address: ${invalid}.`);
    for (let retry = 0; retry < 8; retry++) {
      const [cur, index, setting] = await Promise.all([
        kv.get<Initiative>(K.initiative(id)),
        kv.get<string>(K.initiativeBySlug(slug)),
        roundSetting(),
      ]);
      const old = cur.value;
      if (!old) throw new Error("rfp not found");
      if (old.rootPath && old.slug === slug) return old;
      if (ballotSlot(roundOf(setting.value)?.manifest, old) >= 0) {
        throw new HttpError(409, ON_BALLOT_ADDRESS);
      }
      if (await slugTaken(slug, setting.value, old)) {
        throw new HttpError(409, "Another initiative has or had this address.");
      }
      const next: Initiative = {
        ...old,
        slug,
        rootPath: true,
        safeDeploymentKey: old.safeDeploymentKey ?? old.slug,
      };
      const op = kv.atomic().check(cur, index, setting)
        .set(K.initiative(id), next)
        .set(K.initiativeBySlug(slug), id);
      indexRow(op, old, next);
      if (!old.rootPath) {
        // Pin a legacy file's name to the row, as when its URL is handed away.
        const source = await kv.get<string>(K.initiativeBySourceSlug(old.slug));
        op.check(source);
        if (!source.value) op.set(K.initiativeBySourceSlug(old.slug), id);
      }
      if ((await op.commit()).ok) return next;
    }
    throw new Error("slug conflict");
  }

  /** Everything but the text fields and the categories, which only change
   * through revise() and retag(). */
  const ALLOWED = new Set<keyof Initiative>([
    "discourseUrl",
    "goalUsd",
    "contact",
    "status",
    "approvedAt",
    "safeAddress",
    "paidOutUsd",
    "sortRank",
    "type",
    "funders",
    "proposer",
    "durationMonths",
    "recipientTeam",
    "recipientUrl",
    "topup",
    "milestoneReviewer",
    "affiliations",
    "videos",
    "videoThumbnail",
    "completed",
    "withdrawalsOpen",
    "raise",
  ]);

  /** Patch allowed fields; keeps the Safe index in step. `allow` sees the row
   * the commit is checked against and throws to refuse the write, so a
   * caller's permission check cannot go stale between its read and this one. */
  async function update(
    id: string,
    patch: Partial<Initiative>,
    allow?: (current: Initiative) => void,
  ): Promise<Initiative> {
    for (const k of Object.keys(patch)) {
      if (!ALLOWED.has(k as keyof Initiative)) throw new Error(`field not allowed: ${k}`);
    }
    for (let i = 0; i < 5; i++) {
      const cur = await kv.get<Initiative>(K.initiative(id));
      if (!cur.value) throw new Error("rfp not found");
      allow?.(cur.value);
      const next: Initiative = { ...cur.value, ...patch };
      const op = kv.atomic().check(cur).set(K.initiative(id), next);
      indexRow(op, cur.value, next);
      if (
        patch.safeAddress !== undefined && patch.safeAddress !== cur.value.safeAddress
      ) {
        if (cur.value.safeAddress) op.delete(K.initiativeBySafe(cur.value.safeAddress));
        if (patch.safeAddress) {
          op.check({ key: K.initiativeBySafe(patch.safeAddress), versionstamp: null })
            .set(K.initiativeBySafe(patch.safeAddress), id);
        }
      }
      const res = await op.commit();
      if (res.ok) return next;
      if (patch.safeAddress && (await kv.get(K.initiativeBySafe(patch.safeAddress))).value) {
        throw new Error("safe address already assigned");
      }
    }
    throw new Error("update conflict");
  }

  /**
   * Give a pending initiative an existing Safe, checked by the caller, in place of the one it
   * has, if any. In the same write (409 otherwise): it is still pending, no donation to it is
   * recorded, and no other initiative has the address.
   */
  async function bindSafe(
    id: string,
    address: string,
    safe: NonNullable<Initiative["safe"]>,
  ): Promise<Initiative> {
    const taken = (slug: string) =>
      new HttpError(409, `Another initiative (${slug}) already uses this Safe.`);
    for (let i = 0; i < 5; i++) {
      // Every donation write changes the card version, so none lands unseen.
      const [cur, index, version] = await Promise.all([
        kv.get<Initiative>(K.initiative(id)),
        kv.get<string>(K.initiativeBySafe(address)),
        kv.get(K.cardVersion(id)),
      ]);
      const old = cur.value;
      if (!old) throw new HttpError(404, "not found");
      if (old.status !== "pending") {
        throw new HttpError(409, "Only a pending initiative's Safe can be chosen.");
      }
      if ((await collect(kv.list({ prefix: K.donations(id) }, { limit: 1 }))).length) {
        throw new HttpError(409, "This initiative has a recorded donation: its Safe stays.");
      }
      // bySafe also finds a row from before the index, and adds it there.
      const holder = await bySafe(address);
      if (holder && holder.id !== id) throw taken(holder.slug);
      if (index.value && index.value !== id) throw taken(index.value);
      const next: Initiative = { ...old, safeAddress: address, safe };
      const op = kv.atomic().check(cur, index, version).set(K.initiative(id), next);
      if (old.safeAddress && old.safeAddress.toLowerCase() !== address.toLowerCase()) {
        op.delete(K.initiativeBySafe(old.safeAddress));
      }
      // How far the old Safe's transfers were read says nothing about this one's.
      op.set(K.initiativeBySafe(address), id).delete(K.safeSync(id));
      if ((await indexRow(op, old, next).commit()).ok) return next;
    }
    throw new HttpError(409, "This initiative is being changed. Try again.");
  }

  /** Keep the highest mark a raise's total has reached, so a lower ETH price takes no goal
   * back: it only goes up, once the minimum is confirmed and until the raise is final.
   * Nothing is written when it stays the same. Answers the mark as it is now. */
  async function raiseTopMark(id: string, totalUsd: number): Promise<number | null> {
    for (let i = 0; i < 5; i++) {
      const cur = await kv.get<Initiative>(K.initiative(id));
      const raise = cur.value?.raise;
      if (!raise) return null;
      if (raise.final) return raise.topMark;
      const topMark = reachedMark(raise, totalUsd);
      if (topMark <= raise.topMark) return raise.topMark;
      const next: Initiative = { ...cur.value!, raise: { ...raise, topMark } };
      const op = kv.atomic().check(cur).set(K.initiative(id), next);
      if ((await indexRow(op, cur.value, next).commit()).ok) return topMark;
    }
    throw new Error("update conflict");
  }

  /**
   * Change a raise's settings or state. `change` sees the row the commit is checked against:
   * it throws to refuse the write, and returns null when there is nothing to change. The same
   * write can withdraw every open pledge.
   *
   * With `counted` (the row and the card version its total was worked out from) the write is
   * refused, as null, when a pledge, a donation, the Safe or what was paid out changed since:
   * count again.
   */
  async function changeRaise(
    id: string,
    change: (row: RaiseRow) => RaiseChange | null,
    counted?: RaiseCount,
  ): Promise<Initiative | null> {
    const attempt = async (staged = false): Promise<Initiative | "stale" | "conflict"> => {
      const [cur, version] = await Promise.all([
        kv.get<Initiative>(K.initiative(id)),
        kv.get<string>(K.cardVersion(id)),
      ]);
      const old = cur.value;
      if (!old) throw new HttpError(404, "not found");
      if (old.type !== "raise" || !old.raise) throw new HttpError(400, "Not a raise.");
      if (
        counted && (counted.version !== version.value ||
          counted.row.safeAddress !== old.safeAddress ||
          (counted.row.paidOutUsd ?? 0) !== (old.paidOutUsd ?? 0))
      ) return "stale";
      const done = change(old as RaiseRow);
      if (!done) return old;
      const { withdrawPledges, ...patch } = done;
      const next: Initiative = { ...old, ...patch };
      const op = kv.atomic().check(cur).set(K.initiative(id), next);
      indexRow(op, old, next);
      if (counted) op.check(version);
      if (withdrawPledges) {
        const open = (await collect(kv.list<Pledge>({ prefix: K.pledges(id) })))
          .filter((p) => p.status === "pledged");
        const batches = pledgeBatches(open);
        // Too many for one commit: written to a copy of the data that is published at once.
        if (batches.length > 1 && !staged) {
          return await copied();
        }
        const withdraw = (to: Deno.AtomicOperation, batch: Pledge[]) => {
          for (const p of batch) to.set(K.pledge(id, p.id), { ...p, status: "withdrawn" });
        };
        const last = batches.pop() ?? [];
        for (const batch of batches) {
          const part = kv.atomic();
          withdraw(part, batch);
          if (!(await part.commit()).ok) throw new Error("pledge write conflict");
        }
        withdraw(op, last);
        op.set(K.cardVersion(id), crypto.randomUUID());
      }
      return (await op.commit()).ok ? next : "conflict";
    };
    /** The attempt on a copy, published only when it went through. */
    const copied = async () => {
      let refusal: unknown;
      try {
        return await stageDataset(
          kv,
          async () => {
            const result = await attempt(true).catch((e) => {
              refusal = e;
              throw e;
            });
            if (typeof result === "string") throw new DatasetAbort(result);
            return result;
          },
          [],
          now,
        );
      } catch (e) {
        if (e instanceof DatasetAbort) return e.result as "stale" | "conflict";
        if (e === refusal || !(e instanceof HttpError)) throw e;
        throw new HttpError(
          409,
          "Something else was saved while the raise was closing, so nothing changed. Try again.",
        );
      }
    };
    for (let i = 0; i < 5; i++) {
      const result = await attempt();
      if (result === "stale") return null;
      if (result !== "conflict") return result;
    }
    throw new HttpError(409, "This raise is being changed. Try again.");
  }

  /** Whether an edit to this row waits for an admin; see writeRevision. */
  type HoldWhen = (current: Initiative) => boolean;

  /** What an edit starts from: the row, or the held edit it replaces. */
  type Base = Partial<InitiativeText> & { categories?: string[]; goalUsd?: number };

  /**
   * Write a new revision: the text, the categories and the goal `pick`
   * returns for the row as it stands (no goal keeps the row's). A no-op when
   * none of them changed (`revision: null`). The revision records the goal
   * only when it differs from the row's, so accepting a held edit never puts
   * back a goal the team changed while it waited. A row
   * written before revisions existed first gets its current text snapshotted
   * as revision 1, so the history is never missing the version people saw.
   *
   * When `holdWhen` says so the revision is stored as pending and the row
   * keeps its live text: an admin accepts or rejects it (`review`). It builds
   * on the edit already waiting, if any, and supersedes it. `holdWhen` sees
   * the row this commit is checked against, never the one a request read
   * earlier, so an approval racing the edit cannot let it through unreviewed;
   * it may throw to refuse the write.
   */
  async function writeRevision(
    id: string,
    pick: (base: Base) => { text: InitiativeText; categories: string[]; goalUsd?: number },
    origin: RevisionOrigin,
    holdWhen: HoldWhen = () => false,
  ): Promise<{ initiative: Initiative; revision: Revision | null }> {
    for (let i = 0; i < 5; i++) {
      const cur = await kv.get<Initiative>(K.initiative(id));
      if (!cur.value) throw new Error("rfp not found");
      const initiative = cur.value;
      const hold = holdWhen(initiative);
      const before = initiative.categories ?? [];
      const waiting = hold && initiative.pendingRevision
        ? await kv.get<Revision>(K.revision(id, initiative.pendingRevision))
        : null;
      const { text, categories, goalUsd = initiative.goalUsd } = pick(waiting?.value ?? initiative);
      const regoal = goalUsd !== initiative.goalUsd ? { goalUsd } : {};
      const same = (r: Base) =>
        sameText(r, text) && sameList(r.categories ?? [], categories) &&
        (r.goalUsd ?? initiative.goalUsd) === goalUsd;
      if (same(initiative) || (waiting?.value && same(waiting.value))) {
        return { initiative, revision: null };
      }
      const legacy = !(initiative.revision > 0);
      const n = Math.max(legacy ? 1 : initiative.revision, initiative.lastRevision ?? 0) + 1;
      const t = now();
      const revision: Revision = {
        ...revisionOf(initiative, n, text, categories, origin, t),
        ...regoal,
        state: hold ? "pending" : "live",
      };
      const next: Initiative = hold
        ? {
          ...initiative,
          revision: legacy ? 1 : initiative.revision,
          pendingRevision: n,
          lastRevision: n,
        }
        : { ...initiative, ...text, categories, ...regoal, revision: n, lastRevision: n };
      const op = kv.atomic()
        .check(cur)
        .check({ key: K.revision(id, n), versionstamp: null })
        .set(K.initiative(id), next)
        .set(K.revision(id, n), revision)
        // The page's copy of the revision list (db/cards.ts pageRows) goes with it.
        .set(K.cardVersion(id), crypto.randomUUID());
      if (waiting?.value) {
        op.check(waiting).set(waiting.key, { ...waiting.value, state: "superseded" });
      }
      indexRow(op, initiative, next);
      if (legacy) {
        op.check({ key: K.revision(id, 1), versionstamp: null }).set(
          K.revision(id, 1),
          revisionOf(
            initiative,
            1,
            initiative,
            before,
            { author: "", source: "import" },
            initiative.createdAt,
          ),
        );
      }
      const res = await op.commit();
      if (res.ok) return { initiative: next, revision };
    }
    throw new Error("update conflict");
  }

  /** Replace the public text, and the categories and the goal when the input
   * names them. `holdWhen` stores the edit for an admin to review; the live text stays. */
  async function revise(
    id: string,
    input: RevisionInput,
    origin: RevisionOrigin,
    holdWhen?: HoldWhen,
  ) {
    // Only the text fields, whatever else the caller's record carries.
    const text = pickText(input);
    if (text.details && isStructured(text)) throw new Error("structured rows carry no details");
    return await writeRevision(
      id,
      (base) => ({
        text,
        categories: input.categories ?? base.categories ?? [],
        goalUsd: input.goalUsd,
      }),
      origin,
      holdWhen,
    );
  }

  /** Replace the categories alone: a revision whose text and goal are the
   * row's own (or the waiting edit's). */
  function retag(
    id: string,
    categories: string[],
    origin: RevisionOrigin,
    holdWhen?: HoldWhen,
  ) {
    return writeRevision(
      id,
      (base) => ({ text: pickText(base), categories, goalUsd: base.goalUsd }),
      origin,
      holdWhen,
    );
  }

  /**
   * Decide the held edit `n`: accept makes its text, categories and goal (if
   * it sets one) live in one commit, reject leaves the row's text alone; both end the wait and
   * record the admin. Null when `n` is not the edit waiting. An edit accepted
   * after the live text moved on is written as a new, newest revision (the
   * held one is superseded), so the live revision is always the last live one.
   */
  async function review(
    id: string,
    n: number,
    verdict: "accept" | "reject",
    by: string,
    note = "",
    /** On the ballot (#149): the text goes live, the goal waits for a round admin. */
    opts: { keepGoal?: boolean } = {},
  ): Promise<{ initiative: Initiative; revision: Revision } | null> {
    for (let i = 0; i < 5; i++) {
      const cur = await kv.get<Initiative>(K.initiative(id));
      if (!cur.value) throw new Error("rfp not found");
      const initiative = cur.value;
      if (initiative.pendingRevision !== n) return null;
      const held = await kv.get<Revision>(K.revision(id, n));
      if (held.value?.state !== "pending") return null;
      const t = now();
      const op = kv.atomic().check(cur, held);
      let next: Initiative;
      let revision: Revision;
      if (verdict === "reject") {
        revision = { ...held.value, state: "rejected", reviewedBy: by, reviewedAt: t, note };
        next = { ...initiative, pendingRevision: null };
        op.set(held.key, revision);
      } else {
        const moved = initiative.revision > n;
        const m = moved ? Math.max(initiative.revision, initiative.lastRevision ?? 0) + 1 : n;
        revision = {
          ...held.value,
          // Kept for the round (#149): this version of the page doesn't set a goal.
          ...(opts.keepGoal ? { goalUsd: undefined } : {}),
          n: m,
          state: "live",
          reviewedBy: by,
          reviewedAt: t,
          createdAt: moved ? t : held.value.createdAt,
        };
        next = {
          ...initiative,
          ...pickText(held.value),
          categories: held.value.categories ?? initiative.categories ?? [],
          ...(held.value.goalUsd !== undefined && !opts.keepGoal
            ? { goalUsd: held.value.goalUsd }
            : {}),
          revision: m,
          pendingRevision: null,
          lastRevision: Math.max(m, initiative.lastRevision ?? 0),
        };
        if (moved) {
          op.check({ key: K.revision(id, m), versionstamp: null })
            .set(held.key, { ...held.value, state: "superseded" });
        }
        op.set(K.revision(id, m), revision);
      }
      // Both verdicts clear pendingRevision, which the card carries for the to-do list.
      indexRow(op, initiative, next);
      const res = await op.set(K.initiative(id), next)
        .set(K.cardVersion(id), crypto.randomUUID()).commit();
      if (res.ok) return { initiative: next, revision };
    }
    throw new Error("update conflict");
  }

  /**
   * Create or update from a content file. Files own the words and the goal;
   * the admin panel owns the lifecycle, so an update never touches status,
   * safeAddress, or money data. Changed words become a revision. A raise's
   * marks, closing time, goal and categories are read when its file creates
   * the row; later only its words, draft banner and notes are. An address of its
   * own (`customSlug`) is also given only then.
   */
  async function upsertContent(
    slug: string,
    f: {
      title: string;
      summary: string;
      details: string;
      sections?: Initiative["sections"];
      milestones?: Initiative["milestones"];
      links?: Initiative["links"];
      raise?: Raise;
      raiseBody?: Initiative["raiseBody"];
      /** A raise's, for the new row. */
      categories?: string[];
      /** The address of its own the new row gets. */
      customSlug?: string;
      goalUsd: number;
      discourseUrl: string;
      status: InitiativeStatus;
      sortRank: number | null;
      type: Initiative["type"];
      durationMonths: number | null;
      recipientTeam: string;
      recipientUrl: string;
      topup: boolean;
      milestoneReviewer: string;
      /** Only when the file has a `affiliations:` line; otherwise the admin's affiliations stay. */
      affiliations?: string[];
      /** Only when the file has a `videos:` line; otherwise the admin's videos stay. */
      videos?: Initiative["videos"];
      /** The same for its `video_thumbnail:` line. */
      videoThumbnail?: string;
    },
    /** `keep(row)` true (on the ballot, #149): its goal, type and affiliations stay. */
    opts: { keep?: (row: Initiative) => boolean } = {},
  ): Promise<{ action: "created" | "updated"; id: string }> {
    const origin: RevisionOrigin = { author: "", source: "content" };
    const existing = await bySourceSlug(slug);
    if (existing) {
      if (f.type !== existing.type && [f.type, existing.type].includes("raise")) {
        throw new Error(
          `type: this file's initiative is a ${
            TYPE_LABEL[existing.type]
          }; a raise never changes type`,
        );
      }
      const keep = opts.keep?.(existing) === true;
      // Its sections follow its type: a file of the other type would replace them.
      if (keep && f.type !== existing.type) {
        throw new Error(
          `On the ballot, its type changes only with the round: keep this file a${
            existing.type === "rfp" ? "n RFP" : " grant"
          }.`,
        );
      }
      const patch: Partial<Initiative> = {
        ...(f.raise || keep ? {} : { goalUsd: f.goalUsd, type: f.type }),
        discourseUrl: f.discourseUrl,
        durationMonths: f.durationMonths,
        recipientTeam: f.recipientTeam,
        recipientUrl: f.recipientUrl,
        topup: f.topup,
        milestoneReviewer: f.milestoneReviewer,
      };
      if (f.sortRank !== null) patch.sortRank = f.sortRank;
      if (f.videos !== undefined) patch.videos = f.videos;
      if (f.videoThumbnail !== undefined) patch.videoThumbnail = f.videoThumbnail;
      if (f.affiliations !== undefined && !keep) patch.affiliations = f.affiliations;
      await update(existing.id, patch);
      const file = f.raise;
      if (file) {
        await changeRaise(existing.id, ({ raise, status, safeAddress }) => ({
          raise: {
            ...raise,
            draft: file.draft,
            notes: file.notes,
            // It fills in the admin form, until a Safe is chosen.
            ...(status === "pending" && !safeAddress ? { proposedSafe: file.proposedSafe } : {}),
          },
        }));
      }
      await revise(
        existing.id,
        f.raise
          ? { ...f, goalUsd: undefined, categories: undefined }
          : keep
          ? { ...f, goalUsd: undefined }
          : f,
        origin,
      );
      return { action: "updated", id: existing.id };
    }
    await assertNew(f);
    const own = f.customSlug;
    const row = await insert(
      { ...f, rootPath: own !== undefined },
      own ?? slug,
      origin,
      { sourceSlug: slug },
    );
    return { action: "created", id: row.id };
  }

  /** What only a new row from a content file is refused for. */
  async function assertNew(f: { raise?: Raise; customSlug?: string }): Promise<void> {
    if (f.raise && f.raise.closesAt <= now()) throw new Error("closes: that time has passed");
    const own = f.customSlug;
    if (own === undefined) return;
    const invalid = slugError(own);
    if (invalid) throw new Error(`slug: ${invalid}`);
    if (await slugTaken(own, (await roundSetting()).value)) {
      throw new Error(`slug: another initiative has or had "${own}"`);
    }
  }

  /** A raise an admin adds on the site: its address comes from its title, as a submission's
   * does, unless its text has one. */
  async function addRaise(
    f: InitiativeInput & { customSlug?: string },
    origin: RevisionOrigin,
  ): Promise<Initiative> {
    await assertNew(f);
    return await insert({ ...f, rootPath: f.customSlug !== undefined }, f.customSlug, origin);
  }

  return {
    get,
    bySlug,
    idBySlug,
    bySourceSlug,
    isReusedSlug,
    bySafe,
    insert,
    list,
    cards,
    update,
    bindSafe,
    raiseTopMark,
    changeRaise,
    unarchive,
    setSlug,
    revise,
    retag,
    review,
    upsertContent,
    addRaise,
  };
}
