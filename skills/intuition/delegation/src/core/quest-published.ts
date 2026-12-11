/**
 * Reading the Quest delegations and relays published on the Intuition graph: the voices a wallet carries,
 * the delegations it gave, the relays it signed. A port of the Quest app's
 * `packages/core/src/delegation/published-delegations.ts` (the readers "through the delegation account",
 * payload version 2) and `carried-voices.ts`; the source function is named above each part.
 *
 * A delegation or relay is published as a pinned Thing whose description is the payload
 * (`encodeManagerPublication`), linked to the delegate's **wallet** by the triple
 * `(delegation, delegates to, account)`; a manager link as `(wallet, has delegation manager, link)`.
 * Nothing published is trusted before it is checked: published by the wallet that signs it or by the Quest
 * publisher still holding a position, the accounts genuinely the wallets' own, the signature accepted by
 * the delegator account, the whole chain rebuilt from its published parents and verified on chain.
 *
 * Read-only: GraphQL queries and `eth_call`s.
 */
import { getAddress, isAddress, isAddressEqual, isHex, parseAbi, size, stringToHex, type Address, type Hex, type PublicClient } from "viem";
import { graphqlUrl, type Network } from "./networks.js";
import {
  activeManager,
  chainCap,
  checkManagerPublication,
  decodeManagerPublication,
  delegationTerms,
  expiryOf,
  isLive,
  questConfig,
  verifyManagerChain,
  type ActiveManager,
  type ChainFault,
  type DelegationEdge,
  type LiveRelay,
  type ManagerLinkReader,
  type ManagerPublication,
  type ManagerPublicationFault,
  type PublicationKind,
  type QuestConfig,
  type RelayableVoice,
  type SignedDelegation,
} from "./quest-voice.js";
import { QuestError } from "./quest.js";

export type GraphqlRequest = (query: string, variables: Record<string, unknown>) => Promise<unknown>;

/** The indexer of the session network (read-only; `INTUITION_GRAPHQL_URL` overrides it in tests). */
export function graphql(net: Network): GraphqlRequest {
  return async (query, variables) => {
    const res = await fetch(graphqlUrl(net), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`Intuition GraphQL HTTP ${res.status}`);
    const json = (await res.json()) as { data?: unknown; errors?: { message: string }[] };
    if (json.errors?.length) throw new Error(`Intuition GraphQL: ${json.errors.map((e) => e.message).join("; ")}`);
    return json.data;
  };
}

/** What every read here needs: the indexer, chain reads, the chain's deployment and the predicate. */
export type PublishedContext = {
  gql: GraphqlRequest;
  client: Pick<PublicClient, "getCode" | "readContract" | "verifyTypedData">;
  config: QuestConfig;
  /** The `delegates to` predicate's term id (`resolveDelegatesTo`). */
  predicateId: Hex;
};

// Quest: publication.ts (`DELEGATES_TO_LABEL`, `resolveDelegatesTo`), intuition/queries.ts (`GET_ATOMS_BY_LABEL`).
export const DELEGATES_TO_LABEL = "delegates to";

const ATOMS_BY_LABEL = /* GraphQL */ `
  query GetAtomsByLabel($label: String!, $limit: Int = 10) {
    atoms(
      where: { label: { _eq: $label } }
      order_by: [{ as_predicate_triples_aggregate: { count: desc } }, { as_object_triples_aggregate: { count: desc } }]
      limit: $limit
    ) {
      term_id
      type
    }
  }
`;

/** The `delegates to` predicate, resolved by label as the app does: a structured atom, most used first; null when there is none. */
export async function resolveDelegatesTo(gql: GraphqlRequest): Promise<Hex | null> {
  const data = (await gql(ATOMS_BY_LABEL, { label: DELEGATES_TO_LABEL, limit: 10 })) as { atoms?: { term_id?: unknown; type?: unknown }[] };
  const atom = (data.atoms ?? []).find((a) => typeof a.term_id === "string" && isHex(a.term_id) && size(a.term_id) === 32 && a.type !== "TextObject");
  return atom ? (atom.term_id as Hex) : null;
}

