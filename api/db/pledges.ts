import { collect, K, type ReadOptions } from "./keys.ts";
import type { Initiative, Pledge, PledgeStatus } from "./types.ts";
import { HttpError } from "../lib/errors.ts";
import { newId } from "../lib/ids.ts";

export function pledgesRepo(kv: Deno.Kv, now: () => number, read: ReadOptions = undefined) {
  /** Every write also bumps the initiative's card version (db/cards.ts). */
  const write = (rfpId: string) => kv.atomic().set(K.cardVersion(rfpId), crypto.randomUUID());
  /** The initiative's row, to check in the same commit: a raise closed for good takes no
   * pledge any more, however long ago the form was opened. */
  const openFor = async (rfpId: string, why: string) => {
    const row = await kv.get<Initiative>(K.initiative(rfpId));
    if (row.value?.raise?.final) throw new HttpError(409, `This raise is closed for good: ${why}`);
    return row;
  };
  /** `id`: one the caller chose (a pledge signed on-chain before it is saved). */
  async function add(
    rfpId: string,
    p: Omit<Pledge, "id" | "rfpId" | "createdAt">,
    id: string = newId(),
  ): Promise<Pledge> {
    const pledge: Pledge = { ...p, id, rfpId, createdAt: now() };
    for (let i = 0; i < 5; i++) {
      const row = await openFor(rfpId, "it takes no more pledges.");
      const op = write(rfpId).check(row).set(K.pledge(rfpId, pledge.id), pledge);
      if ((await op.commit()).ok) return pledge;
    }
    throw new Error("pledge write conflict");
  }
  const get = async (rfpId: string, id: string) =>
    (await kv.get<Pledge>(K.pledge(rfpId, id))).value;
  /** `strong` for a copy built from the rows (db/cards.ts): never from a replica behind a write. */
  async function list(rfpId: string, includeWithdrawn = false, strong = false): Promise<Pledge[]> {
    const all = await collect(
      kv.list<Pledge>({ prefix: K.pledges(rfpId) }, strong ? undefined : read),
    );
    return all.filter((p) => includeWithdrawn || p.status !== "withdrawn")
      .sort((a, b) => b.amountUsd - a.amountUsd);
  }
  /** Checked against the row it read, so an edit keeps the status a closing raise gave the
   * pledge meanwhile. Opening it again is refused (409) once the raise is closed for good. */
  async function change(rfpId: string, id: string, patch: Partial<Pledge>): Promise<Pledge | null> {
    for (let i = 0; i < 5; i++) {
      const cur = await kv.get<Pledge>(K.pledge(rfpId, id));
      if (!cur.value) return null;
      const next = { ...cur.value, ...patch };
      const op = write(rfpId).check(cur).set(K.pledge(rfpId, id), next);
      if (next.status === "pledged" && cur.value.status !== "pledged") {
        op.check(await openFor(rfpId, "a pledge can't be opened again."));
      }
      if ((await op.commit()).ok) return next;
    }
    throw new Error("pledge write conflict");
  }
  async function setStatus(
    rfpId: string,
    id: string,
    status: PledgeStatus,
  ): Promise<boolean> {
    return (await change(rfpId, id, { status })) !== null;
  }
  /** Patch the words, the amount and the status, together or not at all. */
  async function update(
    rfpId: string,
    id: string,
    patch: Partial<
      Pick<Pledge, "company" | "amountUsd" | "url" | "note" | "logoCid" | "status">
    >,
  ): Promise<Pledge | null> {
    return await change(rfpId, id, patch);
  }
  const remove = async (rfpId: string, id: string) => {
    await write(rfpId).delete(K.pledge(rfpId, id)).commit();
  };
  /** Still owed: a received pledge has been paid, and counts as a donation instead. */
  async function totalActive(rfpId: string): Promise<number> {
    return (await list(rfpId)).filter((p) => p.status === "pledged")
      .reduce((s, p) => s + p.amountUsd, 0);
  }
  /** The initiative holding a pledge id, if any (a scan: admin writes only). */
  async function initiativeOf(id: string): Promise<string | null> {
    for await (const e of kv.list<Pledge>({ prefix: ["pledge"] })) {
      if (e.value.id === id) return e.value.rfpId;
    }
    return null;
  }
  return { add, get, list, setStatus, update, remove, totalActive, initiativeOf };
}
