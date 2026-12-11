/**
 * Everything `quest-delegation`, `quest-voices` and `quest-relay` need to know about a member's vote
 * delegation, read once: their active delegation account and whether the agent key signs for it, the
 * delegations they gave (their delegates and shares), the voices they carry, the relays they signed, and
 * for each carried voice what "pass on to my delegates" would sign and revoke — planned exactly as the
 * Quest profile plans it (`planRelayChanges` at the member's current shares).
 *
 * Plus the memory of what the member was asked: a carried voice is **new** until they answered about it;
 * a no is remembered and asked again only once their delegates changed.
 */
import { formatEther, getAddress, isAddressEqual, type Address, type Hex, type PublicClient } from "viem";
import type { Network } from "./networks.js";
import { activeManagerOf, givenDelegations, graphql, listPublished, liveRelays, publishedContext, readCarriedVoices, type CarriedVoice, type GivenDelegation, type GraphqlRequest, type PublishedContext, type PublishedDelegation, type SignedRelay } from "./quest-published.js";
import { readSignerState, signerBlock, type SignerState } from "./quest-signer.js";
import { currentShares, planRelayChanges, type ActiveManager, type DelegateShare, type RelayChanges } from "./quest-voice.js";
import type { VoiceMemory, VoicesMemory } from "./store.js";

export type QuestReadClient = Pick<PublicClient, "getCode" | "getStorageAt" | "readContract" | "verifyTypedData" | "getBalance" | "getBlock">;

export type VoiceState = {
  ctx: PublishedContext;
  wallet: Address;
  agent: Address;
  /** The member's active delegation account, as their live manager link names it. */
  active: ActiveManager;
  /** Null when two live manager links name the wallet (`active.kind === "ambiguous"`). */
  signer: SignerState | null;
  /** Why the agent key cannot sign a relay or a delegation now; null when it can. */
  block: { code: string; reason: string } | null;
  /** The member's live delegations that have not expired: their delegates. */
  delegations: GivenDelegation[];
  /** Live on chain but past their expiry: no longer a voice, still to revoke when the allocation is replaced. */
  expired: GivenDelegation[];
  shares: DelegateShare[];
  voices: CarriedVoice[];
  unusable: Extract<PublishedDelegation, { usable: false }>[];
  relays: SignedRelay[];
  /** Per carried voice (lowercase hash): the relays passing it on would sign and revoke. */
  plans: Map<string, RelayChanges<SignedRelay>>;
  now: bigint;
};

/** Why the agent cannot relay for the member now: the account-level reasons, then the signer's. */
function blockOf(active: ActiveManager, signer: SignerState | null): VoiceState["block"] {
  if (active.kind === "ambiguous") return { code: "manager_ambiguous", reason: "two live manager links name the member's wallet: no delegation account can be picked. In their Quest profile they use \"revoke everything\" on their voting account, then set up again" };
  if (signer) {
    const b = signerBlock(signer);
    if (b) return b;
  }
  if (active.kind === "default") return { code: "not_onboarded", reason: "the member has no live link between their voting account and their delegation account: they set up delegation in their Quest profile first" };
  return null;
}

export async function readVoiceState(net: Network, client: QuestReadClient, wallet: Address, agent: Address, gql: GraphqlRequest = graphql(net)): Promise<VoiceState> {
  const ctx = await publishedContext(net, client, gql);
  const now = (await client.getBlock({ blockTag: "latest" })).timestamp;
  const [active, carried, published] = await Promise.all([activeManagerOf(ctx, wallet), readCarriedVoices(ctx, client, wallet, now), listPublished(ctx, wallet)]);
  const signer = active.kind === "ambiguous" ? null : await readSignerState(client, { account: active.manager.address, wallet, agent });
  const given = givenDelegations(published, wallet, ctx.config);
  const valid = (d: GivenDelegation) => d.expiresAt === null || now < d.expiresAt;
  const delegations = given.filter(valid);
  const shares = currentShares(delegations);
  const relays = liveRelays(published, wallet, ctx.config);
  const plans = new Map<string, RelayChanges<SignedRelay>>();
  for (const voice of carried.voices) plans.set(voice.hash.toLowerCase(), planRelayChanges({ voices: [voice], shares, live: relays }));
  return { ctx, wallet, agent, active, signer, block: blockOf(active, signer), delegations, expired: given.filter((d) => !valid(d)), shares, voices: carried.voices, unusable: carried.unusable, relays, plans, now };
}

