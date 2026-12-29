import type { Db, Initiative } from "../db/mod.ts";
import { HttpError } from "./errors.ts";

export const INITIATIVE_CHANGED =
  "This initiative URL has changed. Refresh the page before continuing.";

/** Admin routes address an initiative by id, or by slug (older links). `mutation`: a slug
 * that was handed to another initiative is refused. */
export async function initiativeOr404(
  db: Db,
  idOrSlug: string,
  mutation = false,
): Promise<Initiative> {
  const byId = await db.initiatives.get(idOrSlug);
  if (byId) return byId;
  const initiative = await db.initiatives.bySlug(idOrSlug);
  if (mutation && await db.initiatives.isReusedSlug(idOrSlug)) {
    throw new HttpError(409, INITIATIVE_CHANGED);
  }
  if (!initiative) throw new HttpError(404, "not found");
  return initiative;
}

/** Bind a write to the proposal the client actually displayed. Old clients can
 * still write by slug until that URL has been reassigned or released. */
export async function assertInitiativeIdentity(
  db: Db,
  slug: string,
  initiative: Initiative,
  initiativeId: unknown,
): Promise<void> {
  if (
    (initiativeId !== undefined && initiativeId !== initiative.id) ||
    (initiativeId === undefined && await db.initiatives.isReusedSlug(slug))
  ) throw new HttpError(409, INITIATIVE_CHANGED);
}

/** 409 when the text changed after the editor opened it: `seen` is the revision they started
 * from. */
export function assertSameRevision(row: { revision: number }, seen: unknown): void {
  if ((row.revision ?? 0) !== seen) {
    throw new HttpError(
      409,
      "Someone else changed this text after you opened it. Copy what you wrote, reload the page and make your edit again.",
    );
  }
}
