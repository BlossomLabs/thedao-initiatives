/**
 * Central configuration: chain constants (copied from the Python MVP's
 * config.py, all verified 2026-07 against Etherscan/CoinGecko) plus
 * environment. `loadConfig(env)` is pure so tests can build their own.
 */

import { LIMITS } from "../shared/draft/mod.ts";

export const CHAIN_ID = 1; // Ethereum mainnet only

/** symbol -> [contract address, decimals] */
export const TOKENS: Record<string, [string, number]> = {
  USDC: ["0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", 6],
  USDT: ["0xdAC17F958D2ee523a2206206994597C13D831ec7", 6],
  DAI: ["0x6B175474E89094C44Da98b954EedeAC495271d0F", 18],
  USDS: ["0xdC035D45d973E3EC169d2276DDab16f1e407384F", 18],
  crvUSD: ["0xf939E0A03FB07F59A73314E73794Be0E57ac1b4E", 18],
  BOLD: ["0x6440f144b7e50D6a8439336510312d2F54beB01D", 18],
  fxUSD: ["0x085780639CC2cACd35E474e71f4d000e2405d8f6", 18],
  // non-USD stables: priced by the Chainlink feeds below, never assumed 1:1
  EURC: ["0x1aBaEA1f7C830bD89Acc67eC4af516284b1bC33c", 6],
  ZCHF: ["0xB58E61C3098d85632Df34EecfB899A1Ed80921cB", 18],
  // counted but not offered (COUNTED_ONLY): priced by the ETH/USD feed
  WETH: ["0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", 18],
};

/**
 * Tokens the site counts and shows when a Safe receives them, but never offers
 * in the donate form. The vote round's currencies froze without WETH, so WETH
 * in a Safe does not lower an initiative's ask in the vote; offering it there
 * would promise a donor a move the round cannot make.
 */
export const COUNTED_ONLY: ReadonlySet<string> = new Set(["WETH"]);

/** CoW Protocol's GPv2Settlement: its `Trade` logs name whose order was filled. */
export const COW_SETTLEMENT = "0x9008D19f58AAbD9eD0D60971565AA8510560ab41";

/** TheDAO's Safe that pays the initiatives its vote chose (its "fast multisig", mainnet). */
export const DAO_PAYER = "0x5256d6d94eD14667fa1661a99F5B142B1e051B8e";

export const NATIVE_ETH = true;
export const MIN_ETH_DONATION = 0.0005;
/** The smallest transfer credited, in whole tokens, where it is not one token. */
export const MIN_TOKEN_DONATION: Record<string, number> = { WETH: MIN_ETH_DONATION };

/** Chainlink price feeds (mainnet, all 8 decimals). */
export const CHAINLINK_FEEDS: Record<string, string> = {
  ETH: "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419", // ETH/USD
  WETH: "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419", // ETH/USD (1 WETH = 1 ETH)
  EURC: "0xb49f677943BC038e9857d61E7d053CaA2C1734C1", // EUR/USD
  ZCHF: "0x449d117117838fFA61263B61dA6301AA2a88B13A", // CHF/USD
};

export const DEFAULT_RPC_ENDPOINTS = [
  "https://ethereum-rpc.publicnode.com",
  "https://eth.llamarpc.com",
  "https://cloudflare-eth.com",
  "https://eth.drpc.org",
];

/** Hosts that serve /ipfs/<cid>, for files checked against their CID (lib/ipfs.ts). */
export const IPFS_GATEWAYS = ["ipfs.blossom.software", "gateway.pinata.cloud", "ipfs.io"];

