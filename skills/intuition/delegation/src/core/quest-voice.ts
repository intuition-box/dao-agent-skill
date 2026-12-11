/**
 * Quest vote delegation ("voices"), as the Quest app builds and checks it. Everything here is a small,
 * faithful port of the app's `packages/core/src/delegation/*` — the source file is named above each part —
 * so that this skill reads the same voices and builds the same relays as a member's Quest profile.
 *
 *   owner's voting account ──manager link──▶ owner's delegation account ──delegation──▶ delegate's
 *   delegation account ──relay──▶ next delegate's delegation account …
 *
 *  - A member **delegates** their voice to a delegate; the delegate **carries** it; a carrier can **relay**
 *    a carried voice to its own delegates.
 *  - Every link is an ERC-7710 delegation carrying the `QuestVoteEnforcer` caveat (the owner's wallet, the
 *    domain, the cap per quest, and the hash of the delegate's manager link).
 *  - A **delegation account** is a MetaMask `MultiSigDeleGator` (threshold 1) the wallet owns: any one of
 *    its signers signs its delegations and relays (ERC-1271: one 65-byte ECDSA signature over the
 *    DelegationManager EIP-712 digest). The agent key can be one of those signers.
 *
 * Pure functions and chain reads only: no signing, no sending (see quest-signer.ts).
 */
