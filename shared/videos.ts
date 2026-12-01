/** An initiative's videos: one per line, what it is and its IPFS CID
 * ("- 1080p WEBM Qm…"). The same lines in the admin's field and in the `videos:`
 * front matter of its .md file. */

export interface Video {
  /** "1080p WEBM" */
  label: string;
  /** IPFS CID, v0 (Qm…) or v1 (b…). */
  cid: string;
}

/** Where they are played from: the CSP's `media-src` (`api/lib/site-headers.ts`). */
export const VIDEO_HOST = "https://ipfs.blossom.software";

export const MAX_VIDEOS = 8;
const MAX_LABEL = 40;

const CID = "(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{58,100})";
/** A CID, which may come as ipfs://… or a gateway link. */
const REF = `(?:ipfs://|https://\\S+/ipfs/)?${CID}/?`;
const REF_LINE = new RegExp(`^${REF}$`);
/** `<label> <CID>`, after an optional bullet. */
const LINE = new RegExp(`^(?:[-*+]\\s*)?([^\\s*+-].*?)\\s+${REF}$`);

/** The lines as a list, or an Error that says which line is wrong. */
export function parseVideos(raw: string): Video[] {
  const out: Video[] = [];
  for (const line of raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
    const m = LINE.exec(line);
    if (!m) {
      throw new Error(
        `Videos: each line is a name and an IPFS CID, like “- 1080p WEBM Qm…”. Got “${
          line.slice(0, 80)
        }”.`,
      );
    }
    const [, label, cid] = m;
    if (label.length > MAX_LABEL) {
      throw new Error(`Videos: a name is at most ${MAX_LABEL} characters.`);
    }
    if (out.some((v) => v.cid === cid)) throw new Error(`Videos: ${cid} is listed twice.`);
    out.push({ label, cid });
  }
  if (out.length > MAX_VIDEOS) throw new Error(`Videos: at most ${MAX_VIDEOS}.`);
  return out;
}

export const videoLines = (videos: readonly Video[]): string[] =>
  videos.map((v) => `- ${v.label} ${v.cid}`);

/** The thumbnail's CID, "" when there is none, or an Error. */
export function parseThumbnail(raw: string): string {
  const ref = raw.trim();
  if (!ref) return "";
  const m = REF_LINE.exec(ref);
  if (!m) throw new Error(`Video thumbnail: an IPFS CID. Got “${ref.slice(0, 80)}”.`);
  return m[1];
}

export const videoUrl = (cid: string): string => `${VIDEO_HOST}/ipfs/${cid}`;

/** The browser takes the first source it can play and whose screen matches. */
export interface VideoSource {
  src: string;
  type?: "video/webm" | "video/mp4";
  /** Phones only. */
  phone?: true;
}

/** Their order in a player, from the names: the largest first, and before it, for phones,
 * the smallest (an MP4 before a WebM of its size: every phone plays it). A name without a
 * size ("MP4") counts as 1080p; the rest keep their order. */
export function videoSources(videos: readonly Video[]): VideoSource[] {
  const all = videos.map(({ label, cid }) => {
    const type: VideoSource["type"] = /webm/i.test(label)
      ? "video/webm"
      : /mp4/i.test(label)
      ? "video/mp4"
      : undefined;
    const height = /\b4k\b/i.test(label) ? 2160 : Number(/(\d{3,4})p\b/i.exec(label)?.[1] ?? 1080);
    return { height, source: { src: videoUrl(cid), ...(type ? { type } : {}) } as VideoSource };
  });
  const large = [...all].sort((a, b) => b.height - a.height);
  const mp4 = (x: typeof all[number]) => x.source.type === "video/mp4" ? 0 : 1;
  const small = [...all].sort((a, b) => a.height - b.height || mp4(a) - mp4(b))[0];
  const sources = large.map((x) => x.source);
  return small && small.source !== sources[0]
    ? [{ ...small.source, phone: true }, ...sources]
    : sources;
}
