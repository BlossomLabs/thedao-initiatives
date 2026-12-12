// EVML (EVMcrispr) scripts for DonorRefunds. Every transaction around the refunds is
// one of these, run by the user in the EVMcrispr terminal: first a rehearsal on a
// fork, then the real thing. scripts/refunds-deploy.ts writes them; nothing here sends.
import { keccak256, toHex } from "viem";

/** A string argument, written quoted; anything else is written as it is. */
export type Text = { text: string };
export type Arg = string | Text | Arg[];
export type Call = { to: string; sig: string; args: Arg[]; value?: bigint };

export const EVML_DIR = "vote/refunds/evml";
export const ZERO = "0x0000000000000000000000000000000000000000";
export const ROLES = {
  admin: `0x${"00".repeat(32)}`,
  pauser: keccak256(toHex("PAUSER_ROLE")),
} as const;

function arg(a: Arg): string {
  if (Array.isArray(a)) return `[${a.map(arg).join(" ")}]`;
  if (typeof a === "object") {
    // EVML strings have no escapes.
    if (a.text.includes('"')) {
      throw new Error(`a string argument cannot hold a double quote: ${a.text}`);
    }
    return `"${a.text}"`;
  }
  return a;
}

/** One `exec` line (EVML has no line continuation). */
export function execLine(c: Call): string {
  const args = c.args.map(arg).join(" ");
  return `exec ${c.to} "${c.sig}"${args ? ` ${args}` : ""}${c.value ? ` --value ${c.value}` : ""}`;
}

/**
 * A Safe transaction: the calls run as the Safe on a fork, with `checks` (boolean EVML
 * expressions) asserted after them; then the same calls proposed to the Safe for its
 * owners to confirm and execute.
 */
export function safeScript(
  o: { safe: string; calls: Call[]; checks: string[]; origin: string },
): string {
  if (o.origin.includes('"')) throw new Error("the origin cannot hold a double quote");
  const calls = o.calls.map(execLine);
  return [
    "load safe",
    "load sim",
    "load lang",
    "",
    "# Rehearsal: the calls run as the Safe on a fork of the chain, then the checks.",
    `sim:fork --as ${o.safe} (`,
    ...calls.map((l) => `  ${l}`),
    ...o.checks.map((c) => `  sim:expect ${c}`),
    ")",
    "",
    "# The real proposal, for the Safe's owners to confirm and execute.",
    `safe:propose ${o.safe} (`,
    ...calls.map((l) => `  ${l}`),
    `) --origin "${o.origin}"`,
    "",
  ].join("\n");
}

/**
 * Calls from one wallet (a pauser, say): rehearsed as that wallet on a fork, then sent
 * from the wallet connected in EVMcrispr, which must be `from`.
 */
export function walletScript(o: { from: string; calls: Call[]; checks: string[] }): string {
  const calls = o.calls.map(execLine);
  return [
    "load sim",
    "",
    `# Rehearsal: the calls run as ${o.from} on a fork of the chain, then the checks.`,
    `sim:fork --as ${o.from} (`,
    ...calls.map((l) => `  ${l}`),
    ...o.checks.map((c) => `  sim:expect ${c}`),
    ")",
    "",
    `# The real calls: run from ${o.from}.`,
    ...calls,
    "",
  ].join("\n");
}

/** The compiler settings, vote/foundry.toml's. */
export type Solc = { version: string; runs: number; evm: string; viaIr: boolean };

/**
 * The deployment from the user's own wallet, rehearsed on a fork first, then verified.
 * EVMcrispr compiles the contract from its source on IPFS (scripts/refunds-source.ts).
 */
export function deployScript(o: {
  cid: string;
  solc: Solc;
  admin: string;
  pausers: string[];
  sweepRecipient: string;
  deadline: bigint;
}): string {
  const ctor = `--constructor "constructor(address,address[],address,uint64)" ` +
    `--constructor-args [${o.admin} [${o.pausers.join(" ")}] ${o.sweepRecipient} ${o.deadline}]`;
  const deploy = `contracts:deploy $refunds $build ${ctor}`;
  const verify = `contracts:verify $refunds --source $build ${ctor}`;
  const role = (r: string, who: string, want: boolean) =>
    `sim:expect @bool(@get($refunds "hasRole(bytes32,address)(bool)" ${r} ${who}) == ${want})`;
  return [
    "load contracts",
    "load sim",
    "",
    "# vote/contracts/DonorRefunds.sol, its OpenZeppelin imports pinned to one npm version.",
    `set $build @contracts:solidity("ipfs://${o.cid}" version:${o.solc.version} ` +
    `runs:${o.solc.runs} evm:${o.solc.evm} via-ir:${o.solc.viaIr} contract:DonorRefunds)`,
    "",
    "# Rehearsal on a fork: deploy, check the roles, check the source verifies.",
    "sim:fork (",
    `  ${deploy}`,
    `  ${role(ROLES.admin, o.admin, true)}`,
    ...o.pausers.map((p) => `  ${role(ROLES.pauser, p, true)}`),
    `  ${role(ROLES.admin, "@me", false)}`,
    `  ${role(ROLES.pauser, "@me", false)}`,
    `  sim:expect @bool(@get($refunds "sweepRecipient()(address)") == ${o.sweepRecipient})`,
    `  sim:expect @bool(@get($refunds "deadline()(uint64)") == ${o.deadline})`,
    `  sim:expect @bool(@get($refunds "treeCount()(uint256)") == 0)`,
    `  ${verify}`,
    ")",
    "",
    "# The real deployment, then the source on Etherscan.",
    deploy,
    `print $refunds`,
    verify,
    "",
  ].join("\n");
}

/** Where a script is written: vote/refunds/evml/<date>-<step>[-<slug>].evml */
export function evmlPath(
  step: string,
  slug?: string,
  date = new Date().toISOString().slice(0, 10),
): string {
  return `${EVML_DIR}/${date}-${step}${slug ? `-${slug}` : ""}.evml`;
}
