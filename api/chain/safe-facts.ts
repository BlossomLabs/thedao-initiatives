/**
 * An existing Safe, read from the chain and judged before an initiative takes donations at
 * it. Only an untouched official Safe v1.4.1 or v1.5.0 passes: whatever else could move the
 * money, or stop it from moving, is refused. An answer that is missing or can't be read is
 * SafeCheckError, never a Safe. The ones the site deploys itself go through verifySafe.
 *
 * Its getters alone prove little: code that ran inside the Safe before (in setup(), under
 * another singleton, in a delegatecall) can leave an owner or a module that no list shows. So
 * its creation is read too, and a Safe is only chosen while its nonce is 0.
 *
 * One clean creation is not enough either: a contract can create a Safe, approve tokens from
 * it and destroy it, all in one transaction, then create it again at the same address with
 * honest signers. The approvals stay in the tokens. That needs a setup() the address says
 * nothing about, so setup() must have been called by the official factory: then the address
 * (CREATE2, whose salt hashes that call) commits to these signers, and any Safe there before
 * had the same ones.
 */
import { SAFE_FALLBACK_HANDLER, SAFE_PROXY_FACTORY, SAFE_SINGLETON } from "../config.ts";
import { SEL_GET_OWNERS, SEL_GET_THRESHOLD } from "./abi.ts";
import { addrEq, toChecksum } from "./address.ts";
import { eventTopic, hexToBytes, keccakHex, utf8 } from "./keccak.ts";
import { ethCall, getBlockNumber, type Rpc } from "./rpc.ts";

type SafeVersion = "1.4.1" | "1.5.0";

export interface SafeFacts {
  /** Checksummed, like every address here. */
  address: string;
  /** Null when the code, singleton and fallback handler aren't all of one official version. */
  version: SafeVersion | null;
  threshold: number;
  /** In the chain's order. */
  owners: string[];
  modules: string[];
  guard: string;
  moduleGuard: string;
  /** keccak256 of the proxy's code; null when there is no contract. */
  codeHash: string | null;
  singleton: string;
  handler: string;
  /** How many transactions its signers have sent from it. */
  nonce: number;
  /** Null when it was not looked for, or the official factory did not create this Safe. */
  creation: SafeCreation | null;
}

interface SafeCreation {
  tx: string;
  singleton: string;
  /** Every SafeSetup of the Safe in the block it was created in. */
  setups: {
    tx: string;
    /** Who called setup(). */
    initiator: string;
    owners: string[];
    threshold: number;
    initializer: string;
    handler: string;
  }[];
}

/** The chain could not be asked, or its answer not read: no verdict on the Safe. */
export class SafeCheckError extends Error {
  constructor() {
    super("Couldn't check this Safe on-chain. Try again in a minute.");
  }
}

/** The official deployments on mainnet (github.com/safe-global/safe-deployments). */
const OFFICIAL: Record<
  SafeVersion,
  { singleton: string; handler: string; codeHash: string; factory: string; toL2Setup: string }
> = {
  "1.4.1": {
    singleton: SAFE_SINGLETON,
    handler: SAFE_FALLBACK_HANDLER,
    codeHash: "0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c",
    factory: SAFE_PROXY_FACTORY,
    toL2Setup: "0xBD89A1CE4DDe368FFAB0eC35506eEcE0b1fFdc54",
  },
  "1.5.0": {
    singleton: "0xFf51A5898e281Db6DfC7855790607438dF2ca44b",
    handler: "0x3EfCBb83A4A7AfcB4F68D501E2c2203a38be77f4",
    codeHash: "0x4e381985ca68b3e5d27b4425fa581c19cf33146d3f887a3cfca96f55528ea46f",
    factory: "0x14F2982D601c9458F93bd70B218933A6f8165e7b",
    toL2Setup: "0x900C7589200010D6C6eCaaE5B06EBe653bc2D82a",
  },
};
const versionBy = (key: "singleton" | "handler" | "codeHash", value: string | null) =>
  (Object.keys(OFFICIAL) as SafeVersion[]).find((v) =>
    value !== null && addrEq(OFFICIAL[v][key], value)
  ) ?? null;