/** The read context of the session network; refuses where Quest is not deployed or the predicate does not exist. */
export async function publishedContext(net: Network, client: PublishedContext["client"], gql: GraphqlRequest = graphql(net)): Promise<PublishedContext> {
  const config = questConfig(net);
  const predicateId = await resolveDelegatesTo(gql);
  if (!predicateId) throw new QuestError("predicate_missing", `no "${DELEGATES_TO_LABEL}" predicate on ${net.name}: delegations cannot be read or published there yet`);
  return { gql, client, config, predicateId };
}

// ───────────────────────────── rows ─────────────────────────────
// Quest: published-delegations.ts (`PUBLISHED_DELEGATIONS`, `readAllPages`, `readRows`, `readManagerRows`, `managerRowFault`).

const PAGE_SIZE = 250;
/** Links walked up from a relay before giving up on its parent. */
const MAX_CHAIN_LENGTH = 8;
const NO_PUBLISHER = "0x0000000000000000000000000000000000000000";

const PUBLISHED_DELEGATIONS = /* GraphQL */ `
  query QuestDelegations($where: triples_bool_exp!, $limit: Int!, $offset: Int!, $publisher: String!) {
    triples(where: $where, order_by: [{ created_at: desc }, { term_id: asc }], limit: $limit, offset: $offset) {
      term_id
      created_at
      creator_id
      positions(where: { account_id: { _eq: $publisher }, shares: { _gt: "0" } }, limit: 1) {
        shares
      }
      subject {
        value {
          thing {
            description
          }
        }
      }
      object {
        data
      }
    }
  }
`;

const MANAGER_LINKS = /* GraphQL */ `
  query QuestManagerLinks($where: triples_bool_exp!, $limit: Int!, $offset: Int!, $publisher: String!) {
    triples(where: $where, order_by: [{ created_at: desc }, { term_id: asc }], limit: $limit, offset: $offset) {
      term_id
      created_at
      creator_id
      positions(where: { account_id: { _eq: $publisher }, shares: { _gt: "0" } }, limit: 1) {
        shares
      }
      object {
        value {
          thing {
            description
          }
        }
      }
    }
  }
`;

type RawTriple = { term_id: string; created_at: string; creator_id: string; positions: unknown[]; description: string | null; objectData: string | null };

/** One indexer row, shape-checked; a malformed row is dropped (the app's schema would reject the whole page: junk must not hide the rest here). */
function rawTriple(t: any): RawTriple | null {
  if (!t || typeof t !== "object" || typeof t.term_id !== "string" || !isHex(t.term_id) || size(t.term_id as Hex) !== 32) return null;
  if (typeof t.creator_id !== "string" || !isAddress(t.creator_id, { strict: false })) return null;
  const thingOf = (side: any) => (typeof side?.value?.thing?.description === "string" ? (side.value.thing.description as string) : null);
  return {
    term_id: t.term_id,
    created_at: typeof t.created_at === "string" ? t.created_at : "",
    creator_id: t.creator_id,
    positions: Array.isArray(t.positions) ? t.positions : [],
    description: thingOf(t.subject) ?? thingOf(t.object),
    objectData: typeof t.object?.data === "string" ? t.object.data : null,
  };
}

/** Every row a query matches, page after page until a short one, each row once (publishing is open: a bound would let junk hide real rows). */
async function readAllPages(gql: GraphqlRequest, query: string, variables: Record<string, unknown>): Promise<RawTriple[]> {
  const rows = new Map<string, RawTriple>();
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const data = (await gql(query, { ...variables, limit: PAGE_SIZE, offset })) as { triples?: unknown[] };
    const page = Array.isArray(data?.triples) ? data.triples : [];
    for (const t of page) {
      const row = rawTriple(t);
      if (row && !rows.has(row.term_id)) rows.set(row.term_id, row);
    }
    if (page.length < PAGE_SIZE) return [...rows.values()];
  }
}

type Row = {
  tripleId: Hex;
  publishedAt: string;
  /** The account that created the triple. */
  publisher: Address;
  /** The Quest publisher holds a position on the triple. */
  publisherHolds: boolean;
  /** The triple's object, when it is an account: the delegate's wallet. */
  delegate: Address | null;
  publication: ManagerPublication | null;
};

const publisherOf = (ctx: PublishedContext) => (ctx.config.publisher ? getAddress(ctx.config.publisher) : NO_PUBLISHER);
const isPublisher = (ctx: PublishedContext, wallet: Address) => !!ctx.config.publisher && getAddress(ctx.config.publisher) === wallet;

