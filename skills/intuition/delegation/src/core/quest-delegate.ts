/**
 * Choosing the member's delegates for them, as "My delegates" → Save does in the Quest profile (Quest app:
 * `apps/web/src/delegation/use-my-delegations.ts` `save`, `packages/core/src/delegation/delegate-split.ts`
 * `planDelegateChanges`, `delegations.ts` `buildDelegation`): the member gives a total per quest and one
 * share per delegate; each delegate's cap is total × share. A signed delegation cannot change, so a changed
 * cap revokes the old delegation and signs a new one; a delegate left out is revoked; a delegation that
 * already gives exactly that is left alone.
 *
 * In the order the profile runs it: every outdated delegation is revoked (one user operation of the
 * delegation account each, signed and sent by the agent key), the Quest publisher is asked to withdraw from
 * their claims, then each new delegation is built, signed by the agent key for the member's delegation
 * account, checked against the account (ERC-1271) and handed to the Quest publisher, which pins it and
 * creates the claim `(delegation, delegates to, delegate's wallet)`.
 *
 * What the profile's Save also does and this does not: pass every carried voice on at the new shares. The
 * relays that no longer match are named in the result instead, for the member to decide (`quest-relay`).
 *
 * A delegation that was signed but could not be published is kept (`quest-own-delegations.json`) and
 * published on the next run instead of being signed again; one that was published is kept too, so that a
 * run before the indexer shows it does not sign a duplicate.
 */
import { formatEther, getAddress, isAddress, isAddressEqual, parseAbi, zeroAddress, zeroHash, type Address, type Hex, type PublicClient } from "viem";
import { delegationHash, fromJson, toJson, type Delegation } from "./delegation.js";
import type { Network } from "./networks.js";
import { activeManagerOf, delegationEdges, type SignedRelay } from "./quest-published.js";
import { PUBLISH_PATH, askPublisher, askUnpublish, revokeRelay, signOwnDelegation, type AgentSend, type AgentSign, type OwnDelegationContext, type PublisherOutcome } from "./quest-signer.js";
import { domainView, type VoiceState } from "./quest-state.js";
import {
  ANY_DELEGATE,
  accountAccepts,
  buildDelegation,
  capOf,
  delegationAccountsOf,
  delegationTerms,
  deriveVotingAccount,
  findCycle,
  isLive,
  planDelegateChanges,
  planRelayChanges,
  sharesByDelegate,
  type CurrentDelegation,
  type DelegateRow,
  type DelegateShare,
  type SignedDelegation,
} from "./quest-voice.js";
import { QuestError, agentDelegationAccount } from "./quest.js";
import { loadOwnDelegations, saveOwnDelegation, type OwnDelegationRecord } from "./store.js";

export type DelegateDeps = {
  net: Network;
  client: Pick<PublicClient, "readContract" | "call" | "getCode" | "getBalance">;
  sign: AgentSign;
  send: AgentSend;
  /** Scheme and host of the member's Quest: where the publisher answers. */
  origin: string;
  fetchFn?: typeof fetch;
};

const trust = (wei: bigint) => formatEther(wei);
const lower = (h: string) => h.toLowerCase();
const refuse = (code: string, message: string): never => {
  throw new QuestError(code, message);
};

// ───────────────────────────── what the member asked ─────────────────────────────

export type AskedDelegate = { delegate: Address; percent: number };
/** The whole allocation: a total per quest and who gets which share of it. No delegate: every delegation is removed. */
export type Allocation = { total: bigint; delegates: AskedDelegate[] };