import { Implementation } from "@metamask/smart-accounts-kit";
import { getCounterfactualAccountData } from "@metamask/smart-accounts-kit/utils";
import {
  decodeAbiParameters,
  encodeAbiParameters,
  encodePacked,
  getAddress,
  isAddress,
  isAddressEqual,
  isHex,
  keccak256,
  parseAbi,
  recoverAddress,
  size,
  slice,
  sliceHex,
  stringToHex,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { delegationDigest, delegationDomain, delegationHash, delegationMessage, delegationTypes, randomSalt, type Caveat, type Delegation } from "./delegation.js";
import { FRAMEWORK, type Network } from "./networks.js";
import { QuestError } from "./quest.js";

const lower = (h: string) => h.toLowerCase();
const sameHex = (a: string, b: string) => lower(a) === lower(b);

// ───────────────────────────── deployment ─────────────────────────────
// Quest: packages/core/deployments/<chainId>.json (read by deployments.ts / quest-vote-enforcer.ts).

/** What the skill needs of a chain's Quest deployment. No entry for a chain means Quest is not deployed there. */
export type QuestConfig = {
  chainId: number;
  /** The MultiVault the enforcer was deployed against. */
  multivault: Address;
  /** `QuestVoteEnforcer`: the caveat on every Quest delegation. */
  enforcer: Address;
  /** `Intuition.box Quest`: the domain "every quest". */
  collectionId: Hex;
  /** The Quest publisher's wallet: what it published counts while it holds a position on the triple. */
  publisher: Address | null;
  /** Term id of `has delegation manager`: manager links are published as `(wallet, has delegation manager, L)`. */
  hasDelegationManagerId: Hex | null;
};

const DEPLOYMENTS: Record<number, QuestConfig> = {
  // Quest repo, packages/core/deployments/13579.json (deployTx 0x1d6dd9eb…b596, block 9659862).
  13579: {
    chainId: 13579,
    multivault: "0x2Ece8D4dEdcB9918A398528f3fa4688b1d2CAB91",
    enforcer: "0xEF4bf8cD70729BD1121011D25b58830fD52328C6",
    collectionId: "0xae2a10b4b578a90f843ca9b13ec2d6ee5471e0d67d9290852717e60ecab68659",
    publisher: "0x0bCA5Bd498d089e4585c6e2D02dD73AAaE28A234",
    hasDelegationManagerId: "0xbc43dff9e1f9a03ac5a2d97fe35794c6178ccc68e240f11645b24a71ba507a87",
  },
};

/** The Quest deployment of the session chain; refuses a chain where the Quest contracts are not deployed. */
export function questConfig(net: Network): QuestConfig {
  const d = DEPLOYMENTS[net.chainId];
  if (!d) throw new QuestError("quest_not_deployed", `the Quest vote delegation contracts are not deployed on ${net.name} (chain ${net.chainId}) — they are on testnet (13579) only for now`);
  if (!isAddressEqual(d.multivault, net.multiVault)) throw new QuestError("quest_not_deployed", `the Quest deployment on ${net.name} was made against another MultiVault (${d.multivault})`);
  return d;
}

/** Delegation account versions a reader recognises (Quest: manager-attribution.ts `MANAGER_VERSIONS`). */
export const MANAGER_VERSIONS = 5;

// ───────────────────────────── accounts ─────────────────────────────
// Quest: delegation-account.ts (`managerSalt`, `deriveDelegationAccount`), voting-account.ts (`deriveVotingAccount`).

const IMPLEMENTATIONS = {
  MultiSigDeleGatorImpl: FRAMEWORK.multiSigDeleGatorImpl,
  HybridDeleGatorImpl: FRAMEWORK.hybridDeleGatorImpl,
  EIP7702StatelessDeleGatorImpl: FRAMEWORK.eip7702StatelessDeleGatorImpl,
} as Parameters<typeof getCounterfactualAccountData>[0]["implementations"];

/** CREATE2 salt of delegation account v`version`: keccak256(utf8("quest.delegation-manager.v<n>")). */
export function managerSalt(version: number): Hex {
  if (!Number.isInteger(version) || version < 1) throw new Error(`A delegation account version is an integer from 1, got ${version}`);
  return keccak256(stringToHex(`quest.delegation-manager.v${version}`));
}

export type DelegationAccount = { wallet: Address; version: number; address: Address };

/**
 * Counterfactual delegation account v`version` of `wallet`: SimpleFactory CREATE2, ERC1967Proxy to
 * MultiSigDeleGatorImpl, `initialize([wallet], 1)`. The address follows from the wallet alone; the signers
 * added later (browser keys, the agent key) do not change it.
 */
export async function deriveDelegationAccount(wallet: Address, version = 1): Promise<DelegationAccount> {
  const r = await getCounterfactualAccountData({
    factory: FRAMEWORK.simpleFactory,
    implementations: IMPLEMENTATIONS,
    implementation: Implementation.MultiSig,
    deployParams: [[getAddress(wallet)], 1n],
    deploySalt: managerSalt(version),
  });
  return { wallet: getAddress(wallet), version, address: getAddress(r.address) };
}

const managerCache = new Map<string, Promise<DelegationAccount[]>>();

/** Delegation accounts v1..MANAGER_VERSIONS of `wallet`, v1 first (a pure CREATE2 computation, kept once asked). */
export function delegationAccountsOf(wallet: Address): Promise<DelegationAccount[]> {
  const key = lower(wallet);
  const known = managerCache.get(key);
  if (known) return known;
  const derived = Promise.all(Array.from({ length: MANAGER_VERSIONS }, (_, i) => deriveDelegationAccount(wallet, i + 1)));
  managerCache.set(key, derived);
  return derived;
}

/** Whether `account` is one of `wallet`'s delegation accounts v1..MANAGER_VERSIONS (Quest: publication.ts `isManagerOf`). */
export const isManagerOf = async (wallet: Address, account: Address) => (await delegationAccountsOf(wallet)).some((dm) => isAddressEqual(dm.address, account));

const votingCache = new Map<string, Promise<Address>>();

/** Counterfactual voting account of `owner`: a HybridDeleGator owned by the wallet, no passkey, empty salt. */
export function deriveVotingAccount(owner: Address): Promise<Address> {
  const key = lower(owner);
  const known = votingCache.get(key);
  if (known) return known;
  const derived = getCounterfactualAccountData({
    factory: FRAMEWORK.simpleFactory,
    implementations: IMPLEMENTATIONS,
    implementation: Implementation.Hybrid,
    deployParams: [getAddress(owner), [], [], []],
    deploySalt: "0x",
  }).then((r) => getAddress(r.address));
  votingCache.set(key, derived);
  return derived;
}

// ───────────────────────────── QuestVoteEnforcer terms ─────────────────────────────
// Quest: quest-vote-enforcer.ts (`decodeEnforcerTerms`, `encodeLinkedTerms`, the three lengths).

export const TERMS_LENGTH = 96;
export const MANAGER_TERMS_LENGTH = 128;
export const LINKED_TERMS_LENGTH = 160;

const TERMS_ABI = [{ type: "address" }, { type: "bytes32" }, { type: "uint256" }] as const;
const MANAGER_TERMS_ABI = [...TERMS_ABI, { type: "address" }] as const;
const LINKED_TERMS_ABI = [...MANAGER_TERMS_ABI, { type: "bytes32" }] as const;

type BaseTerms = { wallet: Address; domainId: Hex; capPerQuest: bigint };
export type EnforcerTerms =
  /** 96 bytes: the wallet model, read so that old publications keep their meaning. */
  | ({ kind: "delegation" } & BaseTerms)
  /** 128 bytes: a manager link (voting account → delegation account). */
  | ({ kind: "manager-link"; manager: Address } & BaseTerms)
  /** 160 bytes: a delegation or a relay (`manager` zero), naming the delegate's manager link. */
  | ({ kind: "linked"; manager: Address; delegateLink: Hex } & BaseTerms);

/** The terms of any Quest link, as `QuestVoteEnforcer.getTermsInfo` reads them, or null where it reverts. */
export function decodeEnforcerTerms(terms: Hex): EnforcerTerms | null {
  if (!isHex(terms)) return null;
  switch (size(terms)) {
    case TERMS_LENGTH: {
      const [wallet, domainId, capPerQuest] = decodeAbiParameters(TERMS_ABI, terms);
      return { kind: "delegation", wallet, domainId, capPerQuest };
    }
    case MANAGER_TERMS_LENGTH: {
      const [wallet, domainId, capPerQuest, manager] = decodeAbiParameters(MANAGER_TERMS_ABI, terms);
      if (isAddressEqual(manager, zeroAddress)) return null;
      return { kind: "manager-link", wallet, domainId, capPerQuest, manager };
    }
    case LINKED_TERMS_LENGTH: {
      const [wallet, domainId, capPerQuest, manager, delegateLink] = decodeAbiParameters(LINKED_TERMS_ABI, terms);
      return { kind: "linked", wallet, domainId, capPerQuest, manager, delegateLink };
    }
    default:
      return null;
  }
}

/** The 160-byte terms of a delegation or relay: no manager, the delegate's manager link (zero while it has not onboarded). */
export const encodeLinkedTerms = (t: BaseTerms & { delegateLink: Hex }): Hex =>
  encodeAbiParameters(LINKED_TERMS_ABI, [t.wallet, t.domainId, t.capPerQuest, zeroAddress, t.delegateLink]);

/** A manager link's 128-byte terms (the skill never signs one; used to recognise them, and by the tests). */
export const encodeManagerLinkTerms = (t: BaseTerms & { manager: Address }): Hex => encodeAbiParameters(MANAGER_TERMS_ABI, [t.wallet, t.domainId, t.capPerQuest, t.manager]);

// ───────────────────────────── delegations and relays ─────────────────────────────
// Quest: delegations.ts (`delegationTerms`, `expiryOf`, `expiryCaveat`, `buildDelegation`, `buildRelay`), vote.ts (`chainCap`).

/** The framework's ANY_DELEGATE: whoever holds the signature could redeem. Never a Quest delegate. */
export const ANY_DELEGATE: Address = "0x0000000000000000000000000000000000000a11";
const MAX_TIMESTAMP = 2n ** 128n - 1n;
const isRoot = (d: Delegation) => sameHex(d.authority, FRAMEWORK.rootAuthority);

export type DelegationTerms = BaseTerms & { delegateLink: Hex };

/** The terms a delegation or a relay signs; null when it carries none of this deployment, or a manager link's. */
export function delegationTerms(d: Delegation, config: QuestConfig): DelegationTerms | null {
  const caveat = d.caveats.find((c) => isAddressEqual(c.enforcer, config.enforcer));
  const terms = caveat ? decodeEnforcerTerms(caveat.terms) : null;
  if (!terms) return null;
  const { wallet, domainId, capPerQuest } = terms;
  if (terms.kind === "delegation") return { wallet, domainId, capPerQuest, delegateLink: zeroHash };
  if (terms.kind === "linked" && isAddressEqual(terms.manager, zeroAddress)) return { wallet, domainId, capPerQuest, delegateLink: terms.delegateLink };
  return null;
}

/** The second before which `d` is valid, from its TimestampEnforcer caveat; null without one. */
export function expiryOf(d: Delegation): bigint | null {
  const caveat = d.caveats.find((c) => isAddressEqual(c.enforcer, FRAMEWORK.enforcers.timestamp));
  if (!caveat || size(caveat.terms) !== 32) return null;
  const before = BigInt(slice(caveat.terms, 16, 32));
  return before === 0n ? null : before;
}

/** The lowest cap per quest of a chain, the owner's manager link included; null when none carries the enforcer. */
export function chainCap(chain: readonly Delegation[], config: QuestConfig): bigint | null {
  const caps = chain.flatMap((link) => link.caveats.filter((c) => isAddressEqual(c.enforcer, config.enforcer)).map((c) => decodeEnforcerTerms(c.terms)?.capPerQuest ?? 0n));
  return caps.length === 0 ? null : caps.reduce((low, cap) => (cap < low ? cap : low));
}

function assertDelegate(delegate: Address, refused: Address[]): void {
  if (isAddressEqual(delegate, ANY_DELEGATE)) throw new Error("A voice is never delegated to ANY_DELEGATE");
  if (isAddressEqual(delegate, zeroAddress)) throw new Error("A voice is never delegated to the zero address");
  if (refused.some((a) => isAddressEqual(a, delegate))) throw new Error(`A voice is not delegated back to ${delegate}`);
}

export type RelayParams = {
  config: QuestConfig;
  /** The delegation or relay whose delegate is the carrier's delegation account. */
  parent: Delegation;
  /** The carrier's delegation account: the relay's delegator. */
  carrierManager: Address;
  /** The next delegate's active delegation account: the relay's delegate. */
  nextManager: Address;
  /** Hash of the next delegate's live manager link; null while it has not onboarded. */
  delegateLink: Hex | null;
  /** Defaults to the parent's; the collection may narrow to one quest, never widen. */
  domainId?: Hex;
  /** Defaults to the parent's; never above it. */
  capPerQuest?: bigint;
  /** Unix seconds; no expiry by default. */
  expiresAt?: bigint;
  /** A fresh random salt by default (`disableDelegation` blacklists a hash forever). */
  salt?: bigint;
};

/**
 * The unsigned relay of the voice `parent` carries, from `carrierManager` to `nextManager`: the parent's
 * hash as `authority`, the owner's wallet kept in the terms, `[QuestVoteEnforcer]` and, only with an
 * expiry, `TimestampEnforcer(0, expiresAt)`. Throws with the app's messages on a relay it would not build.
 */
export function buildRelay(p: RelayParams): Delegation {
  const { config, parent, carrierManager: carrier, nextManager: next } = p;
  if (!isAddressEqual(parent.delegate, carrier)) throw new Error("The carrier is not the parent delegation’s delegate");
  const terms = delegationTerms(parent, config);
  if (!terms) throw new Error("The parent carries no QuestVoteEnforcer delegation terms of this deployment");
  if (isAddressEqual(parent.delegate, terms.wallet)) throw new Error("A self-delegation is never relayed");
  assertDelegate(next, [carrier, terms.wallet]);

  const domainId = p.domainId ?? terms.domainId;
  if (!(sameHex(domainId, terms.domainId) || sameHex(terms.domainId, config.collectionId))) throw new Error("A relay keeps its parent’s domain or narrows the collection to one quest");
  const cap = p.capPerQuest ?? terms.capPerQuest;
  if (cap <= 0n || cap > terms.capPerQuest) throw new Error("A relay’s cap is above zero and at most its parent’s");
  if (isAddressEqual(terms.wallet, zeroAddress)) throw new Error("A Quest delegation names its owner’s wallet");
  if (sameHex(domainId, zeroHash)) throw new Error("A Quest delegation names a domain atom");
  if (p.expiresAt !== undefined && (p.expiresAt <= 0n || p.expiresAt > MAX_TIMESTAMP)) throw new Error(`Not an expiry TimestampEnforcer takes: ${p.expiresAt}`);

  const caveats: Caveat[] = [{ enforcer: config.enforcer, terms: encodeLinkedTerms({ wallet: terms.wallet, domainId, capPerQuest: cap, delegateLink: p.delegateLink ?? zeroHash }), args: "0x" }];
  if (p.expiresAt !== undefined) caveats.push({ enforcer: FRAMEWORK.enforcers.timestamp, terms: encodePacked(["uint128", "uint128"], [0n, p.expiresAt]), args: "0x" });
  return { delegate: next, delegator: carrier, authority: delegationHash(parent), caveats, salt: p.salt ?? randomSalt(), signature: "0x" };
}

export type OwnDelegationParams = {
  config: QuestConfig;
  /** The owner's live manager link: its delegation account is the delegator, its hash the authority. */
  managerLink: Delegation;
  /** The delegate's active delegation account. */
  delegateManager: Address;
  /** Hash of the delegate's live manager link; null while it has not onboarded. */
  delegateLink: Hex | null;
  /** The collection (every quest) or one quest's atom. */
  domainId: Hex;
  /** The most TRUST, in wei, one vote through it deposits on a quest. */
  capPerQuest: bigint;
  /** Unix seconds; no expiry by default (the profile sets none). */
  expiresAt?: bigint;
  /** A fresh random salt by default. */
  salt?: bigint;
};

/**
 * The unsigned delegation of the owner's own voice (Quest: delegations.ts `buildDelegation`, the delegation
 * account overload): from the owner's delegation account to the delegate's active one, the owner's manager
 * link's hash as `authority`, `[QuestVoteEnforcer]` with the 160-byte terms (owner's wallet, domain, cap, no
 * manager, the delegate's link) and, only with an expiry, `TimestampEnforcer(0, expiresAt)`. Throws with the
 * app's messages on a delegation it would not build.
 */
export function buildDelegation(p: OwnDelegationParams): Delegation {
  const { config, managerLink, delegateManager } = p;
  if (p.capPerQuest <= 0n) throw new Error("A delegation’s cap per quest is above zero");
  const caveat = managerLink.caveats.find((c) => isAddressEqual(c.enforcer, config.enforcer));
  const link = caveat ? decodeEnforcerTerms(caveat.terms) : null;
  if (link?.kind !== "manager-link" || !isAddressEqual(managerLink.delegate, link.manager)) throw new Error("A delegation hangs below its owner’s manager link");
  assertDelegate(delegateManager, [link.manager, link.wallet, managerLink.delegator]);
  if (isAddressEqual(link.wallet, zeroAddress)) throw new Error("A Quest delegation names its owner’s wallet");
  if (sameHex(p.domainId, zeroHash)) throw new Error("A Quest delegation names a domain atom");
  if (p.expiresAt !== undefined && (p.expiresAt <= 0n || p.expiresAt > MAX_TIMESTAMP)) throw new Error(`Not an expiry TimestampEnforcer takes: ${p.expiresAt}`);

  const caveats: Caveat[] = [{ enforcer: config.enforcer, terms: encodeLinkedTerms({ wallet: link.wallet, domainId: p.domainId, capPerQuest: p.capPerQuest, delegateLink: p.delegateLink ?? zeroHash }), args: "0x" }];
  if (p.expiresAt !== undefined) caveats.push({ enforcer: FRAMEWORK.enforcers.timestamp, terms: encodePacked(["uint128", "uint128"], [0n, p.expiresAt]), args: "0x" });
  return { delegate: delegateManager, delegator: link.manager, authority: delegationHash(managerLink), caveats, salt: p.salt ?? randomSalt(), signature: "0x" };
}

// ───────────────────────────── shares and the relay plan ─────────────────────────────
// Quest: delegate-split.ts (`sharesOfCaps`, `capOf`), relay-plan.ts (`sharesByDelegate`, `currentShares`, `planRelayChanges`).

const FULL = 10_000;
const bps = (percent: number) => Math.round(percent * 100);

/** Each cap as a percentage of their sum, two decimals, the last one taking the rounding so they sum to 100. */
export function sharesOfCaps(caps: readonly bigint[]): number[] {
  const total = caps.reduce((sum, cap) => sum + cap, 0n);
  if (total === 0n) return caps.map(() => 0);
  const points = caps.map((cap) => Number((cap * BigInt(FULL) + total / 2n) / total));
  points[points.length - 1] = FULL - points.slice(0, -1).reduce((a, b) => a + b, 0);
  return points.map((p) => p / 100);
}

/** A delegate's cap per quest: `total × percent`, to the basis point, rounded down. */
export const capOf = (total: bigint, percent: number): bigint => (total * BigInt(bps(percent))) / BigInt(FULL);

export type DelegateShare = { delegate: Address; percent: number };

/** One share per delegate: a delegate listed on two domains gets one relay at the sum of its rows. */
export function sharesByDelegate(rows: readonly DelegateShare[]): DelegateShare[] {
  const byDelegate = new Map<Address, number>();
  for (const { delegate, percent } of rows) {
    const key = getAddress(delegate);
    byDelegate.set(key, (byDelegate.get(key) ?? 0) + bps(percent));
  }
  return [...byDelegate].map(([delegate, points]) => ({ delegate, percent: points / 100 }));
}

/** The wallet's current shares, from its live delegations' caps: what a carried voice is passed on at. */
export function currentShares(delegations: readonly { delegate: Address; cap: bigint }[]): DelegateShare[] {
  const shares = sharesOfCaps(delegations.map((d) => d.cap));
  return sharesByDelegate(delegations.map((d, i) => ({ delegate: d.delegate, percent: shares[i]! })));
}

/** A voice the wallet carries, as relaying needs it. */
export type RelayableVoice = {
  /** The carried delegation's hash: the relay's authority. */
  hash: Hex;
  owner: Address;
  /** Every wallet of its chain, the owner and each link's delegate: none may receive it again. */
  chain: Address[];
  domainId: Hex;
  /** The cap per quest the wallet carries: the lowest of its chain. */
  cap: bigint;
};
/** A relay the wallet signed, live on chain. */
export type LiveRelay = { hash: Hex; parent: Hex; delegate: Address; domainId: Hex; cap: bigint };
export type RelayToSign = { parent: Hex; delegate: Address; domainId: Hex; cap: bigint };
/** Why a carried voice is not passed on: the delegate that would loop it, or whose share rounds to zero. */
export type SkippedVoice = { hash: Hex; reason: "loop" | "zero-cap"; delegate: Address };
export type RelayChanges<R extends LiveRelay = LiveRelay> = { kind: "ok"; revoke: R[]; sign: RelayToSign[]; skipped: SkippedVoice[] };

const loops = (voice: RelayableVoice, delegate: Address) => isAddressEqual(voice.owner, delegate) || voice.chain.some((w) => isAddressEqual(w, delegate));

/**
 * The relays passing `voices` on at `shares` signs and revokes: one relay per delegate, at the voice's cap ×
 * the delegate's share, keeping the voice's domain. A live relay is kept when its delegate is still a
 * delegate, its domain is the voice's and its cap is exactly that; every other live relay of these voices
 * is revoked. A voice whose relay would loop back (to its owner or into its chain) or whose cap rounds to
 * zero at a share is skipped whole, with its reason.
 */
export function planRelayChanges<R extends LiveRelay>({ voices, shares, live }: { voices: readonly RelayableVoice[]; shares: readonly DelegateShare[]; live: readonly R[] }): RelayChanges<R> {
  const kept = new Set<string>();
  const sign: RelayToSign[] = [];
  const skipped: SkippedVoice[] = [];
  const planned = new Set<string>();
  for (const voice of voices) {
    const parent = lower(voice.hash);
    const looping = shares.find(({ delegate }) => loops(voice, delegate));
    if (looping) {
      skipped.push({ hash: voice.hash, reason: "loop", delegate: getAddress(looping.delegate) });
      continue;
    }
    const keptHere: string[] = [];
    const signHere: RelayToSign[] = [];
    let tooSmall: Address | null = null;
    for (const { delegate, percent } of shares) {
      const same = live.find(
        (r) => !kept.has(lower(r.hash)) && !keptHere.includes(lower(r.hash)) && lower(r.parent) === parent && isAddressEqual(r.delegate, delegate) && sameHex(r.domainId, voice.domainId) && r.cap === capOf(voice.cap, percent),
      );
      if (same) {
        keptHere.push(lower(same.hash));
        continue;
      }
      const cap = capOf(voice.cap, percent);
      if (cap === 0n) {
        tooSmall = getAddress(delegate);
        break;
      }
      signHere.push({ parent: voice.hash, delegate: getAddress(delegate), domainId: voice.domainId, cap });
    }
    if (tooSmall) {
      skipped.push({ hash: voice.hash, reason: "zero-cap", delegate: tooSmall });
      continue;
    }
    planned.add(parent);
    keptHere.forEach((h) => kept.add(h));
    sign.push(...signHere);
  }
  const revoke = live.filter((r) => planned.has(lower(r.parent)) && !kept.has(lower(r.hash)));
  return { kind: "ok", revoke, sign, skipped };
}

// ───────────────────────────── the member's own delegates ─────────────────────────────
// Quest: delegate-split.ts (`planDelegateChanges`), cycles.ts (`findCycle`).

/** A delegation the owner gave, live on chain. */
export type CurrentDelegation = { hash: Hex; delegate: Address; domainId: Hex; cap: bigint };
/** One delegate as edited: its share, its domain, and the live delegation it started from, if any. */
export type DelegateRow = { delegate: Address; percent: number; domainId: Hex; current?: Hex };
export type DelegateToSign = { delegate: Address; domainId: Hex; cap: bigint };
export type DelegateChanges<T extends CurrentDelegation = CurrentDelegation> = { kind: "ok"; revoke: T[]; sign: DelegateToSign[] } | { kind: "invalid"; reason: string };

/**
 * What saving the edited delegates does: revoke every live delegation removed or changed (cap or domain),
 * sign every new or changed one. A row is left alone when its domain is its live delegation's and it gives
 * that cap exactly, or shows the share the page derives from the live caps at the total they sum to.
 * Invalid, in the app's words: no total, a share of 0, shares not summing to 100, a delegate listed twice
 * for the same quests, a cap rounding to 0.
 */
export function planDelegateChanges<T extends CurrentDelegation>({ total, rows, current }: { total: bigint; rows: readonly DelegateRow[]; current: readonly T[] }): DelegateChanges<T> {
  if (rows.length > 0) {
    if (total <= 0n) return { kind: "invalid", reason: "Set a total per quest above 0." };
    const zero = rows.find((r) => bps(r.percent) <= 0);
    if (zero) return { kind: "invalid", reason: `Give ${zero.delegate} a share above 0 %, or remove it.` };
    const sum = rows.reduce((s, r) => s + bps(r.percent), 0);
    if (sum !== FULL) return { kind: "invalid", reason: `The shares add up to ${sum / 100} %: make them 100 %.` };
    const seen = new Set<string>();
    for (const r of rows) {
      const key = `${getAddress(r.delegate)}:${lower(r.domainId)}`;
      if (seen.has(key)) return { kind: "invalid", reason: `${r.delegate} is listed twice for the same quests.` };
      seen.add(key);
    }
  }
  const byHash = new Map(current.map((c) => [lower(c.hash), c]));
  // what the page shows for the live delegations (`sharesOfCaps`), at the total they sum to
  const shown = new Map(sharesOfCaps(current.map((c) => c.cap)).map((share, i) => [lower(current[i]!.hash), bps(share)]));
  const liveTotal = current.reduce((sum, c) => sum + c.cap, 0n);
  const kept = new Set<string>();
  const sign: DelegateToSign[] = [];
  for (const row of rows) {
    const live = row.current ? byHash.get(lower(row.current)) : undefined;
    const unchanged = live && sameHex(live.domainId, row.domainId) && (capOf(total, row.percent) === live.cap || (total === liveTotal && shown.get(lower(live.hash)) === bps(row.percent)));
    if (live && unchanged) {
      kept.add(lower(live.hash));
      continue;
    }
    const cap = capOf(total, row.percent);
    if (cap === 0n) return { kind: "invalid", reason: `The cap of ${row.delegate} rounds to 0: raise the total or its share.` };
    sign.push({ delegate: row.delegate, domainId: row.domainId, cap });
  }
  const revoke = current.filter((c) => !kept.has(lower(c.hash)));
  return { kind: "ok", revoke, sign };
}

/** One published live link, wallet to wallet: from the wallet that hands a voice on to the delegate's. */
export type DelegationEdge = { from: Address; to: Address };
export type CycleCheck = { cycle: false } | { cycle: true; path: Address[] };

/** Whether `proposed` would close a cycle over `edges`, and the shortest one as a path from the delegator back to itself. */
export function findCycle(edges: readonly DelegationEdge[], proposed: DelegationEdge): CycleCheck {
  const from = getAddress(proposed.from);
  const to = getAddress(proposed.to);
  if (from === to) return { cycle: true, path: [from, to] };
  const next = new Map<Address, Address[]>();
  for (const edge of edges) {
    const source = getAddress(edge.from);
    next.set(source, [...(next.get(source) ?? []), getAddress(edge.to)]);
  }
  const cameFrom = new Map<Address, Address | null>([[to, null]]);
  const queue: Address[] = [to];
  for (let head = 0; head < queue.length; head++) {
    const wallet = queue[head]!;
    for (const target of next.get(wallet) ?? []) {
      if (cameFrom.has(target)) continue;
      cameFrom.set(target, wallet);
      if (target === from) {
        const back: Address[] = [];
        for (let step: Address | null = from; step; step = cameFrom.get(step) ?? null) back.unshift(step);
        return { cycle: true, path: [from, ...back] };
      }
      queue.push(target);
    }
  }
  return { cycle: false };
}

// ───────────────────────────── the published payload ─────────────────────────────
// Quest: publication.ts (`encodeManagerPublication`, `decodeManagerPublication`, `checkManagerPublication`, `signsForDelegator`).

export type SignedDelegation = Delegation & { hash: Hex };
export type PublicationKind = "delegation" | "relay" | "manager-link";

/** A published link of a chain (payload version 2). The signed delegation names delegation accounts; `from` / `to` name wallets. */
export type ManagerPublication = {
  chainId: number;
  kind: PublicationKind;
  /** The wallet that signs it: the owner for a delegation and a manager link, the carrier for a relay. */
  from: Address;
  /** The wallet the triple names as its object: the delegate's (the owner's own for a manager link). */
  to: Address;
  delegation: SignedDelegation;
};

const PAYLOAD_TYPE = "quest-delegation";
const PAYLOAD_VERSION = 2;
const KIND_NAMES: Record<PublicationKind, string> = { delegation: "delegation", relay: "relay", "manager-link": "manager link" };
/** A manager link stands at the root; a delegation stands on a manager link and a relay on its parent. */
const kindFitsAuthority = (kind: PublicationKind, d: Delegation) => (kind === "manager-link") === isRoot(d);

/** The fields of a pinned Thing, all present. */
export type PinnableThing = { name: string; description: string; image: string; url: string };

/** The Thing published for a link of a chain: its description is the payload; `args` and the hash stay out. */
export function encodeManagerPublication({ chainId, kind, from, to, delegation }: Omit<ManagerPublication, "delegation"> & { delegation: Delegation }): PinnableThing {
  if (delegation.signature === "0x") throw new Error("Only a signed delegation is published");
  if (!kindFitsAuthority(kind, delegation)) throw new Error(`A ${KIND_NAMES[kind]} does not have this authority`);
  const payload = {
    type: PAYLOAD_TYPE,
    version: PAYLOAD_VERSION,
    chainId,
    kind,
    from: getAddress(from),
    to: getAddress(to),
    delegation: {
      delegate: delegation.delegate,
      delegator: delegation.delegator,
      authority: delegation.authority,
      caveats: delegation.caveats.map(({ enforcer, terms }) => ({ enforcer, terms })),
      // The app carries the salt as the 32-byte hex its `freshSalt` made.
      salt: toHex(delegation.salt, { size: 32 }),
      signature: delegation.signature,
    },
  };
  return { name: `Quest ${KIND_NAMES[kind]} ${delegationHash(delegation)}`, description: JSON.stringify(payload), image: "", url: "" };
}

const isAddr = (v: unknown): v is string => typeof v === "string" && isAddress(v);
const isHexStr = (v: unknown): v is Hex => typeof v === "string" && isHex(v);

/** The version-2 publication a pinned description carries, or null when it is not one (a version-1 payload included). */
export function decodeManagerPublication(description: string | null | undefined): ManagerPublication | null {
  if (!description) return null;
  let j: any;
  try {
    j = JSON.parse(description);
  } catch {
    return null;
  }
  if (!j || typeof j !== "object" || j.type !== PAYLOAD_TYPE || j.version !== PAYLOAD_VERSION) return null;
  if (!Number.isInteger(j.chainId) || j.chainId <= 0) return null;
  if (j.kind !== "delegation" && j.kind !== "relay" && j.kind !== "manager-link") return null;
  if (!isAddr(j.from) || !isAddr(j.to)) return null;
  const raw = j.delegation;
  if (!raw || typeof raw !== "object" || !isAddr(raw.delegate) || !isAddr(raw.delegator)) return null;
  if (!isHexStr(raw.authority) || size(raw.authority) !== 32) return null;
  if (!Array.isArray(raw.caveats) || !raw.caveats.every((c: any) => c && typeof c === "object" && isAddr(c.enforcer) && isHexStr(c.terms))) return null;
  if (!isHexStr(raw.salt) || size(raw.salt) > 32) return null;
  if (!isHexStr(raw.signature) || raw.signature.length <= 2) return null;
  const delegation: Delegation = {
    delegate: getAddress(raw.delegate),
    delegator: getAddress(raw.delegator),
    authority: raw.authority,
    caveats: raw.caveats.map((c: any) => ({ enforcer: getAddress(c.enforcer), terms: c.terms as Hex, args: "0x" as Hex })),
    salt: raw.salt === "0x" ? 0n : BigInt(raw.salt),
    signature: raw.signature,
  };
  if (!kindFitsAuthority(j.kind, delegation)) return null;
  return { chainId: j.chainId, kind: j.kind, from: getAddress(j.from), to: getAddress(j.to), delegation: { ...delegation, hash: delegationHash(delegation) } };
}

type Reads = Pick<PublicClient, "readContract">;
const erc1271Abi = parseAbi(["function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)"]);
const disabledAbi = parseAbi(["function disabledDelegations(bytes32 hash) view returns (bool)"]);
const ERC1271_MAGIC = "0x1626ba7e";

/** Whether `account` (a deployed smart account) accepts `signature` for `d`, as the DelegationManager asks it (ERC-1271). */
export async function accountAccepts(client: Reads, d: Delegation, chainId: number): Promise<boolean> {
  const answer = await client
    .readContract({ address: d.delegator, abi: erc1271Abi, functionName: "isValidSignature", args: [delegationDigest(d, chainId), d.signature] })
    // an account with no code, or one that reverts on the signature, refuses it as the DelegationManager would
    .catch(() => null);
  return typeof answer === "string" && lower(answer) === ERC1271_MAGIC;
}

/** Whether the DelegationManager has not disabled the delegation `hash`. */
export const isLive = async (client: Reads, hash: Hex): Promise<boolean> => !(await client.readContract({ address: FRAMEWORK.delegationManager, abi: disabledAbi, functionName: "disabledDelegations", args: [hash] }));

// Quest: manager-link.ts (`delegateLinkOf`).
export type DelegateLinkResult = { ok: true; delegateLink: Hex } | { ok: false; reason: "not-a-manager-link" | "wrong-wallet" | "not-from-voting-account" | "delegate-not-manager" };

/** The `delegateLink` for delegations to `wallet`: the hash of its manager link, once the link is checked to be one the enforcer accepts. */
export async function delegateLinkOf(config: QuestConfig, wallet: Address, link: Delegation): Promise<DelegateLinkResult> {
  const [caveat, ...extra] = link.caveats;
  const terms = caveat && extra.length === 0 && isAddressEqual(caveat.enforcer, config.enforcer) ? decodeEnforcerTerms(caveat.terms) : null;
  if (terms?.kind !== "manager-link" || !isRoot(link)) return { ok: false, reason: "not-a-manager-link" };
  if (!isAddressEqual(terms.wallet, wallet)) return { ok: false, reason: "wrong-wallet" };
  if (!isAddressEqual(link.delegator, await deriveVotingAccount(wallet))) return { ok: false, reason: "not-from-voting-account" };
  if (!isAddressEqual(link.delegate, terms.manager)) return { ok: false, reason: "delegate-not-manager" };
  return { ok: true, delegateLink: delegationHash(link) };
}

export type ManagerPublicationFault =
  | { kind: "other-chain"; chainId: number }
  | { kind: "terms" }
  | { kind: "manager-link"; reason: Extract<DelegateLinkResult, { ok: false }>["reason"] }
  | { kind: "not-the-owner"; from: Address; owner: Address }
  | { kind: "delegate-not-a-manager"; delegate: Address; wallet: Address }
  | { kind: "delegator-not-a-manager"; delegator: Address; wallet: Address }
  | { kind: "bad-signature" };

/**
 * Whether a version-2 publication is what it says, before its chain is rebuilt: for this chain; a manager
 * link `delegateLinkOf` accepts for `from`, naming `from` as object; a delegation or relay with 160-byte
 * terms, whose delegate is a delegation account of `to`, whose delegator is a delegation account of `from`
 * (the owner its terms name, for a delegation), and whose signature the delegator account accepts.
 */
export async function checkManagerPublication(client: Reads, config: QuestConfig, { chainId, kind, from, to, delegation }: ManagerPublication): Promise<{ ok: true } | { ok: false; fault: ManagerPublicationFault }> {
  const no = (fault: ManagerPublicationFault) => ({ ok: false as const, fault });
  if (chainId !== config.chainId) return no({ kind: "other-chain", chainId });
  if (kind === "manager-link") {
    if (!isAddressEqual(from, to)) return no({ kind: "not-the-owner", from, owner: to });
    const shape = await delegateLinkOf(config, from, delegation);
    if (!shape.ok) return no({ kind: "manager-link", reason: shape.reason });
    if (!(await isManagerOf(to, delegation.delegate))) return no({ kind: "delegate-not-a-manager", delegate: getAddress(delegation.delegate), wallet: to });
    return { ok: true };
  }
  const [caveat] = delegation.caveats;
  const terms = caveat && isAddressEqual(caveat.enforcer, config.enforcer) ? decodeEnforcerTerms(caveat.terms) : null;
  if (terms?.kind !== "linked" || !isAddressEqual(terms.manager, zeroAddress)) return no({ kind: "terms" });
  if (kind === "delegation" && !isAddressEqual(terms.wallet, from)) return no({ kind: "not-the-owner", from, owner: getAddress(terms.wallet) });
  if (!(await isManagerOf(to, delegation.delegate))) return no({ kind: "delegate-not-a-manager", delegate: getAddress(delegation.delegate), wallet: to });
  if (!(await isManagerOf(from, delegation.delegator))) return no({ kind: "delegator-not-a-manager", delegator: getAddress(delegation.delegator), wallet: from });
  if (!(await accountAccepts(client, delegation, chainId))) return no({ kind: "bad-signature" });
  return { ok: true };
}

// ───────────────────────────── chain verification ─────────────────────────────
// Quest: chain-verification.ts (`checkManagerChainShape`, `verifyManagerChain`).

export type ChainFault =
  | { kind: "empty" }
  | { kind: "any-delegate"; index: number }
  | { kind: "not-the-redeemer"; delegate: Address; redeemer: Address }
  | { kind: "broken-authority"; index: number }
  | { kind: "broken-link"; index: number }
  | { kind: "not-rooted" }
  | { kind: "caveats"; index: number }
  | { kind: "non-canonical-terms"; index: number }
  | { kind: "mixed-owners"; index: number }
  | { kind: "delegate-not-manager"; delegate: Address; manager: Address }
  | { kind: "manager-link-domain"; domainId: Hex }
  | { kind: "self-delegation" }
  | { kind: "root-not-voting-account"; delegator: Address; expected: Address }
  | { kind: "bad-signature"; index: number }
  | { kind: "disabled"; index: number; hash: Hex }
  | { kind: "delegate-link-disabled"; index: number; delegateLink: Hex };
export type ChainCheck = { ok: true; owner: Address; hashes: Hex[] } | { ok: false; fault: ChainFault };

const WORD = 32;
/** The address words of manager-link and linked terms: `wallet` (word 0) and `manager` (word 3). */
const ADDRESS_WORDS = [0, 3];
const hasCanonicalAddresses = (terms: Hex) => ADDRESS_WORDS.every((word) => BigInt(sliceHex(terms, word * WORD, word * WORD + 12)) === 0n);
const bad = (fault: ChainFault): ChainCheck => ({ ok: false, fault });

type LinkTermsOf = Extract<EnforcerTerms, { kind: "manager-link" | "linked" }>;

/** The terms of link `index`, when its caveats are the set the app signs: `[QuestVoteEnforcer]`, then at most a TimestampEnforcer below the root. */
function linkTerms(link: Delegation, index: number, root: boolean, config: QuestConfig): { ok: true; terms: LinkTermsOf } | { ok: false; fault: ChainFault } {
  const caveats = { ok: false, fault: { kind: "caveats", index } } as const;
  const [enforcer, expiry, ...rest] = link.caveats;
  if (!enforcer || rest.length > 0 || !isAddressEqual(enforcer.enforcer, config.enforcer)) return caveats;
  if (expiry && (root || !isAddressEqual(expiry.enforcer, FRAMEWORK.enforcers.timestamp) || size(expiry.terms) !== 32)) return caveats;
  if (size(enforcer.terms) !== (root ? MANAGER_TERMS_LENGTH : LINKED_TERMS_LENGTH)) return caveats;
  if (!hasCanonicalAddresses(enforcer.terms)) return { ok: false, fault: { kind: "non-canonical-terms", index } };
  const terms = decodeEnforcerTerms(enforcer.terms);
  if (root && terms?.kind === "manager-link") return { ok: true, terms };
  if (!root && terms?.kind === "linked" && isAddressEqual(terms.manager, zeroAddress)) return { ok: true, terms };
  return caveats;
}

/**
 * The chain's shape (leaf first, the owner's manager link last), from the delegations alone: the leaf names
 * the redeeming delegation account, each link stands on its parent, the root is a manager link whose
 * delegate is the account it names and whose domain is the collection, every link names one owner.
 */
export function checkManagerChainShape(chain: Delegation[], { redeemer, config }: { redeemer: Address; config: QuestConfig }): ChainCheck {
  if (chain.length === 0) return bad({ kind: "empty" });
  const anyIndex = chain.findIndex((link) => isAddressEqual(link.delegate, ANY_DELEGATE));
  if (anyIndex >= 0) return bad({ kind: "any-delegate", index: anyIndex });
  if (!isAddressEqual(chain[0]!.delegate, redeemer)) return bad({ kind: "not-the-redeemer", delegate: chain[0]!.delegate, redeemer });
  const hashes = chain.map(delegationHash);
  for (let i = 0; i < chain.length - 1; i++) {
    if (!sameHex(chain[i]!.authority, hashes[i + 1]!)) return bad({ kind: "broken-authority", index: i });
    if (!isAddressEqual(chain[i]!.delegator, chain[i + 1]!.delegate)) return bad({ kind: "broken-link", index: i });
  }
  const rootIndex = chain.length - 1;
  const root = chain[rootIndex]!;
  if (!isRoot(root)) return bad({ kind: "not-rooted" });
  const terms: LinkTermsOf[] = [];
  for (const [index, link] of chain.entries()) {
    const read = linkTerms(link, index, index === rootIndex, config);
    if (!read.ok) return read;
    terms.push(read.terms);
  }
  const rootTerms = terms[rootIndex] as Extract<EnforcerTerms, { kind: "manager-link" }>;
  const owner = getAddress(rootTerms.wallet);
  const mixed = terms.findIndex((t) => !isAddressEqual(t.wallet, owner));
  if (mixed >= 0) return bad({ kind: "mixed-owners", index: mixed });
  if (!isAddressEqual(root.delegate, rootTerms.manager)) return bad({ kind: "delegate-not-manager", delegate: root.delegate, manager: rootTerms.manager });
  if (!sameHex(rootTerms.domainId, config.collectionId)) return bad({ kind: "manager-link-domain", domainId: rootTerms.domainId });
  const delegation = chain[rootIndex - 1];
  if (delegation && (isAddressEqual(delegation.delegate, root.delegate) || isAddressEqual(delegation.delegate, owner))) return bad({ kind: "self-delegation" });
  return { ok: true, owner, hashes };
}

/** Whether the DelegationManager will accept a link's signature: ECDSA when the delegator has no code, ERC-1271 otherwise. */
async function checkSignature(client: Pick<PublicClient, "getCode" | "readContract">, d: Delegation, chainId: number): Promise<boolean> {
  const [code, accepted] = await Promise.all([client.getCode({ address: d.delegator }), accountAccepts(client, d, chainId)]);
  if (!code || code === "0x") {
    const signer = await recoverAddress({ hash: delegationDigest(d, chainId), signature: d.signature }).catch(() => null);
    return !!signer && isAddressEqual(signer, d.delegator);
  }
  return accepted;
}

const delegateLinkOfLink = (link: Delegation): Hex | null => {
  const terms = decodeEnforcerTerms(link.caveats[0]!.terms);
  return terms?.kind === "linked" && terms.delegateLink !== zeroHash ? terms.delegateLink : null;
};

/**
 * The full check of a chain, as before a redemption: shape; the manager link comes from the voting account
 * of the wallet its terms name; every signature; no link disabled; no delegate link a link names disabled.
 */
export async function verifyManagerChain(client: Pick<PublicClient, "getCode" | "readContract">, chain: Delegation[], { redeemer, config }: { redeemer: Address; config: QuestConfig }): Promise<ChainCheck> {
  const shape = checkManagerChainShape(chain, { redeemer, config });
  if (!shape.ok) return shape;
  const root = chain[chain.length - 1]!;
  const expected = await deriveVotingAccount(shape.owner);
  if (!isAddressEqual(root.delegator, expected)) return bad({ kind: "root-not-voting-account", delegator: root.delegator, expected });
  const delegateLinks = chain.map(delegateLinkOfLink);
  const [signatures, live, delegateLive] = await Promise.all([
    Promise.all(chain.map((link) => checkSignature(client, link, config.chainId))),
    Promise.all(shape.hashes.map((hash) => isLive(client, hash))),
    Promise.all(delegateLinks.map(async (hash) => (hash ? isLive(client, hash) : true))),
  ]);
  const badSignature = signatures.indexOf(false);
  if (badSignature >= 0) return bad({ kind: "bad-signature", index: badSignature });
  const disabledIndex = live.indexOf(false);
  if (disabledIndex >= 0) return bad({ kind: "disabled", index: disabledIndex, hash: shape.hashes[disabledIndex]! });
  const deadIndex = delegateLive.indexOf(false);
  const delegateLink = delegateLinks[deadIndex];
  if (deadIndex >= 0 && delegateLink) return bad({ kind: "delegate-link-disabled", index: deadIndex, delegateLink });
  return shape;
}

// ───────────────────────────── the active delegation account ─────────────────────────────
// Quest: active-manager.ts (`activeManager`).

/** Where the candidate manager links of a wallet come from (the published ones: quest-published.ts). */
export type ManagerLinkReader = { managerLinksOf(wallet: Address): Promise<SignedDelegation[]> };
export type LiveManagerLink = { manager: DelegationAccount; link: SignedDelegation; delegateLink: Hex };
export type ActiveManager =
  | ({ kind: "linked" } & LiveManagerLink)
  /** No live manager link: the wallet has not onboarded, or disabled its link without signing a new one. */
  | { kind: "default"; manager: DelegationAccount }
  /** More than one distinct live manager link: no delegation account is picked. */
  | { kind: "ambiguous"; links: LiveManagerLink[] };

export type ActiveManagerContext = { config: QuestConfig; client: Pick<PublicClient, "readContract" | "verifyTypedData">; links: ManagerLinkReader };

/**
 * The wallet's active delegation account: the one its live manager link names, v1 when it has none. Each
 * candidate link must be the wallet's own (`delegateLinkOf`), name one of its accounts v1..5, carry the
 * wallet's signature and not be disabled. Nothing is inferred from an account's signer set.
 */
export async function activeManager(ctx: ActiveManagerContext, wallet: Address): Promise<ActiveManager> {
  const [candidates, managers] = await Promise.all([ctx.links.managerLinksOf(wallet), delegationAccountsOf(wallet)]);
  const checked = await Promise.all(
    candidates.map(async (link): Promise<LiveManagerLink | null> => {
      const shape = await delegateLinkOf(ctx.config, wallet, link);
      if (!shape.ok) return null;
      const manager = managers.find((dm) => isAddressEqual(dm.address, link.delegate));
      if (!manager) return null;
      const [signed, live] = await Promise.all([
        ctx.client
          .verifyTypedData({ address: wallet, domain: delegationDomain(ctx.config.chainId), types: delegationTypes, primaryType: "Delegation", message: delegationMessage(link), signature: link.signature })
          // a malformed signature is a refusal, like a wrong one
          .catch(() => false),
        isLive(ctx.client, shape.delegateLink),
      ]);
      return signed && live ? { manager, link, delegateLink: shape.delegateLink } : null;
    }),
  );
  const live = new Map<string, LiveManagerLink>();
  for (const entry of checked) if (entry) live.set(lower(entry.delegateLink), entry);
  const links = [...live.values()];
  if (links.length === 0) return { kind: "default", manager: managers[0]! };
  if (links.length === 1) return { kind: "linked", ...links[0]! };
  return { kind: "ambiguous", links };
}