async function readRows(ctx: PublishedContext, filter: Record<string, unknown>): Promise<Row[]> {
  const where = { predicate_id: { _eq: ctx.predicateId }, ...filter };
  const triples = await readAllPages(ctx.gql, PUBLISHED_DELEGATIONS, { where, publisher: publisherOf(ctx) });
  return triples.map((t) => ({
    tripleId: t.term_id as Hex,
    publishedAt: t.created_at,
    publisher: getAddress(t.creator_id),
    publisherHolds: t.positions.length > 0,
    delegate: t.objectData && isAddress(t.objectData, { strict: false }) ? getAddress(t.objectData) : null,
    publication: decodeManagerPublication(t.description),
  }));
}

export type PublicationFault =
  /** The indexer has no parsable version-2 payload for the delegation atom (yet). */
  | { kind: "unreadable" }
  | { kind: "other-chain"; chainId: number }
  /** The payload's `to` is not the account the triple points at. */
  | { kind: "delegate-mismatch"; delegate: Address }
  /** Someone other than the signing wallet or the Quest publisher published it. */
  | { kind: "not-published-by-signer"; publisher: Address; signer: Address | null }
  /** The Quest publisher published it, then withdrew its position: it no longer stands behind it. */
  | { kind: "withdrawn" }
  /** A delegation whose owner's manager link, or a relay whose parent, is not published. */
  | { kind: "parent-missing" }
  | { kind: "chain"; fault: ChainFault }
  | { kind: "publication"; fault: ManagerPublicationFault };

/** A row's first fault from its payload and publisher alone, before any chain read. */
function rowFault(ctx: PublishedContext, row: Row): PublicationFault | null {
  const p = row.publication;
  if (!p) return { kind: "unreadable" };
  if (p.chainId !== ctx.config.chainId) return { kind: "other-chain", chainId: p.chainId };
  if (!row.delegate || p.to !== row.delegate) return { kind: "delegate-mismatch", delegate: p.to };
  if (p.from === row.publisher) return null;
  if (isPublisher(ctx, row.publisher)) return row.publisherHolds ? null : { kind: "withdrawn" };
  return { kind: "not-published-by-signer", publisher: row.publisher, signer: p.from };
}

/** Account atom ids already asked for, per read context: `calculateAtomId` is a pure function of the vault and the data. */
const atomIdsByContext = new WeakMap<PublishedContext, Map<Address, Promise<Hex>>>();
const calculateAtomIdAbi = parseAbi(["function calculateAtomId(bytes data) pure returns (bytes32)"]);

/** The account atom's term id: its data is the checksummed address. */
function accountAtomId(ctx: PublishedContext, wallet: Address): Promise<Hex> {
  const atomIds = atomIdsByContext.get(ctx) ?? new Map<Address, Promise<Hex>>();
  atomIdsByContext.set(ctx, atomIds);
  const key = getAddress(wallet);
  const known = atomIds.get(key);
  if (known) return known;
  const read = ctx.client.readContract({ address: ctx.config.multivault, abi: calculateAtomIdAbi, functionName: "calculateAtomId", args: [stringToHex(key)] });
  atomIds.set(key, read);
  read.catch(() => atomIds.delete(key));
  return read;
}

// ───────────────────────────── manager links ─────────────────────────────
// Quest: published-delegations.ts (`managerLinksPublished`, `managerLinkReader`).

/** The manager links published for `wallet`, newest first: objects of `(wallet, has delegation manager, L)`, published by it or by the Quest publisher holding a position, and passing `checkManagerPublication`. */
async function managerLinksPublished(ctx: PublishedContext, wallet: Address): Promise<ManagerPublication[]> {
  if (!ctx.config.hasDelegationManagerId) return [];
  const owner = getAddress(wallet);
  const where = { predicate_id: { _eq: ctx.config.hasDelegationManagerId }, subject_id: { _eq: await accountAtomId(ctx, owner) } };
  const triples = await readAllPages(ctx.gql, MANAGER_LINKS, { where, publisher: publisherOf(ctx) });
  const candidates = triples.flatMap((t) => {
    const p = decodeManagerPublication(t.description);
    if (p?.kind !== "manager-link" || p.from !== owner || p.chainId !== ctx.config.chainId) return [];
    const creator = getAddress(t.creator_id);
    return creator === owner || (isPublisher(ctx, creator) && t.positions.length > 0) ? [p] : [];
  });
  const checked = await Promise.all(candidates.map((p) => checkManagerPublication(ctx.client, ctx.config, p)));
  return candidates.filter((_, i) => checked[i]!.ok);
}

