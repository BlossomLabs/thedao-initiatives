/** Small text files on IPFS, read by a CID that came with the code: what a gateway answers
 * is checked against it, so any gateway will do. */
import { encodeBase32 } from "@std/encoding/base32";

/** The CID of a file small enough to be one block (CIDv1, raw, sha2-256). */
export async function cidOf(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > 256 * 1024) throw new Error("the file is too big for one block");
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const cid = Uint8Array.from([0x01, 0x55, 0x12, 0x20, ...hash]);
  return "b" + encodeBase32(cid).toLowerCase().replaceAll("=", "");
}

/** The file `cid` names, from the first gateway (a host name) that has it. */
export async function readIpfs(
  cid: string,
  gateways: string[],
  f: typeof fetch = fetch,
): Promise<string> {
  const failed: string[] = [];
  for (const gateway of gateways) {
    try {
      const res = await f(`https://${gateway}/ipfs/${cid}`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (await cidOf(text) !== cid) throw new Error("not the file asked for");
      return text;
    } catch (e) {
      failed.push(`${gateway}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  throw new Error(`${cid} can't be read from IPFS (${failed.join("; ")})`);
}
