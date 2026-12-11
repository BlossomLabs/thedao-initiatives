import { renderToString } from "react-dom/server";
import { expect, it } from "vitest";
import CountUp from "./CountUp";

it("a prerendered count shows its start value before the app runs", () => {
  const html = renderToString(<CountUp from={1_000_000} to={2_178_046} separator="," />);
  expect(html).toContain("1,000,000");
});