// ───────────────────────────── memory ─────────────────────────────

/** The member's delegates as the memory keeps them: lowercase, sorted. */
export const delegatesKey = (shares: readonly DelegateShare[]): string[] => shares.map((s) => s.delegate.toLowerCase()).sort();
const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * Whether the member still has to be asked about a voice: never answered, or answered no while having
 * other delegates than now (`because: "delegates_changed"`). A voice they said yes to is not asked again.
 */
export function needsAnswer(mem: VoiceMemory | undefined, delegatesNow: readonly string[]): { ask: boolean; because?: "delegates_changed" } {
  if (!mem?.answer) return { ask: true };
  if (mem.answer === "declined" && !sameList(mem.delegatesAtAnswer ?? [], delegatesNow)) return { ask: true, because: "delegates_changed" };
  return { ask: false };
}

/** The memory with every carried voice it had not seen yet. Returns the same object when nothing is new. */
export function rememberSeen(memory: VoicesMemory, voices: readonly Pick<CarriedVoice, "hash" | "owner" | "from">[], at: string): VoicesMemory {
  const next: VoicesMemory = { ...memory, voices: { ...memory.voices }, lastCheckedAt: at };
  for (const v of voices) {
    const key = v.hash.toLowerCase();
    if (!next.voices[key]) next.voices[key] = { owner: v.owner, from: v.from, firstSeenAt: at };
  }
  return next;
}

/** The memory with the member's answer about one voice, and the delegates they had when they gave it. */
export function rememberAnswer(memory: VoicesMemory, voice: Pick<CarriedVoice, "hash" | "owner" | "from">, answer: "relayed" | "declined", delegatesNow: readonly string[], at: string): VoicesMemory {
  const key = voice.hash.toLowerCase();
  const before = memory.voices[key] ?? { owner: voice.owner, from: voice.from, firstSeenAt: at };
  const { declinedAt: _d, relayedAt: _r, ...kept } = before;
  return { ...memory, voices: { ...memory.voices, [key]: { ...kept, answer, answeredAt: at, ...(answer === "declined" ? { declinedAt: at } : { relayedAt: at }), delegatesAtAnswer: [...delegatesNow] } } };
}

// ───────────────────────────── views (the commands' JSON) ─────────────────────────────

const trust = (wei: bigint) => formatEther(wei);
const iso = (t: bigint | null) => (t === null ? null : new Date(Number(t) * 1000).toISOString());
/** The collection is "every quest"; anything else is one quest's atom. */
export const domainView = (state: Pick<VoiceState, "ctx">, domainId: Hex) => (domainId.toLowerCase() === state.ctx.config.collectionId.toLowerCase() ? "every quest" : { quest: domainId });

export const delegatesView = (state: VoiceState) =>
  state.shares.map((s) => {
    const mine = state.delegations.filter((d) => isAddressEqual(d.delegate, s.delegate));
    return {
      wallet: getAddress(s.delegate),
      /** Percent of the member's own total per quest: a carried voice is passed on at the same split. */
      share: s.percent,
      capPerQuest: trust(mine.reduce((sum, d) => sum + d.cap, 0n)),
      since: mine.map((d) => d.publishedAt).sort()[0] ?? null,
      delegations: mine.map((d) => ({ hash: d.hash, domain: domainView(state, d.domainId), capPerQuest: trust(d.cap), expiresAt: iso(d.expiresAt) })),
    };
  });

