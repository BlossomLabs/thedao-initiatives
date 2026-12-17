// DonorClaims' source as EVMcrispr compiles it: the repo's file with its npm imports
// pinned to the version vote/package.json installs. And the upload to IPFS, which the
// donors' trees go through too.
import { cidOf } from "../api/lib/ipfs.ts";
import { UPLOAD_URL } from "../api/services/pinata.ts";
import type { Solc } from "./claims-evml.ts";

const CONTRACT = "vote/contracts/DonorClaims.sol";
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

/** Pins a text file on Pinata (PINATA_JWT); its CID is computed here, not taken from there. */
export async function uploadText(text: string, name: string, jwt: string): Promise<string> {
  const cid = await cidOf(text);
  const form = new FormData();
  form.append("file", new Blob([text], { type: "text/plain" }), name);
  form.append("network", "public");
  form.append("name", name);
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