export const SUBMISSIONS_PER_HOUR_PER_IP = 5;
export const REVISIONS_PER_HOUR_PER_ADDRESS = 20;
/** Backer logos pinned before a submission (POST /api/uploads/logo). */
export const LOGO_UPLOADS_PER_HOUR_PER_ADDRESS = 12;
/** Wrong passwords for a private raise (lib/preview-lock.ts): from one IP, and for one raise. */
export const UNLOCK_TRIES_PER_HOUR_PER_IP = 10;
export const UNLOCK_TRIES_PER_HOUR = 100;
export const LOGIN_ATTEMPTS_PER_MINUTE_PER_IP = 5;
export const SUPPORT_MESSAGES_PER_HOUR_PER_IP = 5;
export const LOGIN_ATTEMPTS_PER_MINUTE_GLOBAL = 60;

export type RateLimitMode = "enforce" | "observe" | "off";
/** Bucket prefixes that refuse even under RATE_LIMIT_MODE=observe: each hit spends a real
 * resource (an admin queue entry, a forwarded email, an IPFS pin). */
export const ALWAYS_ENFORCED_RATE_LIMITS: readonly string[] = [
  "submit:",
  "support:",
  "logoup:",
  "pfpup:",
];
export const RATE_LIMIT_MODES: readonly RateLimitMode[] = ["enforce", "observe", "off"];

function rateLimitMode(env: Record<string, string | undefined>): RateLimitMode {
  const raw = (env.RATE_LIMIT_MODE ?? "").trim().toLowerCase();
  if (!raw) return "enforce";
  if (!(RATE_LIMIT_MODES as string[]).includes(raw)) {
    throw new Error(`RATE_LIMIT_MODE must be one of ${RATE_LIMIT_MODES.join(", ")}: ${raw}`);
  }
  return raw as RateLimitMode;
}

// ---------------------------------------------------------- community roles
/** Mainnet voting NFT: review identity follows the token through transfers. */
export const REVIEW_BADGE_CONTRACT = "0x3B49f45EC8796F64feBB1Ae0f5661791845ce35C";
/** ETHSecurity badge (ERC-721). balanceOf > 0 grants the EXPERT tag. */
export const BADGE_CONTRACT = "0xf67C0aDe41c607EfeBf198F9D6065Ab1ec5aD4cd";

export const CURATOR_ADDRESSES = [
  "0x809FA673fe2ab515FaA168259cB14E2BeDeBF68e",
  "0x1DBA1131000664b884A1Ba238464159892252D3a",
  "0xB6647e02AE6Dd74137cB80b1C24333852E4AF890",
  "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045",
  "0x519d04B37bfff9667F03eA83d3346D6D85301ccb",
  "0xd161F7FA342DCefEafDEb0827B83a400F57ad0a4",
  "0xe9Fa0c8B5d7F79DeC36D3F448B1Ac4cEdedE4e69",
];

export const DEFAULT_ADMIN_ADDRESSES = [
  "0x839395e20bbB182fa440d08F850E6c7A8f6F0780", // griff.eth
];

export const MIN_VOTE_DONATION_USD = 20;
export { COMMENT_BODY_MAX } from "../shared/comments.ts";

/** A donation is credited only once its tx is this many blocks deep. */
export const MIN_CONFIRMATIONS = 3;

// ------------------------------------------------------------ Safe-per-RFP
export const SAFE_PROXY_FACTORY = "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67";
export const SAFE_SINGLETON = "0x41675C099F32341bf84BFc5382aF534df5C7461a";
export const SAFE_FALLBACK_HANDLER = "0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99";
export const SAFE_THRESHOLD = 3;
export const SAFE_OWNER_COUNT = 5;
/** SafeProxyFactory.proxyCreationCode() of SAFE_PROXY_FACTORY (v1.4.1), read
 * from mainnet 2026-09-15: lets the server predict a deploy's CREATE2 address. */