/** The reader `activeManager` takes: the manager links published for a wallet. */
export function managerLinkReader(ctx: PublishedContext): ManagerLinkReader {
  return { managerLinksOf: async (wallet) => (await managerLinksPublished(ctx, wallet)).map((p) => p.delegation) };
}

/** The wallet's active delegation account, from its published manager links. */
export const activeManagerOf = (ctx: PublishedContext, wallet: Address): Promise<ActiveManager> => activeManager({ config: ctx.config, client: ctx.client, links: managerLinkReader(ctx) }, wallet);

// ───────────────────────────── chains ─────────────────────────────
// Quest: published-delegations.ts (`trustedPublication`, `managerChainOf`, `checkPublicationThroughManager`, `assessThroughManager`).

async function trustedPublication(ctx: PublishedContext, row: Row): Promise<ManagerPublication | null> {
  if (rowFault(ctx, row) || !row.publication) return null;
  return (await checkManagerPublication(ctx.client, ctx.config, row.publication)).ok ? row.publication : null;
}

/** The chain of a delegation or relay, leaf to root, from its parents' publications; null when a parent is missing. */
async function managerChainOf(ctx: PublishedContext, leaf: ManagerPublication): Promise<{ chain: SignedDelegation[]; wallets: Address[] } | null> {
  const chain = [leaf.delegation];
  const delegates = [leaf.to];
  let link = leaf;
  while (link.kind !== "manager-link") {
    if (chain.length >= MAX_CHAIN_LENGTH) return null;
    const authority = link.delegation.authority.toLowerCase();
    const isParent = (p: ManagerPublication | null) => !!p && p.delegation.hash.toLowerCase() === authority;
    let parent: ManagerPublication | null = null;
    if (link.kind === "delegation") {
      // a delegation stands on its owner's manager link, published under `has delegation manager`
      parent = (await managerLinksPublished(ctx, link.from)).find(isParent) ?? null;
    } else {
      const candidates = (await readRows(ctx, { object_id: { _eq: await accountAtomId(ctx, link.from) } })).filter((r) => r.publication?.kind !== "manager-link" && isParent(r.publication));
      for (const candidate of candidates) {
        parent = await trustedPublication(ctx, candidate);
        if (parent) break;
      }
    }
    if (!parent) return null;
    chain.push(parent.delegation);
    if (parent.kind !== "manager-link") delegates.push(parent.to);
    link = parent;
  }
  // root to leaf: the owner (the manager link's wallet), then each link's delegate
  return { chain, wallets: [link.from, ...delegates.reverse()] };
}

type Published = { tripleId: Hex; publishedAt: string };

export type PublishedDelegation =
  | (Published & {
      usable: true;
      kind: Exclude<PublicationKind, "manager-link">;
      /** The wallet that hands the voice on: the owner of a delegation, the carrier of a relay. */
      from: Address;
      /** The delegate's wallet, the triple's object. */
      delegate: Address;
      /** The delegate's delegation account the delegation names: the redeemer. */
      delegateManager: Address;
      /** The wallet whose voice it is. */
      owner: Address;
      /** Leaf to root, the owner's manager link last. */
      chain: SignedDelegation[];
      /** Every wallet of the chain, root to leaf: the owner, then each link's delegate. */
      wallets: Address[];
    })
  | (Published & { usable: false; delegate: Address | null; fault: PublicationFault });