/** One `--to 0x<address>=<share>`: an exact address and a share in percent, two decimals at most. */
export function parseTo(value: string): AskedDelegate {
  const m = /^\s*([^=\s]+)\s*=\s*([^=\s]+?)\s*%?\s*$/.exec(value);
  if (!m) return refuse("bad_argument", `--to is written 0x<address>=<share in percent> (e.g. --to 0xAbc…=60), got "${value}"`);
  const [, who, share] = m as unknown as [string, string, string];
  if (!isAddress(who))
    return refuse(
      /^0x/i.test(who) ? "bad_argument" : "name_not_resolved",
      /^0x/i.test(who)
        ? `"${who}" is not a valid address (wrong length or checksum)`
        : `"${who}" is a name, not an address: resolve it, show the member the address it resolves to, and with their confirmation pass the address`,
    );
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(share)) return refuse("bad_argument", `the share of ${who} must be a percentage with at most two decimals (e.g. 60 or 33.33), got "${share}"`);
  return { delegate: getAddress(who), percent: Number(share) };
}

/** The addresses a member's voice is never delegated to, with what each is. */
export async function refusedDelegates(wallet: Address, agent: Address): Promise<{ address: Address; what: string }[]> {
  const [voting, managers, agentAccount] = await Promise.all([deriveVotingAccount(wallet), delegationAccountsOf(wallet), agentDelegationAccount(wallet)]);
  return [
    { address: zeroAddress, what: "the zero address" },
    { address: ANY_DELEGATE, what: "ANY_DELEGATE (whoever holds the signature)" },
    { address: getAddress(wallet), what: "the member's own wallet (you can’t delegate to yourself)" },
    { address: getAddress(agent), what: "the agent's own key" },
    { address: voting, what: "the member's own voting account" },
    ...managers.map((m) => ({ address: m.address, what: `the member's own delegation account (v${m.version})` })),
    { address: getAddress(agentAccount.address), what: "the member's own agent account" },
  ];
}

// ───────────────────────────── the plan ─────────────────────────────

/** A live delegation of the member's own voice: from the graph, or published by this agent and not indexed yet. */
export type OwnCurrent = CurrentDelegation & { delegation: SignedDelegation; tripleId: Hex | null; publishedAt: string | null; expired: boolean; indexed: boolean };

export type PlannedDelegation = {
  to: Address;
  percent: number;
  cap: bigint;
  domainId: Hex;
  /** The delegate's active delegation account, and its live manager link's hash (null while not onboarded). */
  toManager: Address;
  delegateLink: Hex | null;
  unsigned: Delegation;
  /** Signed on an earlier run for exactly this and never published: published now, not signed again. */
  pending: OwnDelegationRecord | null;
};

/** A carried voice whose relays would no longer match the member's delegates once the allocation is in place. */
export type RelayFollowUp = { voice: Hex; voiceOf: Address; from: Address; relayedTo: { to: Address; capPerQuest: string; relay: Hex }[]; wouldSign: { to: Address; capPerQuest: string }[]; wouldRevoke: { relay: Hex; to: Address; capPerQuest: string }[]; cannotRelay?: string };

export type AllocationPlan = {
  allocation: Allocation;
  rows: DelegateRow[];
  current: OwnCurrent[];
  kept: { to: Address; percent: number; current: OwnCurrent }[];
  revoke: OwnCurrent[];
  sign: PlannedDelegation[];
  /** What the agent key may sign for this plan; null when nothing is signed. */
  gate: OwnDelegationContext | null;
  /** The member's shares once it is in place: what a carried voice is passed on at. */
  sharesAfter: DelegateShare[];
  relays: RelayFollowUp[];
};