export const SAFE_PROXY_CREATION_CODE =
  "0x608060405234801561001057600080fd5b506040516101e63803806101e68339818101604052602081101561003357600080fd5b8101908080519060200190929190505050600073ffffffffffffffffffffffffffffffffffffffff168173ffffffffffffffffffffffffffffffffffffffff1614156100ca576040517f08c379a00000000000000000000000000000000000000000000000000000000081526004018080602001828103825260228152602001806101c46022913960400191505060405180910390fd5b806000806101000a81548173ffffffffffffffffffffffffffffffffffffffff021916908373ffffffffffffffffffffffffffffffffffffffff1602179055505060ab806101196000396000f3fe608060405273ffffffffffffffffffffffffffffffffffffffff600054167fa619486e0000000000000000000000000000000000000000000000000000000060003514156050578060005260206000f35b3660008037600080366000845af43d6000803e60008114156070573d6000fd5b3d6000f3fea264697066735822122003d1488ee65e08fa41e58e888a9865554c535f2c77126a82cb4c0f917f31441364736f6c63430007060033496e76616c69642073696e676c65746f6e20616464726573732070726f7669646564";

export const SAFE_TX_SERVICE_BASE = "https://api.safe.global/tx-service/eth/api/v1";

// ------------------------------------------------------------ limits
export const MAX_TITLE = LIMITS.TITLE_CHARS;
export const MAX_SUMMARY = LIMITS.SUMMARY_CHARS;
export const MAX_FUNDERS = LIMITS.FUNDERS_CHARS;
export const MAX_DETAILS = 20000;
/** Backer logo (admin pledges and the pre-submit upload). */
export const LOGO_MAX_BYTES = 1024 * 1024;
export const AI_QUERY_MAX_CHARS = 300;
export const AI_DAILY_CALL_CAP = 1000;
/** Of those, what the support screen may use: the rest stays for comment moderation. */
export const AI_SUPPORT_DAILY_CALL_CAP = 200;
export const SESSION_TTL_SECS = 7 * 86400;
/** Inactivity is enforced server-side independently of the absolute lifetime.
 * A day: daily use never signs out midweek, a weekend away does. */
export const SESSION_IDLE_SECS = 86400;
/** Administrators share the user lifetimes on purpose (Griff, 2026-09-18: the
 * old 15-minute limit signed him out every time he left the tab). What sets an
 * administrator cookie apart is guarded by the recent-signature rule below,
 * not by a shorter session. Aliased so the equality is deliberate. */
export const ADMIN_SESSION_TTL_SECS = SESSION_TTL_SECS;
export const ADMIN_SESSION_IDLE_SECS = SESSION_IDLE_SECS;
/** Managing other sessions requires a recently signed wallet challenge. */
export const SESSION_REAUTH_SECS = 5 * 60;
export const NONCE_TTL_SECS = 300;
export const SIWE_CLOCK_SKEW_SECS = 300;

