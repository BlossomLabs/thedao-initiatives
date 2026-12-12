// DonorRefunds' source as EVMcrispr compiles it: the repo's file with its npm imports
// pinned to the version vote/package.json installs, uploaded to IPFS.
import { encodeBase32 } from "@std/encoding/base32";
import { UPLOAD_URL } from "../api/services/pinata.ts";
import type { Solc } from "./refunds-evml.ts";

const CONTRACT = "vote/contracts/DonorRefunds.sol";
const OZ = "@openzeppelin/contracts";

/** The contract's source with its imports pinned: EVMcrispr takes npm imports only so. */
export function pinnedSource(
  source = Deno.readTextFileSync(CONTRACT),
  version: string = JSON.parse(Deno.readTextFileSync("vote/package.json")).devDependencies[OZ],
): string {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`${OZ} is not pinned: ${version}`);
  const out = source.replaceAll(`"${OZ}/`, `"${OZ}@${version}/`);
  const loose = out.match(/^import .*from "(?!@openzeppelin\/contracts@).*$/m);
  if (loose) throw new Error(`an import that is not pinned: ${loose[0]}`);
  return out;
}

/** Foundry's settings, so the contract deployed is the one its tests ran against. */
export function solcSettings(toml = Deno.readTextFileSync("vote/foundry.toml")): Solc {
  const of = (key: string) => {
    const value = toml.match(new RegExp(`^${key} = "?([^"\\n]+)"?$`, "m"))?.[1];
    if (!value) throw new Error(`vote/foundry.toml has no ${key}`);
    return value;
  };
  if (of("optimizer") !== "true") throw new Error("the optimizer is off in vote/foundry.toml");
  return {
    version: of("solc"),
    runs: Number(of("optimizer_runs")),
    evm: of("evm_version"),
    viaIr: of("via_ir") === "true",
  };
}

/** The CID of a file small enough to be one block (CIDv1, raw, sha2-256). */
export async function cidOf(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > 256 * 1024) throw new Error("the source is too big for one block");
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const cid = new Uint8Array([1, 0x55, 0x12, 0x20, ...hash]);
  return "b" + encodeBase32(cid).toLowerCase().replace(/=+$/, "");
}

/** Pins the source on Pinata (PINATA_JWT); its CID is computed here, not taken from there. */
export async function uploadSource(source: string, jwt: string): Promise<string> {
  const cid = await cidOf(source);
  const form = new FormData();
  form.append("file", new Blob([source], { type: "text/plain" }), "DonorRefunds.sol");
  form.append("network", "public");
  form.append("name", "DonorRefunds.sol");
  const res = await fetch(UPLOAD_URL, {
    method: "POST",
    redirect: "error",
    headers: { Authorization: "Bearer " + jwt },
    body: form,
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Pinata refused the upload (HTTP ${res.status})`);
  const got = (await res.json() as { data?: { cid?: string } }).data?.cid;
  if (got !== cid) throw new Error(`Pinata answered CID ${got}, expected ${cid}`);
  return cid;
}