/** A row's verdict: its own faults, then the publication checked, its chain rebuilt and verified on chain. */
async function assess(ctx: PublishedContext, row: Row): Promise<PublishedDelegation> {
  const base: Published = { tripleId: row.tripleId, publishedAt: row.publishedAt };
  const no = (fault: PublicationFault): PublishedDelegation => ({ ...base, usable: false, delegate: row.delegate, fault });
  const fault = rowFault(ctx, row);
  const p = row.publication;
  if (fault || !p) return no(fault ?? { kind: "unreadable" });
  const check = await checkManagerPublication(ctx.client, ctx.config, p);
  if (!check.ok) return no({ kind: "publication", fault: check.fault });
  const rebuilt = await managerChainOf(ctx, p);
  if (!rebuilt) return no({ kind: "parent-missing" });
  const verdict = await verifyManagerChain(ctx.client, rebuilt.chain, { redeemer: p.delegation.delegate, config: ctx.config });
  if (!verdict.ok) return no({ kind: "chain", fault: verdict.fault });
  return { ...base, usable: true, kind: p.kind === "relay" ? "relay" : "delegation", from: p.from, delegate: p.to, delegateManager: getAddress(p.delegation.delegate), owner: verdict.owner, ...rebuilt };
}

const isManagerLinkRow = (r: Row) => r.publication?.kind === "manager-link";

/** Every delegation and relay published to `wallet`, each checked and its chain verified; unusable ones come back with their fault. Newest first. (Quest: `findCarriedThroughManager`.) */
export async function findCarried(ctx: PublishedContext, wallet: Address): Promise<PublishedDelegation[]> {
  const rows = await readRows(ctx, { object_id: { _eq: await accountAtomId(ctx, wallet) } });
  return Promise.all(rows.filter((r) => !isManagerLinkRow(r)).map((r) => assess(ctx, r)));
}

/** What `wallet` signed, delegations and relays, newest first: its own publications and the Quest publisher's whose payload names it as `from`. (Quest: `listPublishedThroughManager`.) */
export async function listPublished(ctx: PublishedContext, wallet: Address): Promise<PublishedDelegation[]> {
  const signer = getAddress(wallet);
  const byPublisher = ctx.config.publisher
    ? // the address, without 0x and in any case, appears as `from`
      [{ creator_id: { _eq: getAddress(ctx.config.publisher) }, subject: { value: { thing: { description: { _ilike: `%${signer.slice(2)}%` } } } } }]
    : [];
  const rows = await readRows(ctx, { _or: [{ creator_id: { _eq: signer } }, ...byPublisher] });
  return Promise.all(rows.filter((r) => r.publication?.from === signer && !isManagerLinkRow(r)).map((r) => assess(ctx, r)));
}

/**
 * The graph the cycle check walks, wallet to wallet: one edge per live publication, from the wallet that
 * hands a voice on (the owner of a delegation, the carrier of a relay) to the delegate. Readable, for this
 * chain, published by its signer or the Quest publisher, passing `checkManagerPublication`, not disabled;
 * chains are not rebuilt. Reads every publication. (Quest: `delegationLinksThroughManager`, `delegationEdgesThroughManager`.)
 */
export async function delegationEdges(ctx: PublishedContext): Promise<DelegationEdge[]> {
  const rows = (await readRows(ctx, {})).filter((r) => !isManagerLinkRow(r));
  const trusted = (await Promise.all(rows.map((r) => trustedPublication(ctx, r)))).filter((p): p is ManagerPublication => p !== null);
  const live = await Promise.all(trusted.map((p) => isLive(ctx.client, p.delegation.hash)));
  return trusted.filter((_, i) => live[i]).map((p) => ({ from: p.from, to: p.to }));
}

// ───────────────────────────── voices carried, delegations given, relays signed ─────────────────────────────
// Quest: carried-voices.ts (`readCarriedVoicesThroughManager`, `liveRelaysThroughManager`), apps/web use-my-delegations.ts (`readGiven`).

export type CarriedVoice = RelayableVoice & {
  /** The wallet that handed it on: the owner of a delegation, the carrier of a relay. */
  from: Address;
  kind: "delegation" | "relay";
  /** The delegation the wallet received: the parent of its relays. */
  leaf: SignedDelegation;
  /** When the claim was published (the indexer's `created_at`). */
  publishedAt: string;
  /** The earliest expiry of its chain, unix seconds; null without one. */
  expiresAt: bigint | null;
  /** What the owner's voting account holds now: what a vote with this voice can spend at most. */
  budget: bigint;
  tripleId: Hex;
};

/**
 * The voices published to `wallet` that verify and have not expired at `now` (unix seconds), its own voice
 * excluded. The cap is the lowest of the chain, the owner's manager link included; `chain` is every wallet
 * of the chain. One entry per carried delegation (the same delegation published twice counts once).
 */
