import { render, screen } from "@testing-library/react";
import KeyFacts from "./KeyFacts";
import RulesPanel from "./RulesPanel";
import type { DraftInitiative, Summary } from "~/lib/api-types";

const base: DraftInitiative = {
  id: "1",
  slug: "x",
  title: "X",
  summary: "",
  details: "",
  discourseUrl: "",
  goalUsd: 600_000,
  status: "approved",
  type: "grant",
  sortRank: null,
  safeAddress: "",
  paidOutUsd: 0,
  proposer: "",
  durationMonths: 12,
  recipientTeam: "Vyper core team",
  recipientUrl: "https://vyperlang.org/",
  topup: false,
  milestoneReviewer: "",
  videos: [],
  videoThumbnail: "",
  categories: [],
  sections: {},
  milestones: [],
  links: [],
  structured: false,
  revision: 1,
  createdAt: 0,
  approvedAt: 0,
};
const summary: Summary = {
  pledged: 150_000,
  received: 0,
  donated: 0,
  total: 150_000,
  live: false,
  ledger: 0,
  paidOut: 0,
};

describe("KeyFacts", () => {
  it("shows duration and a linked recipient on a grant", () => {
    render(<KeyFacts r={base} summary={summary} />);
    expect(screen.getByText("About 12 months")).toBeInTheDocument();
    const link = screen.getByRole("link", { name: "Vyper core team" });
    expect(link).toHaveAttribute("href", "https://vyperlang.org/");
    expect(screen.queryByText(/Already committed/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Milestone reviewer/)).not.toBeInTheDocument();
  });

  it("adds the remaining amount and the reviewer on a top-up", () => {
    render(
      <KeyFacts
        r={{ ...base, topup: true, milestoneReviewer: "N. D'Andrea", durationMonths: null }}
        summary={summary}
      />,
    );
    expect(screen.getByText("Duration not stated")).toBeInTheDocument();
    expect(screen.getByText("Work already under way with another funder")).toBeInTheDocument();
    expect(screen.getByText("Already committed")).toBeInTheDocument();
    expect(screen.getByText("$150,000")).toBeInTheDocument();
    expect(screen.getByText("$450,000")).toBeInTheDocument();
    expect(screen.getByText("N. D'Andrea")).toBeInTheDocument();
  });

  it("keeps a top-up's committed amount once the funder has paid", () => {
    render(
      <KeyFacts
        r={{ ...base, topup: true }}
        summary={{ ...summary, pledged: 50_000, received: 100_000, donated: 100_000 }}
      />,
    );
    expect(screen.getByText("$150,000")).toBeInTheDocument();
    expect(screen.getByText("$450,000")).toBeInTheDocument();
  });

  it("lists the links by domain, https ones as anchors to the full URL", () => {
    render(
      <KeyFacts
        r={{
          ...base,
          type: "rfp",
          links: [
            "https://www.example.org/spec?x=1",
            "http://plain.example",
            "javascript:alert(1)",
          ],
        }}
        summary={summary}
      />,
    );
    expect(screen.getByText("Links")).toBeInTheDocument();
    const links = screen.getAllByRole("link");
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveTextContent(/^example\.org$/);
    expect(links[0]).toHaveAttribute("href", "https://www.example.org/spec?x=1");
    expect(links[0]).toHaveAttribute("title", "https://www.example.org/spec?x=1");
    expect(links[0]).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.getByText("http://plain.example")).toBeInTheDocument();
    expect(screen.getByText("javascript:alert(1)")).toBeInTheDocument();
  });

  it("shows the links it is handed in place of the initiative's, and no row without any", () => {
    const { rerender } = render(
      <KeyFacts
        r={{ ...base, type: "rfp", links: ["https://now.example"] }}
        summary={summary}
        links={["https://then.example/a"]}
      />,
    );
    expect(screen.getByRole("link", { name: "then.example" })).toBeInTheDocument();
    expect(screen.queryByText("now.example")).not.toBeInTheDocument();
    rerender(<KeyFacts r={{ ...base, type: "rfp" }} summary={summary} links={[" "]} />);
    expect(screen.queryByText("Links")).not.toBeInTheDocument();
  });

  it("hides grant-only rows on an RFP even if stale values are present", () => {
    render(<KeyFacts r={{ ...base, type: "rfp", durationMonths: 1 }} summary={summary} />);
    expect(screen.getByText("About 1 month")).toBeInTheDocument();
    expect(screen.queryByText("Vyper core team")).not.toBeInTheDocument();
  });
});

describe("RulesPanel", () => {
  it("picks the panel for the kind and stamps the version", () => {
    const { rerender } = render(<RulesPanel r={{ type: "rfp", topup: false }} />);
    expect(screen.getByRole("heading", { name: "How RFPs work" })).toBeInTheDocument();
    expect(screen.getByText(/^Rules v\d{4}-\d{2}, shown on every initiative/)).toBeInTheDocument();
    expect(screen.getByText(/30-day proposal window/)).toBeInTheDocument();
    rerender(<RulesPanel r={{ type: "grant", topup: false }} />);
    expect(screen.getByRole("heading", { name: "How grants work" })).toBeInTheDocument();
    expect(screen.getByText(/15-day window/)).toBeInTheDocument();
    expect(screen.queryByText(/challenge/i)).not.toBeInTheDocument();
    rerender(<RulesPanel r={{ type: "grant", topup: true }} />);
    expect(screen.getByRole("heading", { name: /How top-up grants work/ })).toBeInTheDocument();
    expect(screen.getByText(/no proposal window/)).toBeInTheDocument();
    expect(screen.queryByText(/challenge/i)).not.toBeInTheDocument();
  });
});

it("never renders a non-https recipient link as an anchor", () => {
  render(<KeyFacts r={{ ...base, recipientUrl: "javascript:alert(1)" }} summary={summary} />);
  expect(screen.queryByRole("link")).not.toBeInTheDocument();
  expect(screen.getByText("Vyper core team")).toBeInTheDocument();
});