const HANDLER_SLOT = keccakHex(utf8("fallback_manager.handler.address"));
/** keccak256("guard_manager.guard.address") and keccak256("module_manager.module_guard.address"). */
const GUARD_SLOT = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8";
const MODULE_GUARD_SLOT = "0xb104e0b93118902c651344349b610029d694cfdec91c589c91ebafbcd0289947";
/** getModulesPaginated(0x1, 10): 0x1 starts the list, and ends it. */
const GET_MODULES = "0xcc2f8452" + "1".padStart(64, "0") + "a".padStart(64, "0");

const SEL_NONCE = "0xaffed0e0";
const PROXY_CREATION = eventTopic("ProxyCreation(address,address)");
const SAFE_SETUP = eventTopic("SafeSetup(address,address[],uint256,address,address)");

/** For the whole check: the search for the creation alone is about 25 calls in a row. */
const TIMEOUT_MS = 25_000;

const ZERO = "0x" + "0".repeat(40);
const LIST_END = "0x" + "1".padStart(40, "0");

/** The 32-byte words of an answer; throws on anything else. */
function words(answer: unknown): string[] {
  if (typeof answer !== "string" || !/^0x(?:[0-9a-f]{64})+$/i.test(answer)) {
    throw new Error("not 32-byte words");
  }
  return answer.slice(2).match(/.{64}/g)!;
}

function addressIn(word: string | undefined): string {
  if (!word || !/^0{24}/.test(word)) throw new Error("not an address");
  return toChecksum("0x" + word.slice(24));
}

/** The address in an answer or a topic that is one word. */
function oneAddress(answer: unknown): string {
  const all = words(answer);
  if (all.length !== 1) throw new Error("not one word");
  return addressIn(all[0]);
}

function smallNumber(word: string | undefined): number {
  const n = Number(BigInt("0x" + word));
  if (!Number.isSafeInteger(n)) throw new Error("not a small number");
  return n;
}

/** An address[] whose offset is in word `at`, and which is the last thing in the answer. */
function addressList(all: string[], at: number): string[] {
  const start = smallNumber(all[at]) / 32;
  const length = smallNumber(all[start]);
  const list = all.slice(start + 1);
  if (list.length !== length) throw new Error("not a whole list");
  return list.map(addressIn);
}

/** The bytecode in an answer, "0x" for none; throws on anything else. */
function bytecode(answer: unknown): string {
  if (typeof answer !== "string" || !/^0x(?:[0-9a-f]{2})*$/i.test(answer)) {
    throw new Error("not bytecode");
  }
  return answer;
}

const hex = (block: number) => "0x" + block.toString(16);

/** The first block with code at `address`, which has some at `head`, by halving. Needs an
 * archive node. */
async function firstBlock(rpc: Rpc, address: string, head: number): Promise<number> {
  const hasCode = async (block: number) =>
    bytecode(await rpc("eth_getCode", [address, hex(block)])) !== "0x";
  let without = 0;
  let having = head;
  while (having - without > 1) {
    const middle = Math.floor((without + having) / 2);
    if (await hasCode(middle)) having = middle;
    else without = middle;
  }
  return having;
}

