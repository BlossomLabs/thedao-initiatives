// @vitest-environment node
import { parseAst } from "vite";
import { expect, it } from "vitest";
import { avoidedWords } from "@shared/raise-words";

const SOURCES: Record<string, string> = import.meta.glob(
  [
    "./*.{ts,tsx}",
    "../admin/raise/*.{ts,tsx}",
    "../../../shared/raise.ts",
    "!**/*.test.*",
    "!**/fixtures.ts",
  ],
  { query: "?raw", import: "default", eager: true },
);

/** The strings and the JSX text of a source file: no names, comments or imports. */
function copyOf(source: string): string[] {
  const out: string[] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    const n = node as Record<string, unknown> & { value?: unknown };
    if (n.type === "ImportDeclaration") return;
    if ((n.type === "Literal" || n.type === "JSXText") && typeof n.value === "string") {
      out.push(n.value);
    }
    if (n.type === "TemplateElement") out.push((n.value as { cooked: string }).cooked);
    Object.values(n).forEach(walk);
  };
  walk(parseAst(source, { lang: "tsx" }));
  return out;
}
const avoidedIn = (source: string) => copyOf(source).flatMap(avoidedWords);

it("finds the words in copy, and only there", () => {
  expect(avoidedIn(`
    import { held } from "./escrow";
    // It is held and reserved.
    const reserved = held.claimable;
    export default () => <p className={reserved}>{held} is safe</p>;
  `)).toEqual([]);
  expect(avoidedIn(`
    const a = "Refundable until May";
    const b = \`\${a}: Held by 3
      of 5\`;
    export default () => <p title="In escrow">Reserved, claimable, <b>quantum-safe</b></p>;
  `)).toEqual([
    "refundable",
    "held",
    "escrow",
    "reserved",
    "claimable",
    "quantum-safe",
  ]);
  expect(avoidedWords("A 3 of 5, 3-of-5 or 13 of 50, quantum proof, withheld, refunds.")).toEqual([
    "3 of 5",
    "3-of-5",
    "quantum proof",
    "refunds",
  ]);
});

it("the site's own words on a raise use none of them", () => {
  const files = Object.keys(SOURCES);
  for (
    const dir of ["./RaiseMain.tsx", "../admin/raise/RaiseCard.tsx", "../../../shared/raise.ts"]
  ) {
    expect(files).toContain(dir);
  }
  const found = files.flatMap((f) => avoidedIn(SOURCES[f]).map((w) => `${f}: ${w}`));
  expect(found).toEqual([]);
});
