/**
 * Passing a carried voice on to the member's delegates, as "Pass on to my delegates" does in the Quest
 * profile (Quest app: `apps/web/src/delegation/use-my-delegations.ts`, `passOn` / `applyRelays` /
 * `signAndPublish`): the outdated relays of that voice are revoked, then one relay per delegate is built
 * (`buildRelay`: the carried delegation's hash as authority, its domain, its cap × the delegate's share),
 * signed by the agent key for the member's delegation account, checked against the account (ERC-1271), and
 * handed to the Quest publisher, which pins it and creates the claim `(relay, delegates to, delegate)`.
 *
 * A relay that was signed but could not be published is kept (`quest-relays.json`) and published on the
 * next run instead of being signed again.
 */
import { formatEther, getAddress, isAddressEqual, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import { delegationHash, fromJson, toJson, type Delegation } from "./delegation.js";
import type { Network } from "./networks.js";
import { activeManagerOf, type CarriedVoice, type SignedRelay } from "./quest-published.js";
import { askPublisher, askUnpublish, revokeRelay, signRelay, type AgentSend, type AgentSign, type PublisherOutcome } from "./quest-signer.js";
import { domainView, type VoiceState } from "./quest-state.js";
import { accountAccepts, buildRelay, encodeManagerPublication, type RelayToSign, type SignedDelegation } from "./quest-voice.js";
import { QuestError } from "./quest.js";
import { loadRelays, saveRelay, type RelayRecord } from "./store.js";

export type RelayDeps = {
  net: Network;
  client: Pick<PublicClient, "readContract" | "call" | "getCode">;
  sign: AgentSign;
  send: AgentSend;
  /** Scheme and host of the member's Quest: where the publisher answers. */
  origin: string;
  fetchFn?: typeof fetch;
};

const trust = (wei: bigint) => formatEther(wei);
const isTermCreatedAbi = parseAbi(["function isTermCreated(bytes32 id) view returns (bool)"]);

/** One relay to sign, with everything the member should be able to read before saying yes. */
export type PlannedRelay = { voice: CarriedVoice; item: RelayToSign; toManager: Address; delegateLink: Hex | null; unsigned: Delegation };

/** The relay `item` asks for, built as the app builds it: to the delegate's active delegation account, naming its live manager link. */
export async function planRelay(state: VoiceState, voice: CarriedVoice, item: RelayToSign): Promise<PlannedRelay> {
  if (state.active.kind === "ambiguous") throw new QuestError("manager_ambiguous", "two live manager links name the member's wallet");
  const next = await activeManagerOf(state.ctx, item.delegate);
  if (next.kind === "ambiguous") throw new QuestError("delegate_ambiguous", `${item.delegate} has two live manager links: they must settle them before a voice is relayed to them`);
  const delegateLink = next.kind === "linked" ? next.delegateLink : null;
  let unsigned: Delegation;
  try {
    unsigned = buildRelay({ config: state.ctx.config, parent: voice.leaf, carrierManager: state.active.manager.address, nextManager: next.manager.address, delegateLink, domainId: item.domainId, capPerQuest: item.cap });
  } catch (e: any) {
    throw new QuestError("relay_not_buildable", `the relay of ${voice.hash} to ${item.delegate} cannot be built: ${e?.message ?? e}`);
  }
  return { voice, item, toManager: next.manager.address, delegateLink, unsigned };
}

/** What a planned relay says, decoded from the delegation that would be signed (not from the request). */
export const describeRelay = (state: VoiceState, p: PlannedRelay) => ({
  /** Whose voice is passed on, and who handed it to the member. */
  voiceOf: p.voice.owner,
  receivedFrom: p.voice.from,
  voice: p.voice.hash,
  /** The delegate's wallet, and the delegation account of theirs the relay names. */
  to: getAddress(p.item.delegate),
  toDelegationAccount: p.unsigned.delegate,
  signedFor: p.unsigned.delegator,
  /** The most the delegate can deposit with this voice on one quest, in TRUST. */
  capPerQuest: trust(p.item.cap),
  domain: domainView(state, p.item.domainId),
  /** The relay has no expiry of its own: it lasts as long as the voice it stands on. */
  expiresAt: p.voice.expiresAt === null ? null : new Date(Number(p.voice.expiresAt) * 1000).toISOString(),
  /** False while the delegate has not set up delegation: they can cast the voice once they have. */
  delegateOnboarded: p.delegateLink !== null,
});

/** A relay signed earlier for exactly this plan and still accepted by the account, or null. */
async function pendingFor(deps: RelayDeps, state: VoiceState, p: PlannedRelay): Promise<RelayRecord | null> {
  for (const r of Object.values(loadRelays(deps.net.chainId, state.wallet).relays)) {
    if (r.state !== "signed" || r.voice.toLowerCase() !== p.voice.hash.toLowerCase() || !isAddressEqual(r.to, p.item.delegate)) continue;
    const d = fromJson(r.delegation);
    // the same relay but for its salt: same account, same delegate account, same parent, same terms
    const same = delegationHash({ ...p.unsigned, salt: d.salt }).toLowerCase() === delegationHash(d).toLowerCase() && delegationHash(d).toLowerCase() === r.hash.toLowerCase();
    if (same && (await accountAccepts(deps.client, d, deps.net.chainId))) return r;
  }
  return null;
}

export type RelayResult = { voice: Hex; voiceOf: Address; to: Address; capPerQuest: string; relay: Hex; tripleId: Hex | null; claimOnChain: boolean | null; publishedBy: "quest-publisher"; transactions: { part: string; hash: Hex }[]; signedNow: boolean };
export type RevokeResult = { relay: Hex; to: Address; capPerQuest: string; tx: Hex; unpublishAsked: boolean };

/** Thrown when the publisher did not publish: what was signed stays on record and is published on the next run. */
export class PublishStopped extends Error {
  constructor(
    public outcome: Exclude<PublisherOutcome, { kind: "published" }>,
    public relay: SignedDelegation,
    public planned: PlannedRelay,
  ) {
    super(outcome.kind === "refused" ? outcome.message : outcome.reason);
  }
}

/** Signs (or takes the pending signature of) one planned relay, publishes it through the Quest publisher, records it. */
export async function signAndPublish(deps: RelayDeps, state: VoiceState, p: PlannedRelay): Promise<RelayResult> {
  const { net } = deps;
  const pending = await pendingFor(deps, state, p);
  let signed: SignedDelegation;
  let record: RelayRecord;
  if (pending) {
    const d = fromJson(pending.delegation);
    signed = { ...d, hash: delegationHash(d) };
    record = pending;
  } else {
    signed = await signRelay(deps.client, net, p.unsigned, deps.sign);
    const { hash: _hash, ...plain } = signed;
    record = { hash: signed.hash, voice: p.voice.hash, owner: p.voice.owner, to: getAddress(p.item.delegate), toManager: p.toManager, capWei: p.item.cap.toString(), domainId: p.item.domainId, delegation: toJson(plain), signedAt: new Date().toISOString(), state: "signed" };
    saveRelay(net.chainId, state.wallet, record);
  }
  const outcome = await askPublisher(deps.origin, { chainId: net.chainId, kind: "relay", from: state.wallet, to: getAddress(p.item.delegate), delegation: signed }, state.agent, deps.fetchFn);
  if (outcome.kind !== "published") throw new PublishStopped(outcome, signed, p);
  const claimOnChain = outcome.tripleId ? await deps.client.readContract({ address: state.ctx.config.multivault, abi: isTermCreatedAbi, functionName: "isTermCreated", args: [outcome.tripleId] }).catch(() => null) : null;
  saveRelay(net.chainId, state.wallet, { ...record, state: "published", publishedAt: new Date().toISOString(), ...(outcome.tripleId ? { tripleId: outcome.tripleId } : {}), publishTxs: outcome.transactions.map((t) => t.hash) });
  return { voice: p.voice.hash, voiceOf: p.voice.owner, to: getAddress(p.item.delegate), capPerQuest: trust(p.item.cap), relay: signed.hash, tripleId: outcome.tripleId, claimOnChain, publishedBy: "quest-publisher", transactions: outcome.transactions, signedNow: !pending };
}

/** Revokes one live relay of the member's delegation account (a user operation signed and sent by the agent key), then asks the publisher to withdraw from its claim. */
export async function revokeOne(deps: RelayDeps, state: VoiceState, relay: SignedRelay): Promise<RevokeResult> {
  if (state.active.kind === "ambiguous") throw new QuestError("manager_ambiguous", "two live manager links name the member's wallet");
  const { hash: _hash, ...plain } = relay.relay;
  const r = await revokeRelay(deps.client, deps.net, { account: state.active.manager.address, wallet: state.wallet, config: state.ctx.config, relay: plain, sign: deps.sign, send: deps.send });
  if (!r.ok) throw new QuestError("revoke_failed", `the relay ${relay.hash} was not revoked: ${r.reason}${r.hash ? ` (transaction ${r.hash})` : ""}`);
  const known = loadRelays(deps.net.chainId, state.wallet).relays[relay.hash.toLowerCase()];
  if (known) saveRelay(deps.net.chainId, state.wallet, { ...known, state: "revoked", revokedAt: new Date().toISOString(), revokeTx: r.hash });
  const unpublishAsked = await askUnpublish(deps.origin, [relay.tripleId], state.agent, deps.fetchFn);
  return { relay: relay.hash, to: relay.delegate, capPerQuest: trust(relay.cap), tx: r.hash, unpublishAsked };
}

/** The Thing and the claim a relay is published as, for when the Quest publisher cannot do it. */
export const publicationOf = (state: VoiceState, chainId: number, p: PlannedRelay, signed: SignedDelegation) => ({
  thing: encodeManagerPublication({ chainId, kind: "relay", from: state.wallet, to: getAddress(p.item.delegate), delegation: signed }),
  claim: { subject: "the atom of the pinned thing (its ipfs:// URI)", predicate: { label: "delegates to", termId: state.ctx.predicateId }, object: { account: getAddress(p.item.delegate), atomData: "the checksummed address, as text" } },
  mustBeCreatedBy: state.wallet,
});
