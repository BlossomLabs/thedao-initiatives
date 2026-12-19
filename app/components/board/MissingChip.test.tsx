import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import MissingChip from "./MissingChip";

it("says it is not funded and how much is missing", () => {
  const { container } = render(<MissingChip missing={27_000} />);
  expect(screen.getByText("Not funded · $27,000 missing")).toBeInTheDocument();
  expect(container).not.toHaveTextContent("Tier");
});