async function readCreation(
  rpc: Rpc,
  address: string,
  version: SafeVersion,
  head: number,
): Promise<SafeCreation | null> {
  const { factory } = OFFICIAL[version];
  const block = hex(await firstBlock(rpc, address, head));
  const answer = await rpc("eth_getLogs", [{
    fromBlock: block,
    toBlock: block,
    address: [address, factory],
    topics: [[PROXY_CREATION, SAFE_SETUP]],
  }]);
  // Something created it in that block: no logs at all is a gap in what the RPC knows.
  if (!Array.isArray(answer) || !answer.length) throw new Error("no logs");
  const logs = answer.map((l) => {
    if (
      typeof l?.address !== "string" || !Array.isArray(l.topics) ||
      !l.topics.every((t: unknown) => typeof t === "string") ||
      typeof l.transactionHash !== "string" || !/^0x[0-9a-f]{64}$/i.test(l.transactionHash)
    ) throw new Error("not a log");
    return {
      from: l.address as string,
      topics: l.topics as string[],
      data: words(l.data),
      tx: l.transactionHash.toLowerCase() as string,
    };
  });
  const created = logs.filter((l) =>
    addrEq(l.from, factory) && l.topics[0] === PROXY_CREATION &&
    addrEq(oneAddress(l.topics[1]), address)
  );
  if (created.length !== 1) return null;
  return {
    tx: created[0].tx,
    singleton: addressIn(created[0].data[0]),
    setups: logs.filter((l) => addrEq(l.from, address) && l.topics[0] === SAFE_SETUP)
      .map((l) => ({
        tx: l.tx,
        initiator: oneAddress(l.topics[1]),
        owners: addressList(l.data, 0),
        threshold: smallNumber(l.data[1]),
        initializer: addressIn(l.data[2]),
        handler: addressIn(l.data[3]),
      })),
  };
}

/** Reads the Safe at `address`. It stops at the first thing that makes it no official Safe,
 * so the rest may be empty: ask safeProblem() before using any of it. `creation: false` leaves
 * out how it was created, for a Safe whose creation was verified before (safeStateProblem). */
export async function readSafeFacts(
  ask: Rpc,
  address: string,
  opts: { creation?: boolean; timeoutMs?: number } = {},
): Promise<SafeFacts> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let late = false;
  // Past the time nothing more is asked.
  const rpc: Rpc = (method, params) =>
    late ? Promise.reject(new Error("too late")) : ask(method, params);
  try {
    return await Promise.race([
      readAll(rpc, address, opts.creation ?? true),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          late = true;
          reject(new Error("too late"));
        }, opts.timeoutMs ?? TIMEOUT_MS);
      }),
    ]);
  } catch {
    // An RPC failure's text may carry the endpoint: none of it goes on.
    throw new SafeCheckError();
  } finally {
    clearTimeout(timer);
  }
}

async function readAll(rpc: Rpc, address: string, creation: boolean): Promise<SafeFacts> {
  const facts: SafeFacts = {
    address: toChecksum(address),
    version: null,
    threshold: 0,
    owners: [],
    modules: [],
    guard: ZERO,
    moduleGuard: ZERO,
    codeHash: null,
    singleton: ZERO,
    handler: ZERO,
    nonce: 0,
    creation: null,
  };
  // Every fact at this one block: together they are what the Safe was at one time.
  const head = await getBlockNumber(rpc);
  if (!Number.isSafeInteger(head) || head < 1) throw new Error("not a block");
  const at = hex(head);
  const slot = async (key: string) =>
    oneAddress(await rpc("eth_getStorageAt", [facts.address, key, at]));
  const call = async (data: string) => words(await ethCall(rpc, facts.address, data, at));
  const code = bytecode(await rpc("eth_getCode", [facts.address, at]));
  if (code === "0x") return facts;
  facts.codeHash = keccakHex(hexToBytes(code));
  if (!versionBy("codeHash", facts.codeHash)) return facts;

  [facts.singleton, facts.handler, facts.guard, facts.moduleGuard] = await Promise.all(
    ["0x0", HANDLER_SLOT, GUARD_SLOT, MODULE_GUARD_SLOT].map(slot),
  );
  const version = versionBy("singleton", facts.singleton);
  // Another singleton's code answers whatever it likes.
  if (!version) return facts;
  if (
    versionBy("codeHash", facts.codeHash) === version &&
    versionBy("handler", facts.handler) === version
  ) facts.version = version;

  const [threshold, owners, modules, nonce] = await Promise.all(
    [SEL_GET_THRESHOLD, SEL_GET_OWNERS, GET_MODULES, SEL_NONCE].map(call),
  );
  if (threshold.length !== 1 || nonce.length !== 1) throw new Error("not one number");
  facts.threshold = smallNumber(threshold[0]);
  facts.nonce = smallNumber(nonce[0]);
  facts.owners = addressList(owners, 0);
  const distinct = new Set(facts.owners);
  if (!distinct.size || distinct.size !== facts.owners.length || distinct.has(ZERO)) {
    throw new Error("not a Safe's owners");
  }
  // A next page means more modules, even when this one lists none.
  const next = addressIn(modules[1]);
  facts.modules = [
    ...new Set([
      ...addressList(modules, 0),
      ...(next === ZERO || next === LIST_END ? [] : [next]),
    ]),
  ];
  // Refused already: no need to search the chain's history.
  if (creation && !reasonAgainst(facts) && facts.nonce === 0) {
    facts.creation = await readCreation(rpc, facts.address, version, head);
  }
  return facts;
}

