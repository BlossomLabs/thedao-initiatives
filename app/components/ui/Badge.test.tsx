import { readFileSync } from "node:fs";
import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { TypeBadge } from "./Badge";

it("names each type, a raise in its own violet", () => {
  render(
    <>
      <TypeBadge type="rfp" inline />
      <TypeBadge type="grant" inline />
      <TypeBadge type="raise" inline />
    </>,
  );
  expect(screen.getByText("RFP")).toHaveClass("t-rfp");
  expect(screen.getByText("Grant")).toHaveClass("t-grant");
  const raise = screen.getByText("Raise");
  expect(raise).toHaveClass("type-badge", "t-raise");
  expect(raise).not.toHaveClass("t-rfp");
  const rule = /\.t-raise \{([^}]*)\}/.exec(readFileSync("app/app.css", "utf8"))?.[1];
  expect(rule).toContain("text-[#e2d6ff]");
  expect(rule).toContain("border-[#a98bff]");
  expect(rule).toContain("bg-[rgba(160,108,255,.24)]");
});
