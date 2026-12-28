import type { DraftType } from "./draft/types.ts";

/** The types an initiative can have, and what each is called. */
export type InitiativeType = "rfp" | "grant" | "raise";

/** An initiative of a type with sections, milestones, key facts and process rules: not a raise,
 * whose text is one body of its own. */
export function hasDraft<T extends { type: InitiativeType }>(r: T): r is T & { type: DraftType } {
  return r.type !== "raise";
}

export const TYPE_LABEL: Record<InitiativeType, string> = {
  rfp: "RFP",
  grant: "Grant",
  raise: "Raise",
};

export const TYPE_PLURAL: Record<InitiativeType, string> = {
  rfp: "RFPs",
  grant: "Grants",
  raise: "Raises",
};
