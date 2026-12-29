/** Keys whose indented continuation lines stay separate lines. */
const LINE_KEYS = new Set(["backers", "videos", "marks"]);

/** A content file's '---' front matter and the text after it. Indented lines continue a
 * value. Null when it doesn't start with one. */
export function readFrontMatter(
  text: string,
): { fields: Record<string, string>; body: string } | null {
  const m = /^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/.exec(text);
  if (!m) return null;
  const [, head, body] = m;
  const fields: Record<string, string> = {};
  let key: string | null = null;
  for (const line of head.split("\n")) {
    if (/^[ \t]/.test(line) && key) {
      fields[key] += (LINE_KEYS.has(key) ? "\n" : " ") + line.trim();
      continue;
    }
    const idx = line.indexOf(":");
    if (idx <= 0 || !line.slice(0, idx).trim()) {
      throw new Error(`bad frontmatter line: ${JSON.stringify(line)}`);
    }
    key = line.slice(0, idx).trim().toLowerCase();
    fields[key] = line.slice(idx + 1).trim();
  }
  return { fields, body };
}