/** Delegations this agent published that the indexer does not show yet, still live and still accepted by the account. */
async function notIndexedYet(deps: DelegateDeps, state: VoiceState, account: Address, link: Hex, known: ReadonlySet<string>): Promise<OwnCurrent[]> {
  const found: OwnCurrent[] = [];
  for (const r of Object.values(loadOwnDelegations(deps.net.chainId, state.wallet).delegations)) {
    if (r.state !== "published" || known.has(lower(r.hash))) continue;
    const d = fromJson(r.delegation);
    const hash = delegationHash(d);
    const terms = delegationTerms(d, state.ctx.config);
    if (lower(hash) !== lower(r.hash) || !terms || !isAddressEqual(terms.wallet, state.wallet) || !isAddressEqual(d.delegator, account) || lower(d.authority) !== lower(link)) continue;
    const [live, accepted, linkLive] = await Promise.all([isLive(deps.client, hash), accountAccepts(deps.client, d, deps.net.chainId), terms.delegateLink === zeroHash ? true : isLive(deps.client, terms.delegateLink)]);
    if (!live || !accepted || !linkLive) continue;
    found.push({ hash, delegate: getAddress(r.to), domainId: terms.domainId, cap: terms.capPerQuest, delegation: { ...d, hash }, tripleId: r.tripleId ?? null, publishedAt: r.publishedAt ?? null, expired: false, indexed: false });
  }
  return found;
}

/** The rows the profile's editor would hold for `allocation`: one per delegate, every quest, linked to the live delegation it starts from. */
export function allocationRows(allocation: Allocation, current: readonly OwnCurrent[], collectionId: Hex): DelegateRow[] {
  const claimed = new Set<string>();
  return allocation.delegates.map(({ delegate, percent }) => {
    const candidates = current.filter((c) => !c.expired && !claimed.has(lower(c.hash)) && isAddressEqual(c.delegate, delegate) && lower(c.domainId) === lower(collectionId));
    const link = candidates.find((c) => c.cap === capOf(allocation.total, percent)) ?? candidates[0];
    if (link) claimed.add(lower(link.hash));
    return { delegate, percent, domainId: collectionId, ...(link ? { current: link.hash } : {}) };
  });
}

/** A signature made earlier for exactly this delegation (but for its salt), not published, still live and accepted; or null. */
async function pendingFor(deps: DelegateDeps, state: VoiceState, to: Address, unsigned: Delegation): Promise<OwnDelegationRecord | null> {
  for (const r of Object.values(loadOwnDelegations(deps.net.chainId, state.wallet).delegations)) {
    if (r.state !== "signed" || !isAddressEqual(r.to, to)) continue;
    const d = fromJson(r.delegation);
    const same = lower(delegationHash({ ...unsigned, salt: d.salt })) === lower(delegationHash(d)) && lower(delegationHash(d)) === lower(r.hash);
    if (same && (await isLive(deps.client, r.hash)) && (await accountAccepts(deps.client, d, deps.net.chainId))) return r;
  }
  return null;
}

/**
 * What putting `allocation` in place signs and revokes, planned as the profile plans a save, with the
 * profile's refusals: an invalid split, a delegate that is the member's own or the agent's, a voting account
 * with nothing in it, a delegation that would close a loop, a delegate with two live manager links.
 * Reads only; nothing is signed.
 */
