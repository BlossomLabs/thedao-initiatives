/** An existing Safe on the fake chain: what the RPC answers about it. */
import { SAFE_FALLBACK_HANDLER, SAFE_PROXY_FACTORY, SAFE_SINGLETON } from "../config.ts";
import { SEL_GET_OWNERS, SEL_GET_THRESHOLD } from "../chain/abi.ts";
import { eventTopic, keccakHex, utf8 } from "../chain/keccak.ts";
import { word } from "./helpers.ts";

/** The runtime code of the official proxies, read from mainnet. */
export const PROXY_CODE = {
  "1.4.1":
    "0x608060405273ffffffffffffffffffffffffffffffffffffffff600054167fa619486e0000000000000000000000000000000000000000000000000000000060003514156050578060005260206000f35b3660008037600080366000845af43d6000803e60008114156070573d6000fd5b3d6000f3fea264697066735822122003d1488ee65e08fa41e58e888a9865554c535f2c77126a82cb4c0f917f31441364736f6c63430007060033",
  "1.5.0":
    "0x608060405260005463a619486e60003560e01c14156024578060601b606c5260206060f35b3660008037600080366000845af43d6000803e806040573d6000fd5b3d6000f3fea2646970667358221220e61834ebd2d8cd909d362bf67c47ef58fd665df38e6dd036ce65611101d072e964736f6c63430007060033",
} as const;

/** What the Safe's SafeSetup event says, and the transaction it is in. */
export interface FakeSetup {
  /** Who called setup(). */
  initiator: string;
  owners: string[];
  threshold: number;
  initializer: string;
  handler: string;
  tx: string;
}

export interface FakeSafe {
  singleton: string;
  handler: string;
  owners: string[];
  threshold: number;
  modules: string[];
  /** Where the module list goes on; 0x1 is its end. */
  next: string;
  guard: string;
  moduleGuard: string;
  code: string;
  nonce: number;
  /** The block it was created in, and the transaction. */
  createdAt: number;
  createdTx: string;
  factory: string;
  /** The singleton it was created with. */
  createdWith: string;
  setups: FakeSetup[];
}

export const NONE = "0x" + "0".repeat(40);
export const TO_L2_SETUP = {
  "1.4.1": "0xBD89A1CE4DDe368FFAB0eC35506eEcE0b1fFdc54",
  "1.5.0": "0x900C7589200010D6C6eCaaE5B06EBe653bc2D82a",
} as const;
export const FACTORY = {
  "1.4.1": SAFE_PROXY_FACTORY,
  "1.5.0": "0x14F2982D601c9458F93bd70B218933A6f8165e7b",
} as const;
export const CREATION_TX = "0x" + "c1".repeat(32);
export const LIST_END = "0x" + "1".padStart(40, "0");

/** Invented owner wallets: 0xa1a1…, 0xa2a2…, and so on. */
export const ownersOf = (n: number): string[] =>
  Array.from({ length: n }, (_, i) => "0x" + ("a" + (i + 1)).repeat(20));

/** A 4 of 7 on v1.5.0, or a 3 of 5 on v1.4.1, with nothing wrong with it. It was created
 * as it is now, unless `over` says otherwise; `setup` changes its one SafeSetup. */
export function fakeSafe(
  version: "1.4.1" | "1.5.0",
  over: Partial<FakeSafe> = {},
  setup: Partial<FakeSetup> = {},
): FakeSafe {
  const newest = version === "1.5.0";
  const now = {
    singleton: newest ? "0xFf51A5898e281Db6DfC7855790607438dF2ca44b" : SAFE_SINGLETON,
    handler: newest ? "0x3EfCBb83A4A7AfcB4F68D501E2c2203a38be77f4" : SAFE_FALLBACK_HANDLER,
    owners: ownersOf(newest ? 7 : 5),
    threshold: newest ? 4 : 3,
    modules: [],
    next: LIST_END,
    guard: NONE,
    moduleGuard: NONE,
    code: PROXY_CODE[version],
    nonce: 0,
    createdAt: 600,
    createdTx: CREATION_TX,
    factory: FACTORY[version],
    ...over,
  };
  return {
    createdWith: now.singleton,
    setups: [{
      initiator: now.factory,
      owners: now.owners,
      threshold: now.threshold,
      initializer: NONE,
      handler: now.handler,
      tx: now.createdTx,
      ...setup,
    }],
    ...now,
  };
}

const HANDLER_SLOT = keccakHex(utf8("fallback_manager.handler.address"));
const GUARD_SLOT = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8";
const MODULE_GUARD_SLOT = "0xb104e0b93118902c651344349b610029d694cfdec91c589c91ebafbcd0289947";
const SEL_MODULES = "0xcc2f8452";

const addressWord = (a: string) => word(BigInt(a));
const addresses = (list: string[]) => word(list.length) + list.map(addressWord).join("");

/** The logs of its creation. */
export function creationLogs(safe: FakeSafe, address: string) {
  const at = { blockNumber: "0x" + safe.createdAt.toString(16) };
  return [
    ...safe.setups.map((s) => ({
      ...at,
      transactionHash: s.tx,
      address,
      topics: [
        eventTopic("SafeSetup(address,address[],uint256,address,address)"),
        "0x" + addressWord(s.initiator),
      ],
      data: "0x" + word(128) + word(s.threshold) + addressWord(s.initializer) +
        addressWord(s.handler) + addresses(s.owners),
    })),
    {
      ...at,
      transactionHash: safe.createdTx,
      address: safe.factory,
      topics: [eventTopic("ProxyCreation(address,address)"), "0x" + addressWord(address)],
      data: "0x" + addressWord(safe.createdWith),
    },
  ];
}

/** The RPC's answer about this Safe, or undefined for a question it isn't asked. */
export function answerSafe(safe: FakeSafe, method: string, params: unknown[]): unknown {
  if (method === "eth_getCode") {
    const block = String(params[1]);
    return block.startsWith("0x") && Number(block) < safe.createdAt ? "0x" : safe.code;
  }
  if (method === "eth_getStorageAt") {
    const slot = BigInt(String(params[1]));
    const value = slot === 0n
      ? safe.singleton
      : slot === BigInt(HANDLER_SLOT)
      ? safe.handler
      : slot === BigInt(GUARD_SLOT)
      ? safe.guard
      : slot === BigInt(MODULE_GUARD_SLOT)
      ? safe.moduleGuard
      : NONE;
    return "0x" + addressWord(value);
  }
  if (method === "eth_call") {
    const data = String((params[0] as { data?: string }).data);
    if (data === "0xaffed0e0") return "0x" + word(safe.nonce);
    if (data === SEL_GET_THRESHOLD) return "0x" + word(safe.threshold);
    if (data === SEL_GET_OWNERS) return "0x" + word(32) + addresses(safe.owners);
    if (data === SEL_MODULES + word(1) + word(10)) {
      return "0x" + word(64) + addressWord(safe.next) + addresses(safe.modules);
    }
  }
}
