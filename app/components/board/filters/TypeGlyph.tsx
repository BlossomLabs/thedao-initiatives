import type { InitiativeType } from "@shared/initiative-type";
import type { BoardType } from "~/lib/board-view";

// The card badges' colours: RFP blue, grant green, raise violet.
const RFP = "#7eb3ff";
const GRANT = "#00ff88";
const ONE: Record<InitiativeType, { color: string; fillOpacity: string }> = {
  rfp: { color: RFP, fillOpacity: ".3" },
  grant: { color: GRANT, fillOpacity: ".22" },
  raise: { color: "#a98bff", fillOpacity: ".3" },
};

/** A type as a small badge shape in its card badge's colour; all types overlaps the two. */
export default function TypeGlyph({ type }: { type: BoardType }) {
  return (
    <svg
      viewBox="0 0 16 16"
      className="size-3.5 flex-none"
      aria-hidden="true"
      data-type-glyph={type}
    >
      {type === "all"
        ? (
          <>
            <rect
              x="1.5"
              y="3"
              width="9"
              height="7"
              rx="2"
              fill={RFP}
              fillOpacity=".35"
              stroke={RFP}
              strokeWidth="1.2"
            />
            <rect
              x="5.5"
              y="6"
              width="9"
              height="7"
              rx="2"
              fill={GRANT}
              fillOpacity=".25"
              stroke={GRANT}
              strokeOpacity=".8"
              strokeWidth="1.2"
            />
          </>
        )
        : (
          <rect
            x="2"
            y="4"
            width="12"
            height="8"
            rx="2.2"
            fill={ONE[type].color}
            fillOpacity={ONE[type].fillOpacity}
            stroke={ONE[type].color}
            strokeOpacity=".85"
            strokeWidth="1.2"
          />
        )}
    </svg>
  );
}