export async function planAllocation(deps: DelegateDeps, state: VoiceState, allocation: Allocation): Promise<AllocationPlan> {
  const { config } = state.ctx;
  const refused = await refusedDelegates(state.wallet, state.agent);
  for (const { delegate } of allocation.delegates) {
    const hit = refused.find((r) => isAddressEqual(r.address, delegate));
    if (hit) refuse("delegate_refused", `${delegate} is ${hit.what}: a voice is never delegated there`);
  }

  const fromGraph: OwnCurrent[] = [...state.delegations.map((d) => ({ ...d, expired: false })), ...state.expired.map((d) => ({ ...d, expired: true }))].map((d) => ({ hash: d.hash, delegate: d.delegate, domainId: d.domainId, cap: d.cap, delegation: d.delegation, tripleId: d.tripleId, publishedAt: d.publishedAt, expired: d.expired, indexed: true }));
  const linked = state.active.kind === "linked" ? state.active : null;
  const late = linked ? await notIndexedYet(deps, state, linked.manager.address, linked.delegateLink, new Set(fromGraph.map((c) => lower(c.hash)))) : [];
  const current = [...late, ...fromGraph];

  const rows = allocationRows(allocation, current, config.collectionId);
  const own = planDelegateChanges({ total: allocation.total, rows, current });
  if (own.kind === "invalid") return refuse("bad_allocation", own.reason);

  const sharesAfter = sharesByDelegate(rows);
  const relays = relayFollowUps(state, sharesAfter);
  const revoked = new Set(own.revoke.map((c) => lower(c.hash)));
  const kept = rows.flatMap((r) => {
    const c = r.current ? current.find((x) => lower(x.hash) === lower(r.current!)) : undefined;
    return c && !revoked.has(lower(c.hash)) ? [{ to: getAddress(r.delegate), percent: r.percent, current: c }] : [];
  });
  if (own.sign.length === 0) return { allocation, rows, current, kept, revoke: own.revoke, sign: [], gate: null, sharesAfter, relays };

  // from here a delegation is signed: the member's side must be whole
  if (state.active.kind === "ambiguous") return refuse("manager_ambiguous", "two live manager links name the member's wallet: no delegation account can be picked. In their Quest profile they use \"revoke everything\" on their voting account, then set up again");
  if (!linked) return refuse("not_onboarded", "the member has no live link between their voting account and their delegation account: they set up and fund their voting account in their Quest profile before a delegation is signed");
  if ((await deps.client.getBalance({ address: linked.link.delegator })) === 0n) refuse("voting_account_empty", `the member's voting account ${linked.link.delegator} holds nothing: they set up and fund their voting account in their Quest profile before a delegation is signed`);
  const edges = await delegationEdges(state.ctx);
  for (const { delegate } of own.sign) {
    const cycle = findCycle(edges, { from: state.wallet, to: delegate });
    if (cycle.cycle) refuse("delegation_loop", `this delegation would close a loop: ${cycle.path.join(" → ")}`);
  }

  const sign: PlannedDelegation[] = [];
  for (const { delegate, domainId, cap } of own.sign) {
    const next = await activeManagerOf(state.ctx, delegate);
    if (next.kind === "ambiguous") throw new QuestError("delegate_ambiguous", `${delegate} has two live manager links: they must settle them before the member delegates to them`);
    const delegateLink = next.kind === "linked" ? next.delegateLink : null;
    let unsigned: Delegation;
    try {
      unsigned = buildDelegation({ config, managerLink: linked.link, delegateManager: next.manager.address, delegateLink, domainId, capPerQuest: cap });
    } catch (e: any) {
      return refuse("delegation_not_buildable", `the delegation to ${delegate} cannot be built: ${e?.message ?? e}`);
    }
    const to = getAddress(delegate);
    sign.push({ to, percent: rows.find((r) => isAddressEqual(r.delegate, delegate))!.percent, cap, domainId, toManager: getAddress(next.manager.address), delegateLink, unsigned, pending: await pendingFor(deps, state, to, unsigned) });
  }
  const gate: OwnDelegationContext = {
    account: linked.manager.address,
    wallet: state.wallet,
    config,
    managerLink: linked.delegateLink,
    allowed: sign.map((s) => ({ delegateManager: s.toManager, delegateLink: s.delegateLink ?? zeroHash, cap: s.cap })),
    refused: refused.map((r) => r.address),
  };
  return { allocation, rows, current, kept, revoke: own.revoke, sign, gate, sharesAfter, relays };
}