export async function readCarriedVoices(ctx: PublishedContext, client: Pick<PublicClient, "getBalance">, wallet: Address, now: bigint): Promise<{ voices: CarriedVoice[]; unusable: Extract<PublishedDelegation, { usable: false }>[] }> {
  const carried = await findCarried(ctx, wallet);
  const seen = new Set<string>();
  const found = carried.flatMap((p) => {
    if (!p.usable || isAddressEqual(p.owner, wallet)) return [];
    const expiries = p.chain.map(expiryOf).filter((e): e is bigint => e !== null);
    // TimestampEnforcer: valid while now < before
    if (expiries.some((before) => now >= before)) return [];
    const leaf = p.chain[0]!;
    const terms = delegationTerms(leaf, ctx.config);
    const cap = chainCap(p.chain, ctx.config);
    if (!terms || cap === null || seen.has(leaf.hash.toLowerCase())) return [];
    seen.add(leaf.hash.toLowerCase());
    return [{ p, leaf, root: p.chain[p.chain.length - 1]!, domainId: terms.domainId, cap, expiresAt: expiries.length ? expiries.reduce((a, b) => (a < b ? a : b)) : null }];
  });
  // the root is the owner's manager link: its delegator is the owner's voting account
  const budgets = await Promise.all(found.map((v) => client.getBalance({ address: v.root.delegator })));
  return {
    voices: found.map((v, i) => ({
      hash: v.leaf.hash,
      owner: v.p.owner,
      chain: v.p.wallets,
      domainId: v.domainId,
      cap: v.cap,
      from: v.p.from,
      kind: v.p.kind,
      leaf: v.leaf,
      publishedAt: v.p.publishedAt,
      expiresAt: v.expiresAt,
      budget: budgets[i]!,
      tripleId: v.p.tripleId,
    })),
    unusable: carried.filter((p): p is Extract<PublishedDelegation, { usable: false }> => !p.usable),
  };
}

/** A relay the wallet signed, live, with the signed delegation its revocation needs. */
export type SignedRelay = LiveRelay & { relay: SignedDelegation; tripleId: Hex; publishedAt: string };

/** The relays `wallet` signed through its delegation account, each live and verified, the next delegate named by its wallet. */
export function liveRelays(published: readonly PublishedDelegation[], wallet: Address, config: QuestConfig): SignedRelay[] {
  const seen = new Set<string>();
  return published.flatMap((p) => {
    if (!p.usable || p.kind !== "relay" || !isAddressEqual(p.from, wallet)) return [];
    const [relay, parent] = p.chain as [SignedDelegation, SignedDelegation];
    const terms = delegationTerms(relay, config);
    if (!terms || seen.has(relay.hash.toLowerCase())) return [];
    seen.add(relay.hash.toLowerCase());
    return [{ hash: relay.hash, parent: parent.hash, delegate: p.delegate, domainId: terms.domainId, cap: terms.capPerQuest, relay, tripleId: p.tripleId, publishedAt: p.publishedAt }];
  });
}

/** A delegation the wallet gave: its own voice handed to a delegate's wallet. */
export type GivenDelegation = { hash: Hex; delegate: Address; domainId: Hex; cap: bigint; expiresAt: bigint | null; publishedAt: string; tripleId: Hex; /** The signed delegation: what its revocation disables. */ delegation: SignedDelegation };

/** The wallet's live delegations, verified on chain (a revoked one fails verification and is left out). */
export function givenDelegations(published: readonly PublishedDelegation[], wallet: Address, config: QuestConfig): GivenDelegation[] {
  const seen = new Set<string>();
  return published.flatMap((p) => {
    if (!p.usable || p.kind !== "delegation" || !isAddressEqual(p.from, wallet)) return [];
    const delegation = p.chain[0]!;
    const terms = delegationTerms(delegation, config);
    if (!terms || seen.has(delegation.hash.toLowerCase())) return [];
    seen.add(delegation.hash.toLowerCase());
    return [{ hash: delegation.hash, delegate: p.delegate, domainId: terms.domainId, cap: terms.capPerQuest, expiresAt: expiryOf(delegation), publishedAt: p.publishedAt, tripleId: p.tripleId, delegation }];
  });
}