export interface Config {
  rpcEndpoints: string[];
  webOrigins: string[]; // allowed browser origins (CORS + SIWE uri)
  siweDomains: string[]; // allowed SIWE `domain` values
  /** Hostname suffixes whose own origin is accepted without listing (see lib/origin.ts). */
  selfHostSuffixes: string[];
  adminAddresses: string[];
  operationalSigners: string[];
  safeApiKey: string;
  safeSyncTtlSecs: number;
  /** DONATION_DISCOVERY: `logs` (the default) scans the chain's event logs for every Safe at
   * once (services/donation-scan.ts); `safe-api` asks the Safe Transaction Service per Safe. */
  donationDiscovery: "safe-api" | "logs";
  /** VOTE_CHANGES_JOB: `off` stops the vote's change log job (services/vote-changes-job.ts);
   * the log is still served. */
  voteChangesJob: boolean;
  /** RATE_LIMIT_MODE: `enforce` refuses over the cap; `observe` counts and logs a breach but
   * allows (except ALWAYS_ENFORCED_RATE_LIMITS); `off` neither counts nor logs (live sessions
   * where a room shares one IP). */
  rateLimitMode: RateLimitMode;
  /** Alchemy app key: an extra mainnet RPC ahead of the public fallbacks. */
  alchemyApiKey: string;
  /** Vote: Sepolia RPC (SEPOLIA_RPC_URL, else publicnode). */
  sepoliaRpcUrl: string;
  /** Vote: the relayer's private key (MINTER_ROLE + Sepolia ETH); "" = relay off. */
  voteRelayerKey: string;
  pinataJwt: string;
  pinataGateway: string;
  /** Where the support widget's messages are forwarded; empty = widget disabled (503). */
  supportUrl: string;
  typesafeEnabled: boolean;
  typesafeApiKey: string;
  typesafeModel: string;
  aiPickThreshold: number;
  aiSearchApiKey: string;
  aiSearchBaseUrl: string;
  aiSearchModel: string;
  aiSearchMaxTokens: number;
  /** OpenAI-style reasoning_effort sent with every chat call; "default" omits the field. */
  aiSearchReasoningEffort: string;
  walletConnectProjectId: string;
  siteUsername: string;
  sitePassword: string;
  /** Independent 256-bit random key for preview cookies; never derived from the password. */
  siteCookieKey: string;
  /** Enforced by default; explicitly false supports a temporary diagnostic rollout. */
  cspEnforce: boolean;
  cspConnectOrigins: string[];
  port: number;
  kvPath: string | undefined;
  /** BOARD_CACHE_SECS: how long an isolate serves its saved board; 0 = off. */
  boardCacheSecs: number;
  /** First key part every KV key is stored under; empty = bare keys. */
  dbPrefix: string;
}