export type VoiceView = ReturnType<typeof voiceView>;

export function voiceView(state: VoiceState, voice: CarriedVoice, memory: VoicesMemory) {
  const key = voice.hash.toLowerCase();
  const plan = state.plans.get(key)!;
  const mine = state.relays.filter((r) => r.parent.toLowerCase() === key);
  const skipped = plan.skipped[0];
  const account = state.active.kind === "ambiguous" ? null : state.active.manager.address;
  const otherAccount = account !== null && !isAddressEqual(voice.leaf.delegate, account);
  /** Why the voice cannot be relayed whatever the signer state: the app's own rules. */
  const cannot = otherAccount
    ? { reason: "other_account", detail: `it was delegated to ${voice.leaf.delegate}, an earlier delegation account of the member, not the active one ${account}` }
    : state.shares.length === 0
      ? { reason: "no_delegates", detail: "the member has no delegate to relay to: they first choose delegates in their Quest profile, or name them to the agent (quest-delegate)" }
      : skipped?.reason === "loop"
        ? { reason: "loop", delegate: skipped.delegate, detail: `it would loop back to ${skipped.delegate}, who is its owner or already in its chain` }
        : skipped?.reason === "zero-cap"
          ? { reason: "zero_cap", delegate: skipped.delegate, detail: `its cap rounds to zero at ${skipped.delegate}'s share` }
          : null;
  const upToDate = !cannot && plan.sign.length === 0 && plan.revoke.length === 0;
  const relayState = mine.length === 0 ? "none" : upToDate ? "done" : "partial";
  const mem = memory.voices[key];
  const pending = needsAnswer(mem, delegatesKey(state.shares));
  return {
    hash: voice.hash,
    /** The wallet whose voice it is. */
    owner: voice.owner,
    /** The wallet that handed it to the member: the owner, or a carrier that relayed it. */
    from: voice.from,
    kind: voice.kind,
    since: voice.publishedAt || null,
    domain: domainView(state, voice.domainId),
    /** The most one vote with this voice deposits on a quest, in TRUST: the lowest cap of its chain. */
    capPerQuest: trust(voice.cap),
    expiresAt: iso(voice.expiresAt),
    /** What the owner's voting account holds now, in TRUST: votes with this voice are paid from it. */
    ownerBudget: trust(voice.budget),
    /** Not answered yet (or answered no before the member's delegates changed), and not already passed on in full. */
    isNew: pending.ask && relayState !== "done",
    ...(pending.because ? { askedAgainBecause: pending.because } : {}),
    answer: mem?.answer ?? null,
    ...(mem?.declinedAt ? { declinedAt: mem.declinedAt } : {}),
    ...(mem?.relayedAt ? { relayedAt: mem.relayedAt } : {}),
    firstSeenAt: mem?.firstSeenAt ?? null,
    relayState,
    relayedTo: mine.map((r) => ({ to: r.delegate, capPerQuest: trust(r.cap), relay: r.hash, since: r.publishedAt || null })),
    canRelay: !cannot,
    ...(cannot ? { cannotRelay: cannot } : {}),
    /** What `quest-relay --voice <hash>` would sign and revoke now. */
    wouldSign: cannot ? [] : plan.sign.map((s) => ({ to: s.delegate, capPerQuest: trust(s.cap) })),
    wouldRevoke: cannot ? [] : plan.revoke.map((r) => ({ relay: r.hash, to: r.delegate, capPerQuest: trust(r.cap) })),
  };
}

export const signerView = (state: VoiceState) => {
  const s = state.signer;
  return {
    delegationAccount: s?.address ?? null,
    agentIsSigner: s?.agentIsSigner ?? false,
    /** The agent key can sign a relay for the member right now. */
    canSign: state.block === null,
    ...(state.block ? { blockedBy: state.block.code, reason: state.block.reason } : {}),
  };
};
