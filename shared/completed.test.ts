import { expect, it } from "vitest";
import { completedLines, matchedCompleted, parseCompleted, withCompleted } from "./completed";
import { emptyMilestone } from "./draft/mod";

const ms = (name: string, over = {}) => ({ ...emptyMilestone(), name, ...over });
const rows = [ms("Compiler support"), ms("Audit | phase 1"), ms("Audit")];
const L = "https://example.org/launch";

it("reads ticks and links, however they are typed", () => {
  expect(
    parseCompleted(
      `- [x] Compiler support | ${L}\n- [ ] Audit | phase 1\n- [ ] Audit`,
      rows,
      false,
    ),
  )
    .toEqual([{ name: "Compiler support", link: L }]);
  expect(parseCompleted(`[X]  Compiler   support|${L}\r\n\r\n* [x] Audit`, rows, false))
    .toEqual([{ name: "Compiler support", link: L }, { name: "Audit", link: "" }]);
  expect(parseCompleted("", rows, false)).toEqual([]);
});

it("a | in a name is part of it", () => {
  expect(parseCompleted("- [x] Audit | phase 1", rows, false))
    .toEqual([{ name: "Audit | phase 1", link: "" }]);
  expect(parseCompleted(`- [x] Audit | phase 1 | ${L}`, rows, false))
    .toEqual([{ name: "Audit | phase 1", link: L }]);
});

it("a wrong line is refused, and quoted", () => {
  const bad = (raw: string) => () => parseCompleted(raw, rows, false);
  expect(bad("- [x] Compiler")).toThrow("Milestones: no milestone is called “Compiler”.");
  expect(bad("- [x] Audit\n- [ ] Audit")).toThrow("Milestones: “Audit” is listed twice.");
  expect(bad(`- [ ] Audit | ${L}`)).toThrow("Milestones: “Audit” has a link but no x.");
  expect(bad("Audit")).toThrow(
    "Milestones: each line is like “- [x] Name | https://…”. Got “Audit”.",
  );
});

it("same-named milestones match in order", () => {
  const twice = [ms("Audit"), ms("Audit")];
  const marks = parseCompleted("- [ ] Audit\n- [x] Audit", twice, false);
  expect(marks).toEqual([{ name: "Audit", link: "", nth: 1, of: 2 }]);
  expect(withCompleted(twice, marks, false).map((m) => m.done)).toEqual([false, true]);
  expect(completedLines(twice, marks, false)).toEqual(["- [ ] Audit", "- [x] Audit"]);
});

it("the lines read back as the same marks; a renamed one comes last", () => {
  const marks = [{ name: "Compiler support", link: L }];
  const lines = completedLines(rows, marks, false);
  expect(lines).toEqual([`- [x] Compiler support | ${L}`, "- [ ] Audit | phase 1", "- [ ] Audit"]);
  expect(parseCompleted(lines.join("\n"), rows, false)).toEqual(marks);
  const renamed = [ms("Solc support"), rows[2]];
  expect(completedLines(renamed, marks, false))
    .toEqual(["- [ ] Solc support", "- [ ] Audit", `- [x] Compiler support | ${L}`]);
  expect(matchedCompleted(renamed, marks, false)).toEqual([]);
  expect(withCompleted(renamed, marks, false).some((m) => m.done)).toBe(false);
});

it("done in the text counts on a top-up only", () => {
  const text = [ms("Spec", { done: true, link: L }), ms("Build", { done: true })];
  expect(withCompleted(text, [], false).map((m) => [m.done, m.link])).toEqual([[false, ""], [
    false,
    "",
  ]]);
  expect(withCompleted(text, [], true).map((m) => [m.done, m.link])).toEqual([[true, L], [
    true,
    "",
  ]]);
  const lines = completedLines(text, [], true);
  expect(lines).toEqual([`- [x] Spec | ${L}`, "- [x] Build"]);
  // Nothing new: nothing stored.
  expect(parseCompleted(lines.join("\n"), text, true)).toEqual([]);
  const own = parseCompleted("- [x] Spec | https://example.org/2\n- [x] Build", text, true);
  expect(own).toEqual([{ name: "Spec", link: "https://example.org/2", linkOnly: true }]);
  expect(withCompleted(text, own, true)[0].link).toBe("https://example.org/2");
  const msg = "Milestones: “Spec” is marked done in the text. Change it on the edit page.";
  expect(() => parseCompleted("- [ ] Spec\n- [x] Build", text, true)).toThrow(msg);
  expect(() => parseCompleted("- [x] Build", text, true)).toThrow(msg);
  expect(() => parseCompleted("- [x] Spec\n- [x] Build", text, true)).toThrow(msg);
});

it("a mark never moves to another milestone of the same name", () => {
  const marks = parseCompleted("- [x] Audit\n- [ ] Audit", [ms("Audit"), ms("Audit")], false);
  // The marked one is renamed, or removed: the other was never completed.
  for (const left of [[ms("Audit 1"), ms("Audit")], [ms("Audit")]]) {
    expect(withCompleted(left, marks, false).some((m) => m.done)).toBe(false);
    expect(completedLines(left, marks, false).at(-1)).toBe("- [x] Audit");
  }
});

it("another link for a milestone done in the text goes when the text no longer says done", () => {
  const own = [{ name: "Spec", link: "https://example.org/2", linkOnly: true as const }];
  const undone = [ms("Spec")];
  expect(withCompleted(undone, own, true)[0]).toMatchObject({ done: false, link: "" });
  expect(completedLines(undone, own, true)).toEqual(["- [ ] Spec"]);
  expect(matchedCompleted(undone, own, true)).toEqual([]);
  // No longer a top-up: its text doesn't count either.
  expect(matchedCompleted([ms("Spec", { done: true })], own, false)).toEqual([]);
  expect(matchedCompleted([ms("Spec", { done: true })], own, true)).toEqual(own);
});

it("spaces in the box are fine, and a | in a link is part of it", () => {
  expect(parseCompleted("- [ x ] Audit\n- [  ] Compiler support", rows, false))
    .toEqual([{ name: "Audit", link: "" }]);
  const odd = "https://example.org/a|b";
  expect(parseCompleted(`- [x] Audit | phase 1 | ${odd}`, rows, false))
    .toEqual([{ name: "Audit | phase 1", link: odd }]);
  const text = [ms("Spec", { done: true, link: odd })];
  expect(parseCompleted(completedLines(text, [], true).join("\n"), text, true)).toEqual([]);
  expect(() => parseCompleted(`- [x] Nope | ${odd}`, rows, false)).toThrow("called “Nope”");
});