function list(v: string | undefined): string[] {
  return (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

function flag(v: string | undefined): boolean {
  return ["1", "true", "yes"].includes((v ?? "").trim().toLowerCase());
}

const bareOrigin = (o: string): string => {
  try {
    return new URL(o).origin;
  } catch {
    return o;
  }
};

/**
 * Browser origins allowed to call the API: WEB_ORIGIN when set (a list, for
 * local dev or a second domain), else the public site URL the client was
 * built with, else the Vite dev server. Entries are reduced to bare origins:
 * the browser's Origin header has no trailing slash or path, and the guard
 * compares exact strings (a "https://host/" entry once matched nothing).
 */
export function webOriginsFrom(env: Record<string, string | undefined>): string[] {
  const listed = list(env.WEB_ORIGIN).map(bareOrigin);
  if (listed.length) return listed;
  const site = (env.VITE_SITE_URL ?? "").trim();
  return [site ? bareOrigin(site) : "http://localhost:5173"];
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const aiPickThreshold = Number((env.AI_PICK_THRESHOLD ?? "").trim() || "0.5");
  if (!Number.isFinite(aiPickThreshold) || aiPickThreshold < 0 || aiPickThreshold > 1) {
    throw new Error("AI_PICK_THRESHOLD must be between 0 and 1");
  }
  const syncTtl = Number(env.SAFE_SYNC_TTL_SECS);
  const boardCache = Number((env.BOARD_CACHE_SECS ?? "").trim() || NaN);
  const rpcOverride = (env.RPC_URL ?? "").trim();
  const alchemyApiKey = (env.ALCHEMY_API_KEY ?? "").trim();
  const webOrigins = webOriginsFrom(env);
  let siweDomains = list(env.SIWE_DOMAINS);
  if (siweDomains.length === 0) {
    siweDomains = webOrigins.map((o) => {
      try {
        return new URL(o).host;
      } catch {
        return o;
      }
    });
  }
  return {
    rpcEndpoints: [
      ...(rpcOverride ? [rpcOverride] : []),
      ...(alchemyApiKey ? [`https://eth-mainnet.g.alchemy.com/v2/${alchemyApiKey}`] : []),
      ...DEFAULT_RPC_ENDPOINTS,
    ],
    webOrigins,
    siweDomains,
    selfHostSuffixes: list(env.SELF_HOST_SUFFIXES).length
      ? list(env.SELF_HOST_SUFFIXES)
      : [".deno.net", ".deno.dev"],
    adminAddresses: list(env.ADMIN_ADDRESSES).length
      ? list(env.ADMIN_ADDRESSES)
      : [...DEFAULT_ADMIN_ADDRESSES],
    operationalSigners: list(env.OPERATIONAL_SIGNERS),
    safeApiKey: (env.SAFE_API_KEY ?? "").trim(),
    donationDiscovery: (env.DONATION_DISCOVERY ?? "").trim() === "safe-api" ? "safe-api" : "logs",
    voteChangesJob: (env.VOTE_CHANGES_JOB ?? "").trim().toLowerCase() !== "off",
    safeSyncTtlSecs: Number.isFinite(syncTtl) && syncTtl > 0
      ? Math.max(60, Math.floor(syncTtl))
      : 600,
    rateLimitMode: rateLimitMode(env),
    alchemyApiKey,
    // Not the Alchemy key: that app may not have Sepolia enabled (every vote route would fail).
    sepoliaRpcUrl: (env.SEPOLIA_RPC_URL ?? "").trim() ||
      "https://ethereum-sepolia-rpc.publicnode.com",
    // DEVCON_RELAYER_KEY is the secret's name from before the rename; still accepted so a
    // deploy doesn't need the secret renamed in the same release.
    voteRelayerKey: (env.VOTE_RELAYER_KEY ?? "").trim() || (env.DEVCON_RELAYER_KEY ?? "").trim(),
    pinataJwt: (env.PINATA_JWT ?? "").trim(),
    pinataGateway: (env.PINATA_GATEWAY ?? "").trim() || "ipfs.blossom.software",
    supportUrl: (env.SUPPORT_URL ?? "").trim(),
    typesafeEnabled: !(env.TYPESAFE_ENABLED ?? "").trim() || flag(env.TYPESAFE_ENABLED),
    typesafeApiKey: (env.TYPESAFE_API_KEY ?? "").trim(),
    typesafeModel: (env.TYPESAFE_MODEL ?? "").trim() || "jev-1.13.0",
    aiPickThreshold,
    aiSearchApiKey: (env.AI_SEARCH_API_KEY ?? "").trim(),
    aiSearchBaseUrl: ((env.AI_SEARCH_BASE_URL ?? "").trim() || "https://api.deepseek.com")
      .replace(/\/+$/, ""),
    aiSearchModel: (env.AI_SEARCH_MODEL ?? "").trim() || "deepseek-chat",
    // Reasoning models spend this budget on hidden thinking before the JSON,
    // so a tight cap truncates the answer mid-object and fails the parse.
    aiSearchMaxTokens: Number(env.AI_SEARCH_MAX_TOKENS ?? "") || 2000,
    aiSearchReasoningEffort: (env.AI_SEARCH_REASONING_EFFORT ?? "").trim() || "none",
    walletConnectProjectId: (env.WALLETCONNECT_PROJECT_ID ?? "").trim(),
    siteUsername: (env.SITE_USERNAME ?? "").trim(),
    sitePassword: (env.SITE_PASSWORD ?? "").trim(),
    siteCookieKey: (env.SITE_COOKIE_KEY ?? "").trim(),
    cspEnforce: env.CSP_ENFORCE === undefined || env.CSP_ENFORCE.trim() === "" ||
      flag(env.CSP_ENFORCE),
    cspConnectOrigins: [
      ...list(env.CSP_CONNECT_ORIGINS),
      ...[env.VITE_RPC_URL, env.VITE_API_URL].filter((v): v is string => Boolean(v?.trim())),
    ],
    port: Number(env.PORT ?? "8000") || 8000,
    kvPath: (env.KV_PATH ?? "").trim() || undefined,
    boardCacheSecs: Number.isFinite(boardCache) && boardCache >= 0 ? boardCache : 5,
    dbPrefix: (env.DB_PREFIX ?? "").trim(),
  };
}