/** The carried voices the member already relayed whose relays would not match `shares` (what the profile's Save would bring up to date itself). */
export function relayFollowUps(state: VoiceState, shares: readonly DelegateShare[]): RelayFollowUp[] {
  const account = state.active.kind === "ambiguous" ? null : state.active.manager.address;
  return state.voices.flatMap((voice) => {
    const mine = state.relays.filter((r: SignedRelay) => lower(r.parent) === lower(voice.hash));
    if (mine.length === 0 || (account && !isAddressEqual(voice.leaf.delegate, account))) return [];
    const plan = planRelayChanges({ voices: [voice], shares, live: state.relays });
    const skipped = plan.skipped[0];
    if (!skipped && plan.sign.length === 0 && plan.revoke.length === 0) return [];
    return [
      {
        voice: voice.hash,
        voiceOf: voice.owner,
        from: voice.from,
        relayedTo: mine.map((r) => ({ to: r.delegate, capPerQuest: trust(r.cap), relay: r.hash })),
        wouldSign: skipped ? [] : plan.sign.map((s) => ({ to: s.delegate, capPerQuest: trust(s.cap) })),
        wouldRevoke: skipped ? [] : plan.revoke.map((r) => ({ relay: r.hash, to: r.delegate, capPerQuest: trust(r.cap) })),
        ...(skipped ? { cannotRelay: skipped.reason === "loop" ? `it would loop back to ${skipped.delegate}` : `its cap rounds to zero at ${skipped.delegate}'s share` } : {}),
      },
    ];
  });
}

// ───────────────────────────── views ─────────────────────────────

/** What a planned delegation says, decoded from the delegation that would be signed (not from the request). */
export const describeDelegation = (state: VoiceState, p: PlannedDelegation) => {
  const terms = delegationTerms(p.unsigned, state.ctx.config)!;
  return {
    /** The delegate's wallet, and the delegation account of theirs the delegation names. */
    to: p.to,
    toDelegationAccount: p.unsigned.delegate,
    signedFor: p.unsigned.delegator,
    voiceOf: getAddress(terms.wallet),
    share: p.percent,
    /** The most the delegate can deposit with the member's voice on one quest, in TRUST. */
    capPerQuest: trust(terms.capPerQuest),
    domain: domainView(state, terms.domainId),
    expiresAt: null,
    /** False while the delegate has not set up delegation: they can cast the voice once they have. */
    delegateOnboarded: p.delegateLink !== null,
    ...(p.pending ? { alreadySigned: p.pending.hash } : {}),
  };
};

export const describeCurrent = (state: VoiceState, c: OwnCurrent) => ({ delegation: c.hash, to: getAddress(c.delegate), capPerQuest: trust(c.cap), domain: domainView(state, c.domainId), ...(c.expired ? { expired: true } : {}), ...(c.indexed ? {} : { notIndexedYet: true }) });

// ───────────────────────────── doing it ─────────────────────────────

export type RevokedDelegation = { delegation: Hex; to: Address; capPerQuest: string; tx: Hex };
export type SignedOwnDelegation = { to: Address; toDelegationAccount: Address; share: number; capPerQuest: string; delegation: Hex; tripleId: Hex | null; claimOnChain: boolean | null; publishedBy: "quest-publisher"; transactions: { part: string; hash: Hex }[]; signedNow: boolean };
export type AllocationDone = { revoked: RevokedDelegation[]; unpublishAsked: boolean; signed: SignedOwnDelegation[] };

/** Thrown when the publisher did not publish: what was signed stays on record and is published on the next run. */
export class DelegationPublishStopped extends Error {
  constructor(
    public outcome: Exclude<PublisherOutcome, { kind: "published" }>,
    public delegation: SignedDelegation,
    public planned: PlannedDelegation,
  ) {
    super(outcome.kind === "refused" ? outcome.message : outcome.reason);
  }
}

/** Whether the Quest publisher's address answers at all (a plain GET; it only takes POSTs, so any HTTP answer counts). */
export async function publisherAnswers(origin: string, fetchFn: typeof fetch = fetch): Promise<boolean> {
  try {
    await fetchFn(origin + PUBLISH_PATH, { method: "GET", signal: AbortSignal.timeout(15_000) });
    return true;
  } catch {
    return false;
  }
}

const isTermCreatedAbi = parseAbi(["function isTermCreated(bytes32 id) view returns (bool)"]);
/** The unpublish route takes at most this many claims per request. */
const UNPUBLISH_BATCH = 20;