function reasonAgainst(f: SafeFacts): string | null {
  if (f.codeHash === null) return "there is no contract at this address on Ethereum";
  const code = versionBy("codeHash", f.codeHash);
  if (!code) return "the contract there is not an official Safe v1.4.1 or v1.5.0";
  const singleton = versionBy("singleton", f.singleton);
  if (!singleton) return "its singleton is not the standard Safe v1.4.1 or v1.5.0 one";
  const handler = versionBy("handler", f.handler);
  if (!handler) return "its fallback handler is not the standard one";
  if (f.version === null) return "its parts are of different versions";
  if (f.modules.length) return "it has a module, which can move money without its signers";
  if (f.guard !== ZERO) return "it has a transaction guard, which can block payments";
  if (f.moduleGuard !== ZERO) return "it has a module guard";
  const signers = f.owners.length;
  if (f.threshold < 2 || f.threshold * 2 <= signers) {
    return `${f.threshold} of ${signers} can move its money: ` +
      "at least 2, and more than half of the signers, must be needed";
  }
  return f.threshold > signers ? `it needs ${f.threshold} of ${signers} signers` : null;
}

/** Why something may be hidden in it that its getters don't show. */
function reasonAgainstCreation(f: SafeFacts): string | null {
  // Not proof that it never sent one: enough of the same signers could have set the nonce back
  // to 0 in a delegatecall, and left a hidden module. That trusts them no more than holding the
  // money does.
  if (f.nonce !== 0) return "it has already sent transactions: choose one that is still unused";
  const c = f.creation;
  if (!c || !f.version) return "it was not created by the official Safe factory of its version";
  const official = OFFICIAL[f.version];
  if (!addrEq(c.singleton, official.singleton)) return "it was created with another singleton";
  const [setup] = c.setups;
  if (c.setups.length !== 1 || setup.tx !== c.tx) {
    return "it was not set up once, in the transaction that created it";
  }
  if (!addrEq(setup.initiator, official.factory)) {
    return "the official Safe factory did not set it up itself: it could have been created " +
      "again at this address, with token approvals left from before";
  }
  if (setup.initializer !== ZERO && !addrEq(setup.initializer, official.toL2Setup)) {
    return "extra code ran in it when it was created, which can leave a hidden signer";
  }
  if (
    setup.threshold !== f.threshold || setup.handler !== f.handler ||
    setup.owners.join() !== f.owners.join()
  ) {
    return "its signers, threshold or fallback handler are not the ones it was created with";
  }
  return null;
}

const refused = (reason: string | null) => reason && `This Safe is refused because ${reason}.`;

/** Why this Safe can't be chosen for an initiative's donations, as a sentence; null when it
 * can. */
export const safeProblem = (f: SafeFacts): string | null =>
  refused(reasonAgainst(f) ?? reasonAgainstCreation(f));

/** The same for a Safe chosen before, whose creation was verified then: what it has sent
 * since is its signers' own business. */
export const safeStateProblem = (f: SafeFacts): string | null => refused(reasonAgainst(f));
