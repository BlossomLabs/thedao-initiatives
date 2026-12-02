/** The donate forms' accent: the picked chip and the focused field. Green, red like the
 * vote page's gaps, or grey like its lock-in figures (the tier settling now). */
export type Accent = "green" | "red" | "grey";
export const ACCENT: Record<Accent, { picked: string; idle: string; focus: string }> = {
  green: {
    picked: "border-dao-green bg-dao-green font-medium text-white",
    idle:
      "border-edge2 bg-white/5 text-soft hover:border-[rgba(92,183,90,.6)] hover:text-dao-green",
    focus: "focus-within:border-[rgba(92,183,90,.6)]",
  },
  red: {
    picked: "border-dao-red bg-dao-red font-medium text-white",
    idle: "border-edge2 bg-white/5 text-soft hover:border-dao-red/60 hover:text-[#ff8a88]",
    focus: "focus-within:border-dao-red/60",
  },
  grey: {
    picked: "border-transparent bg-white/[.22] font-medium text-white",
    idle: "border-edge2 bg-white/5 text-soft hover:border-white/40 hover:text-white",
    focus: "focus-within:border-white/40",
  },
};
