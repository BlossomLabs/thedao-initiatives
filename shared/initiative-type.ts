/** The types an initiative can have, and what each is called. */
export type InitiativeType = "rfp" | "grant" | "raise";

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