/**
 * Puts a plan in place, in the profile's order: revocations, the publisher asked to withdraw, then each new
 * delegation signed and published. `done` is filled as steps land, so that a stop midway can say what did.
 */
export async function applyAllocation(deps: DelegateDeps, state: VoiceState, plan: AllocationPlan, done: AllocationDone = { revoked: [], unpublishAsked: false, signed: [] }): Promise<AllocationDone> {
  const { net } = deps;
  const { config } = state.ctx;
  if (plan.revoke.length > 0) {
    if (state.active.kind === "ambiguous") return refuse("manager_ambiguous", "two live manager links name the member's wallet");
    const account = state.active.manager.address;
    const ownRevocations = plan.revoke.map((c) => c.hash);
    for (const c of plan.revoke) {
      const { hash: _hash, ...plain } = c.delegation;
      const r = await revokeRelay(deps.client, net, { account, wallet: state.wallet, config, relay: plain, sign: deps.sign, send: deps.send, ownRevocations });
      if (!r.ok) refuse("revoke_failed", `the delegation ${c.hash} to ${c.delegate} was not revoked: ${r.reason}${r.hash ? ` (transaction ${r.hash})` : ""}`);
      const known = loadOwnDelegations(net.chainId, state.wallet).delegations[lower(c.hash)];
      if (known && r.ok) saveOwnDelegation(net.chainId, state.wallet, { ...known, state: "revoked", revokedAt: new Date().toISOString(), revokeTx: r.hash });
      if (r.ok) done.revoked.push({ delegation: c.hash, to: getAddress(c.delegate), capPerQuest: trust(c.cap), tx: r.hash });
    }
    const ids = plan.revoke.flatMap((c) => (c.tripleId ? [c.tripleId] : []));
    for (let i = 0; i < ids.length; i += UNPUBLISH_BATCH) done.unpublishAsked = (await askUnpublish(deps.origin, ids.slice(i, i + UNPUBLISH_BATCH), state.agent, deps.fetchFn)) || done.unpublishAsked;
  }
  for (const p of plan.sign) {
    let signed: SignedDelegation;
    let record: OwnDelegationRecord;
    if (p.pending) {
      const d = fromJson(p.pending.delegation);
      signed = { ...d, hash: delegationHash(d) };
      record = p.pending;
    } else {
      if (!plan.gate) return refuse("delegation_not_allowed", "nothing may be signed for this plan");
      signed = await signOwnDelegation(deps.client, net, p.unsigned, plan.gate, deps.sign);
      const { hash: _hash, ...plain } = signed;
      record = { hash: signed.hash, to: p.to, toManager: p.toManager, capWei: p.cap.toString(), domainId: p.domainId, delegation: toJson(plain), signedAt: new Date().toISOString(), state: "signed" };
      saveOwnDelegation(net.chainId, state.wallet, record);
    }
    const outcome = await askPublisher(deps.origin, { chainId: net.chainId, kind: "delegation", from: state.wallet, to: p.to, delegation: signed }, state.agent, deps.fetchFn);
    if (outcome.kind !== "published") throw new DelegationPublishStopped(outcome, signed, p);
    const claimOnChain = outcome.tripleId ? await deps.client.readContract({ address: config.multivault, abi: isTermCreatedAbi, functionName: "isTermCreated", args: [outcome.tripleId] }).catch(() => null) : null;
    saveOwnDelegation(net.chainId, state.wallet, { ...record, state: "published", publishedAt: new Date().toISOString(), ...(outcome.tripleId ? { tripleId: outcome.tripleId } : {}), publishTxs: outcome.transactions.map((t) => t.hash) });
    done.signed.push({ to: p.to, toDelegationAccount: p.toManager, share: p.percent, capPerQuest: trust(p.cap), delegation: signed.hash, tripleId: outcome.tripleId, claimOnChain, publishedBy: "quest-publisher", transactions: outcome.transactions, signedNow: !p.pending });
  }
  return done;
}
