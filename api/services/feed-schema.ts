const BUDGET_LINE = {
  type: "object",
  required: ["name", "minUsd", "maxUsd", "each", "intro", "tags", "items"],
  properties: {
    name: { type: "string" },
    minUsd: { type: "number" },
    maxUsd: { type: "number" },
    each: { type: "boolean", description: "The range is for each team" },
    intro: { type: "string", description: "Markdown" },
    tags: { type: "array", items: { type: "string" }, description: "Teams, projects" },
    items: {
      type: "array",
      items: {
        type: "object",
        required: ["title", "text", "tags"],
        properties: {
          title: { type: "string" },
          text: { type: "string", description: "Markdown" },
          tags: { type: "array", items: { type: "string" } },
        },
      },
    },
  },
} as const;

/** JSON Schema (2020-12) of GET /api/initiatives.json. */
export const FEED_JSON_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "/api/initiatives.schema.json",
  title: "TheDAO Security Fund approved initiatives",
  type: "object",
  required: ["schemaVersion", "generatedAt", "count", "totals", "initiatives"],
  properties: {
    schemaVersion: { const: 4 },
    generatedAt: { type: "string", format: "date-time" },
    count: {
      type: "integer",
      minimum: 0,
      description: "Initiatives in this response (after filters)",
    },
    totals: {
      type: "object",
      description: "Across every approved initiative, whatever the filters",
      required: ["goalUsd", "raisedUsd", "backers", "rfps", "grants", "raises"],
      properties: {
        goalUsd: {
          type: "number",
          description: "What the RFPs and grants ask, without the raises (see their marks)",
        },
        raisedUsd: { type: "number", description: "Of every initiative, raises included" },
        backers: { type: "integer" },
        rfps: { type: "integer" },
        grants: { type: "integer" },
        raises: { type: "integer" },
      },
    },
    initiatives: { type: "array", items: { $ref: "#/$defs/initiative" } },
  },
  $defs: {
    initiative: {
      type: "object",
      required: [
        "slug",
        "url",
        "markdownUrl",
        "title",
        "type",
        "categories",
        "status",
        "summary",
        "goalUsd",
        "raisedUsd",
        "fromVote",
        "pctFunded",
        "backers",
        "donate",
        "pledges",
        "sections",
        "milestones",
        "links",
      ],
      properties: {
        slug: { type: "string" },
        url: { type: "string", format: "uri" },
        markdownUrl: { type: "string", format: "uri" },
        title: { type: "string" },
        type: { enum: ["rfp", "grant", "raise"] },
        categories: {
          type: "array",
          description: "Primary first",
          maxItems: 3,
          items: {
            type: "object",
            required: ["slug", "label"],
            properties: { slug: { type: "string" }, label: { type: "string" } },
          },
        },
        status: {
          enum: ["open", "ballot", "funded", "closed"],
          description: "closed: a raise that takes no more pledges or donations; see state",
        },
        summary: { type: "string" },
        goalUsd: { type: "number", description: "For a raise, its maximum" },
        raisedUsd: { type: "number", description: "Pledges plus donations" },
        fromVote: {
          type: ["object", "null"],
          description:
            "The tier TheDAO's closed vote chose it in, and what TheDAO pays: what donations and pledges leave missing to its goal. Null when the vote didn't choose it",
          required: ["tier", "usd"],
          properties: { tier: { enum: ["S", "A", "B"] }, usd: { type: "number" } },
        },
        pctFunded: {
          type: "number",
          minimum: 0,
          maximum: 100,
          description: "Raised plus what TheDAO pays, of the goal (for a raise, of its maximum)",
        },
        backers: { type: "integer", minimum: 0 },
        recipientTeam: { type: ["string", "null"] },
        recipientUrl: { type: ["string", "null"] },
        durationMonths: { type: ["integer", "null"] },
        approvedAt: { type: ["string", "null"], format: "date-time" },
        createdAt: { type: ["string", "null"], format: "date-time" },
        donate: {
          type: ["object", "null"],
          required: ["safeAddress", "chainId", "chain", "tokens", "enabled"],
          properties: {
            safeAddress: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" },
            chainId: { type: "integer" },
            chain: { type: "string" },
            enabled: { type: "boolean" },
            tokens: {
              type: "array",
              items: {
                type: "object",
                required: ["symbol", "address", "decimals"],
                properties: {
                  symbol: { type: "string" },
                  address: { type: ["string", "null"], description: "null for native ETH" },
                  decimals: { type: "integer" },
                },
              },
            },
          },
        },
        pledges: {
          type: "array",
          items: {
            type: "object",
            required: ["company", "amountUsd", "status"],
            properties: {
              company: { type: "string" },
              amountUsd: { type: "number" },
              status: { enum: ["pledged", "received"] },
            },
          },
        },
        sections: {
          type: "array",
          items: {
            type: "object",
            required: ["key", "heading", "markdown"],
            properties: {
              key: { type: "string" },
              heading: { type: "string" },
              markdown: { type: "string" },
            },
          },
        },
        milestones: {
          type: "array",
          items: {
            type: "object",
            required: ["name", "amountUsd", "adoption", "done", "targetMonth", "criteria"],
            properties: {
              name: { type: "string" },
              amountUsd: { type: "number" },
              adoption: { type: "boolean" },
              done: { type: "boolean" },
              targetMonth: { type: ["string", "null"] },
              criteria: { type: "array", items: { type: "string" } },
            },
          },
        },
        links: { type: "array", items: { type: "string" } },
        videos: {
          type: "array",
          description: "On IPFS, one per format",
          items: {
            type: "object",
            required: ["label", "cid"],
            properties: { label: { type: "string" }, cid: { type: "string" } },
          },
        },
        videoThumbnail: { type: ["string", "null"], description: "IPFS CID" },
        details: { type: ["string", "null"], description: "Legacy single-body text" },
        marks: {
          type: "array",
          description:
            "Raises only. The goals, lowest first: the first is the minimum, the last the maximum. The minimum counts as reached once the team confirmed it",
          minItems: 2,
          maxItems: 6,
          items: {
            type: "object",
            required: ["usd", "label", "reached"],
            properties: {
              usd: { type: "number" },
              label: { type: "string" },
              reached: { type: "boolean" },
            },
          },
        },
        closesAt: {
          type: "string",
          format: "date-time",
          description: "Raises only. When it closes, or closed",
        },
        state: {
          enum: ["open", "reached", "full", "closing", "closed", "missed"],
          description:
            "Raises only. open: its minimum isn't reached, or not confirmed yet; reached: it is confirmed, and the raise still takes money; full: at its maximum; closing: past its closing time, the final total not confirmed yet; closed: ended with its minimum reached; missed: ended under it, so no pledge comes due",
        },
        pledgeNote: {
          type: "string",
          description:
            "Raises only. What the team says of pledging now, empty once it takes no money",
        },
        donateNote: {
          type: "string",
          description:
            "Raises only. What the team says of donating now, empty once it takes no money",
        },
        budget: {
          type: "array",
          description:
            "Raises only. What the money pays for, a range per line (one amount: both ends the same)",
          items: BUDGET_LINE,
        },
        budgetNote: { type: "string", description: "Raises only. Markdown, empty for none" },
        beyond: {
          type: "array",
          description: "Raises only. What comes past the minimum, no amounts; empty for none",
          items: {
            type: "object",
            required: ["title", "text"],
            properties: {
              title: { type: "string" },
              text: { type: "string", description: "Markdown" },
            },
          },
        },
        example: {
          type: ["object", "null"],
          description:
            "Raises only. How a larger total could be spent. Hypothetical: nothing in it is decided. Null for none",
          required: ["usd", "note", "budget"],
          properties: {
            usd: { type: "number", description: "The total it assumes" },
            note: { type: "string", description: "Markdown, empty for none" },
            budget: { type: "array", items: BUDGET_LINE },
          },
        },
        questions: {
          type: "array",
          description: "Raises only",
          items: {
            type: "object",
            required: ["question", "answer"],
            properties: {
              question: { type: "string" },
              answer: { type: "string", description: "Markdown" },
            },
          },
        },
      },
      allOf: [
        {
          if: { properties: { type: { const: "raise" } } },
          then: {
            required: [
              "marks",
              "closesAt",
              "state",
              "pledgeNote",
              "donateNote",
              "budget",
              "budgetNote",
              "beyond",
              "example",
              "questions",
            ],
          },
        },
      ],
    },
  },
} as const;
