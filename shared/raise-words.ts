/** Words a raise's text never uses: they promise more than the site does, or name the wrong
 * Safe. A test checks the site's own copy, and a sync warns about a file's. */
const AVOIDED =
  /\b(?:refund\w*|claimable|held|escrow\w*|reserved|3[\s-]of[\s-]5|quantum[\s-](?:safe|proof))\b/gi;

/** The ones in a text, each once, in small letters. Web addresses don't count. */
export const avoidedWords = (text: string): string[] => [
  ...new Set(
    (text.replace(/https?:\/\/\S+/g, "").match(AVOIDED) ?? [])
      .map((w) => w.toLowerCase().replace(/\s/g, " ")),
  ),
];
