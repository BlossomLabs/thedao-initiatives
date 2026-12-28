import { expect, it } from "vitest";
import { adminFacetCounts, filterAdminRows, roundAdminTodoLine } from "./admin-rows";
import { parseAdminQuery } from "./admin-query";
import type { AdminInitiative } from "~/lib/api-types";

const row = (over: Partial<AdminInitiative>, total = 0) => ({
  initiative: {
    title: "",
    contact: "",
    categories: [],
    status: "approved",
    type: "grant",
    goalUsd: 100,
    ...over,
  } as AdminInitiative,
  summary: { total },
});

const rows = [
  row(
    { title: "Echidna fuzzing", contact: "Gustavo @ggrieco", categories: ["fuzzing-testing"] },
    100,
  ),
  row({
    title: "Safe Lockdown Guard",
    contact: "ops@safe.example",
    type: "rfp",
    categories: ["opsec"],
  }),
  row({ title: "First QA grant", contact: "", status: "pending" }),
  row({ title: "First QA rfp", type: "rfp", status: "rejected", categories: ["opsec", "defi"] }),
];
// the second row has a proposer's edit waiting
rows[1].initiative.pendingRevision = 3;
const titles = (q: string) =>
  filterAdminRows(rows, parseAdminQuery(q).query).map((x) => x.initiative.title);

it("words match part of the project name or the contact, every word, any case", () => {
  expect(titles("lockdown")).toEqual(["Safe Lockdown Guard"]);
  expect(titles("GRIECO")).toEqual(["Echidna fuzzing"]);
  expect(titles("safe.example")).toEqual(["Safe Lockdown Guard"]);
  expect(titles("echidna gustavo")).toEqual(["Echidna fuzzing"]);
  expect(titles("echidna safe")).toEqual([]);
  expect(titles("  ")).toHaveLength(4);
});

it("the user's example: type:grant status:pending First QA", () => {
  expect(titles("type:grant status:pending First QA")).toEqual(["First QA grant"]);
  expect(titles("First QA")).toEqual(["First QA grant", "First QA rfp"]);
});

it("each qualifier narrows, and they combine", () => {
  expect(titles("type:rfp")).toEqual(["Safe Lockdown Guard", "First QA rfp"]);
  expect(titles("status:rejected")).toEqual(["First QA rfp"]);
  expect(titles("cat:opsec")).toEqual(["Safe Lockdown Guard", "First QA rfp"]);
  expect(titles("cat:defi,fuzzing-testing")).toEqual(["Echidna fuzzing", "First QA rfp"]);
  expect(titles("cat:untagged")).toEqual(["First QA grant"]);
  expect(titles("edit:review")).toEqual(["Safe Lockdown Guard"]);
  expect(titles("edit:review type:grant")).toEqual([]);
  expect(titles("funding:funded")).toEqual(["Echidna fuzzing"]);
  expect(titles("funding:open type:rfp status:approved")).toEqual(["Safe Lockdown Guard"]);
});

it("pill counts: each facet counted with the other filters applied", () => {
  const c = adminFacetCounts(rows, parseAdminQuery("type:rfp").query);
  expect(c.type).toEqual({ all: 4, grant: 2, rfp: 2, raise: 0 });
  expect(c.status).toEqual({ all: 2, pending: 0, approved: 1, rejected: 1, archived: 0 });
  expect(c.cats).toEqual({ opsec: 2, defi: 1 });
});

it("roundAdminTodoLine words what waits for a round admin", () => {
  expect(roundAdminTodoLine(1, 2)).toBe("1 initiative ready for the ballot, 2 pledges to sign");
  expect(roundAdminTodoLine(2, 1)).toBe("2 initiatives ready for the ballot, 1 pledge to sign");
  expect(roundAdminTodoLine(1, 0)).toBe("1 initiative ready for the ballot");
  expect(roundAdminTodoLine(0, 3)).toBe("3 pledges to sign");
  expect(roundAdminTodoLine(0, 0)).toBeNull();
});

it("a raise at its maximum is neither funded nor open for funding", () => {
  const raises = [
    row({ title: "Full raise", type: "raise" }, 100),
    row({ title: "Young raise", type: "raise" }, 40),
  ];
  const found = (q: string) =>
    filterAdminRows(raises, parseAdminQuery(q).query).map((x) => x.initiative.title);
  expect(found("funding:funded")).toEqual([]);
  expect(found("funding:open")).toEqual(["Young raise"]);
  expect(found("type:raise")).toHaveLength(2);
});
