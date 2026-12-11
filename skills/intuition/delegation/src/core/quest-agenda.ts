/**
 * Quest: what is open for a member right now — the quests whose session is open, their entries with the
 * member's own votes, the proposals to support, and which of all this the member has not been told yet.
 *
 * Every rule here is the Quest app's, ported; the source is named above each part:
 *  - which quests exist, and their schedule and status: apps/web/src/quests/use-quests.ts and
 *    packages/core/src/quests/schedule.ts (`resolveQuestSchedule`);
 *  - the entries of a quest and the wallet's positions on them: apps/web/src/quests/use-quest-triples.ts;
 *  - who is a member: apps/web/src/quests/standings.ts (`useQuestMembers`);
 *  - the admins: the app's `VITE_QUEST_ADMINS` build setting (apps/web/src/lib/constants.ts), which the
 *    graph does not hold. See `resolveAdmins` for how the skill gets the same list.
 *
 * Reads only: graph queries, `eth_call`s, one GET of the Quest site's Members page. Plus the local memory
 * of what was seen and what the member was told (`quest-agenda.json`).
 */
import { formatEther, getAddress, isAddress, type Address, type Hex } from "viem";
import type { GraphqlRequest } from "./quest-published.js";
import type { AgendaMemory } from "./store.js";

// ───────────────────────────── the ontology's names ─────────────────────────────
// Quest: packages/core/src/quests/constants.ts.

export const BEST_OF = "best of";
export const QUEST_COLLECTION = "Intuition.box Quest";
export const META = { startsOn: "starts_on", endsOn: "ends_on", reward: "total cash prize" } as const;
export const MEMBER_PREDICATES = ["is member of", "is a member of"];
export const MEMBER_ORGS = ["intuition.box", "Intuition Box"];
export const QUEST_DURATION_DAYS = 7;
/** The indexer returns at most 250 rows (use-quest-triples.ts `MAX_TRIPLES`). */
const MAX_ENTRIES = 250;
const MAX_QUESTS = 200;

// ───────────────────────────── the admins ─────────────────────────────

export type AdminList = {
  /**
   * `quest_site`: the list the member's Quest site was built with, read from its Members page — the app's
   * own answer. `flag`: given with `--admins`. `enforcer`: ASSUMED — the wallets the QuestVoteEnforcer
   * contract lists, among those holding or having created the claims read; the app does not read that
   * list. `unknown`: no list could be read; nothing that depends on the admins is decided.
   */
  source: "quest_site" | "flag" | "enforcer" | "unknown";
  addresses: Address[];
  /** Why this source, and what it means for the answer. */
  note: string;
  assumed: boolean;
};

export type AdminSources = {
  /** `--admins`: taken as given. */
  flag?: Address[];
  /** The Members page of the member's Quest site (`<origin>/app/members`), as text. */
  site?: { url: string; fetchText: () => Promise<string> };
  /** `QuestVoteEnforcer.isAdmin(account)` on the session chain; absent where the contract is not deployed. */
  contract?: (account: Address) => Promise<boolean>;
};

/**
 * The approvers the Members page lists (apps/web/src/routes/members.tsx: "Approvers (N): …", each address
 * in a link's `title`). Null when the page does not read as expected: never a partial list.
 */
export function parseApprovers(html: string): Address[] | null {
  const m = /Approvers \((?:<!-- -->)?(\d+)(?:<!-- -->)?\):([\s\S]*?)<\/p>/.exec(html);
  if (!m) return null;
  const found = [...m[2]!.matchAll(/title="(0x[0-9a-fA-F]{40})"/g)].map((x) => x[1]!);
  if (found.length !== Number(m[1]) || !found.every((a) => isAddress(a, { strict: false }))) return null;
  return [...new Set(found.map((a) => getAddress(a)))];
}

/**
 * The admin list the answer is computed with. In order: `--admins`; the member's Quest site (the same
 * list the app uses); failing both, the contract's list for `candidates` (the wallets that hold or
 * created the claims at stake), flagged as assumed; failing that, unknown.
 */
export async function resolveAdmins(sources: AdminSources, candidates: readonly Address[]): Promise<AdminList> {
  if (sources.flag) return { source: "flag", addresses: sources.flag, assumed: false, note: "the admins given with --admins" };
  let why = "no Quest site to ask";
  if (sources.site) {
    try {
      const list = parseApprovers(await sources.site.fetchText());
      if (list) return { source: "quest_site", addresses: list, assumed: false, note: `the approvers listed on ${sources.site.url}: the list the Quest app itself uses` };
      why = `${sources.site.url} did not list its approvers in the expected form`;
    } catch (e) {
      why = `${sources.site.url} could not be read (${e instanceof Error ? e.message : String(e)})`;
    }
  }
  if (sources.contract) {
    try {
      const listed = await Promise.all(candidates.map(async (a) => ((await sources.contract!(a)) ? a : null)));
      return {
        source: "enforcer",
        addresses: listed.filter((a): a is Address => a !== null),
        assumed: true,
        note: `ASSUMED: ${why}, so the admins are those the QuestVoteEnforcer contract lists. The Quest app uses its own list, which can differ: the dates and the membership shown in the app may not be these. Say so when a date matters, or pass the approvers of the app's Members page with --admins`,
      };
    } catch (e) {
      why += `, and the QuestVoteEnforcer contract could not be read (${e instanceof Error ? e.message : String(e)})`;
    }
  }
  return { source: "unknown", addresses: [], assumed: true, note: `${why}: who the admins are is not known, so no schedule and no membership is decided. Ask the member for the approvers shown on the app's Members page and pass them with --admins 0x…,0x…` };
}

// ───────────────────────────── a quest's schedule ─────────────────────────────
// Quest: packages/core/src/quests/schedule.ts (`parseTimestampAtomText`, `heldTimestamp`, `resolveQuestSchedule`).

export type QuestStatus = "proposed" | "upcoming" | "ongoing" | "past";

export type MetaTriple = {
  term_id: string;
  creator_id: string;
  predicate: { label: string | null } | null;
  object: { label: string | null; data: string | null } | null;
  /** Every FOR position with shares, default curve. */
  positions?: { account_id: string; shares: string }[] | null;
};

/** What the enforcer reads as a timestamp: 1 to 12 decimal digits, nothing else. */
export const parseTimestamp = (data: unknown): number | null => (typeof data === "string" && /^\d{1,12}$/.test(data) ? Number(data) : null);

const holds = (p: { account_id: string; shares: string }, admins: Set<string>) => admins.has(p.account_id.toLowerCase()) && /^\d+$/.test(p.shares) && BigInt(p.shares) > 0n;

function heldTimestamp(meta: readonly MetaTriple[], predicate: string, admins: Set<string>): number | null {
  const times = meta
    .filter((t) => t.predicate?.label === predicate && (t.positions ?? []).some((p) => holds(p, admins)))
    .map((t) => parseTimestamp(t.object?.data))
    .filter((s): s is number => s !== null);
  return times.length ? Math.max(...times) : null;
}

/** "2026-11-30" → that day at local midnight; other formats as Date parses them. */
function parseLocalDay(label?: string | null): Date | null {
  if (!label) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(label);
  const d = m ? new Date(+m[1]!, +m[2]! - 1, +m[3]!) : new Date(label);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Pinned dates of quests scheduled before the timestamp atoms: the first admin-created triple that is not a timestamp. */
const pinnedDate = (meta: readonly MetaTriple[], predicate: string, admins: Set<string>) =>
  meta.find((t) => admins.has(t.creator_id.toLowerCase()) && t.predicate?.label === predicate && parseTimestamp(t.object?.data) === null)?.object?.label;

const statusAt = (now: Date, start: Date, end: Date): QuestStatus => (now < start ? "upcoming" : now <= end ? "ongoing" : "past");

export type Schedule = {
  status: QuestStatus;
  start: Date | null;
  /** The session's last instant, inclusive. */
  end: Date | null;
  /** `UTC`: timestamp atoms an admin holds. `local`: pinned whole days, read in this machine's timezone as the app reads them in the visitor's. */
  timeZone: "UTC" | "local" | null;
};

export function resolveQuestSchedule(meta: readonly MetaTriple[], admins: readonly string[], now: Date): Schedule {
  const set = new Set(admins.map((a) => a.toLowerCase()));
  const startSec = heldTimestamp(meta, META.startsOn, set);
  if (startSec !== null) {
    const endSec = heldTimestamp(meta, META.endsOn, set) ?? startSec + QUEST_DURATION_DAYS * 86_400 - 1;
    const start = new Date(startSec * 1000);
    const end = new Date(endSec * 1000 + 999);
    return { status: statusAt(now, start, end), start, end, timeZone: "UTC" };
  }
  const start = parseLocalDay(pinnedDate(meta, META.startsOn, set));
  if (!start) return { status: "proposed", start: null, end: null, timeZone: null };
  const lastDay = parseLocalDay(pinnedDate(meta, META.endsOn, set)) ?? new Date(start.getFullYear(), start.getMonth(), start.getDate() + QUEST_DURATION_DAYS - 1);
  const end = new Date(lastDay.getFullYear(), lastDay.getMonth(), lastDay.getDate() + 1, 0, 0, 0, -1);
  return { status: statusAt(now, start, end), start, end, timeZone: "local" };
}

export type OtherSchedule = { claim: "starts_on" | "ends_on"; time: string; heldBy: Address[]; ignoredBecause: "holder_not_admin" | "an_admin_holds_a_later_one"; holderListedByContract?: boolean };

/**
 * The timestamp schedules somebody holds that did NOT give the quest's dates: held by a wallet that is
 * not an admin, or earlier than the one that counts (the latest an admin holds). Empty: no competing schedule.
 */
export function otherSchedules(meta: readonly MetaTriple[], admins: readonly string[], contractAdmins: ReadonlySet<string> | null): OtherSchedule[] {
  const set = new Set(admins.map((a) => a.toLowerCase()));
  const out: OtherSchedule[] = [];
  for (const claim of [META.startsOn, META.endsOn] as const) {
    const counted = heldTimestamp(meta, claim, set);
    for (const t of meta) {
      const sec = parseTimestamp(t.object?.data);
      const holders = (t.positions ?? []).filter((p) => /^\d+$/.test(p.shares) && BigInt(p.shares) > 0n).map((p) => getAddress(p.account_id));
      if (t.predicate?.label !== claim || sec === null || holders.length === 0 || sec === counted) continue;
      const byAdmin = holders.some((h) => set.has(h.toLowerCase()));
      out.push({
        claim,
        time: new Date(sec * 1000).toISOString(),
        heldBy: holders,
        ignoredBecause: byAdmin ? "an_admin_holds_a_later_one" : "holder_not_admin",
        ...(!byAdmin && contractAdmins ? { holderListedByContract: holders.some((h) => contractAdmins.has(h.toLowerCase())) } : {}),
      });
    }
  }
  return out;
}

// ───────────────────────────── reading the graph ─────────────────────────────

type Price = { vaults: { current_share_price: string }[] } | null;
type OwnPosition = { shares: string; updated_at?: string | null };
type Thing = { value?: { thing?: { url?: string | null; description?: string | null } | null } | null };

type QuestRow = {
  term_id: string;
  counter_term_id: string;
  created_at: string;
  creator_id: string;
  subject: ({ term_id: string; label: string | null; as_subject_triples: MetaTriple[] } & Thing) | null;
  term: Price;
  counter_term: Price;
  positions: OwnPosition[];
  counter_positions: OwnPosition[];
};

type EntryRow = Omit<QuestRow, "subject"> & { subject: ({ term_id: string; label: string | null } & Thing) | null };

const OWN = /* GraphQL */ `
      term { vaults(where: { curve_id: { _eq: $curveId } }) { current_share_price } }
      counter_term { vaults(where: { curve_id: { _eq: $curveId } }) { current_share_price } }
      positions(where: { account_id: { _eq: $address }, curve_id: { _eq: $curveId } }) { shares updated_at }
      counter_positions(where: { account_id: { _eq: $address }, curve_id: { _eq: $curveId } }) { shares updated_at }`;

/** Every quest, proposals included, with its schedule and reward claims and who holds them (use-quests.ts). */
export const QUESTS_QUERY = /* GraphQL */ `
  query QuestAgendaQuests($where: triples_bool_exp!, $meta: [String!]!, $address: String!, $curveId: numeric!) {
    triples(where: $where, limit: ${MAX_QUESTS}, order_by: [{ created_at: desc }]) {
      term_id counter_term_id created_at creator_id
      subject {
        term_id label
        value { thing { url description } }
        as_subject_triples(where: { predicate: { label: { _in: $meta } } }) {
          term_id creator_id
          predicate { label }
          object { label data }
          positions(where: { shares: { _gt: "0" }, curve_id: { _eq: $curveId } }) { account_id shares }
        }
      }${OWN}
    }
  }`;

/** A quest's entries with the wallet's positions on both sides (use-quest-triples.ts), newest first. */
export const ENTRIES_QUERY = /* GraphQL */ `
  query QuestAgendaEntries($where: triples_bool_exp!, $address: String!, $curveId: numeric!) {
    triples(where: $where, limit: ${MAX_ENTRIES}, order_by: [{ created_at: desc }]) {
      term_id counter_term_id created_at creator_id
      subject { term_id label value { thing { url description } } }${OWN}
    }
  }`;

/** The wallet's membership claims and who backs them (standings.ts `MEMBERS`, narrowed to one account). */
export const MEMBERSHIP_QUERY = /* GraphQL */ `
  query QuestAgendaMembership($where: triples_bool_exp!) {
    triples(where: $where, limit: 50) {
      term_id
      subject { data }
      positions(where: { shares: { _gt: "0" } }) { account_id }
    }
  }`;

export type Stake = { side: "FOR" | "AGAINST"; shares: bigint; value: bigint };

export type AgendaEntry = { tripleId: Hex; counterTripleId: Hex; entryId: Hex; title: string; url: string | null; description: string | null; submittedBy: Address; submittedAt: string; stakes: Stake[] };

export type AgendaQuest = {
  id: Hex;
  tripleId: Hex;
  counterTripleId: Hex;
  title: string;
  url: string | null;
  description: string | null;
  proposedBy: Address;
  proposedAt: string;
  reward: string | null;
  schedule: Schedule;
  others: OtherSchedule[];
  /** The wallet's stake on the quest's own claim: support for a proposal. */
  stakes: Stake[];
  /** Read only while the session is open. */
  entries: AgendaEntry[];
  entriesTruncated: boolean;
  /** The last time one of the wallet's positions on this quest's entries changed (a vote or a withdrawal). */
  lastVoteChangeAt: string | null;
};

export type AgendaSnapshot = {
  wallet: Address;
  now: Date;
  admins: AdminList;
  quests: AgendaQuest[];
  questsTruncated: boolean;
  membership: { checked: true; member: boolean; nominated: boolean; backedBy: Address[] } | { checked: false; reason: string };
};

/** Value of a position (shares × share price), in wei (score-standings.ts `wei`). */
const worth = (shares: string, price: Price) => {
  const p = price?.vaults[0]?.current_share_price;
  return p ? (BigInt(shares) * BigInt(p)) / 10n ** 18n : 0n;
};

function stakesOf(row: Pick<QuestRow, "term" | "counter_term" | "positions" | "counter_positions">): Stake[] {
  const side = (name: Stake["side"], positions: OwnPosition[], price: Price): Stake[] => {
    const shares = (positions ?? []).reduce((s, p) => s + BigInt(p.shares), 0n);
    return shares > 0n ? [{ side: name, shares, value: worth(shares.toString(), price) }] : [];
  };
  return [...side("FOR", row.positions, row.term), ...side("AGAINST", row.counter_positions, row.counter_term)];
}

const thing = (s: Thing | null) => ({ url: s?.value?.thing?.url || null, description: s?.value?.thing?.description || null });

export type AgendaDeps = { gql: GraphqlRequest; wallet: Address; curveId: string; now: Date; admins: AdminSources };

/** Everything the agenda is built from, read once. */
export async function readAgenda({ gql, wallet, curveId, now, admins: sources }: AgendaDeps): Promise<AgendaSnapshot> {
  const address = getAddress(wallet);
  const [questData, memberData] = (await Promise.all([
    gql(QUESTS_QUERY, { where: { predicate: { label: { _eq: BEST_OF } }, object: { label: { _eq: QUEST_COLLECTION } } }, meta: Object.values(META), address, curveId }),
    gql(MEMBERSHIP_QUERY, { where: { predicate: { label: { _in: MEMBER_PREDICATES } }, object: { label: { _in: MEMBER_ORGS } }, subject: { type: { _eq: "Account" }, data: { _ilike: address } } } }),
  ])) as [{ triples: QuestRow[] }, { triples: { subject: { data: string | null } | null; positions: { account_id: string }[] }[] }];

  // Several "best of" atoms could exist: one quest per subject, the newest claim first (use-quests.ts).
  const seen = new Set<string>();
  const rows = questData.triples.filter((t) => t.subject && !seen.has(t.subject.term_id) && seen.add(t.subject.term_id));
  const claims = memberData.triples.filter((t) => t.subject?.data && isAddress(t.subject.data) && getAddress(t.subject.data) === address);
  const backers = [...new Set(claims.flatMap((t) => t.positions.map((p) => getAddress(p.account_id))))];

  // The wallets whose being an admin would change the answer: holders and creators of schedule and reward claims, backers of the membership.
  const metaOf = (r: QuestRow) => r.subject!.as_subject_triples ?? [];
  const candidates = [...new Set([...rows.flatMap((r) => metaOf(r).flatMap((t) => [t.creator_id, ...(t.positions ?? []).map((p) => p.account_id)])), ...backers].filter((a) => isAddress(a)).map((a) => getAddress(a)))];
  const admins = await resolveAdmins(sources, candidates);

  // Where the contract exists and the list is the app's, say when a wallet the app ignores is listed by the contract.
  let contractAdmins: Set<string> | null = null;
  if (admins.source === "enforcer") contractAdmins = new Set(admins.addresses.map((a) => a.toLowerCase()));
  else if (admins.source !== "unknown" && sources.contract) {
    const outsiders = [...new Set(rows.flatMap((r) => otherSchedules(metaOf(r), admins.addresses, null).filter((o) => o.ignoredBecause === "holder_not_admin").flatMap((o) => o.heldBy)))];
    try {
      const listed = await Promise.all(outsiders.map((a) => sources.contract!(a)));
      contractAdmins = new Set(outsiders.filter((_, i) => listed[i]).map((a) => a.toLowerCase()));
    } catch {
      contractAdmins = null; // not said rather than guessed
    }
  }

  const quests = await Promise.all(
    rows.map(async (r): Promise<AgendaQuest> => {
      const s = r.subject!;
      const meta = metaOf(r);
      const adminSet = new Set(admins.addresses.map((a) => a.toLowerCase()));
      const schedule: Schedule = admins.source === "unknown" ? { status: "proposed", start: null, end: null, timeZone: null } : resolveQuestSchedule(meta, admins.addresses, now);
      let entries: AgendaEntry[] = [];
      let lastVoteChangeAt: string | null = null;
      let entriesTruncated = false;
      if (schedule.status === "ongoing") {
        const data = (await gql(ENTRIES_QUERY, { where: { object_id: { _eq: s.term_id }, predicate: { label: { _eq: BEST_OF } } }, address, curveId })) as { triples: EntryRow[] };
        entriesTruncated = data.triples.length >= MAX_ENTRIES;
        entries = data.triples
          .filter((t) => t.subject)
          .map((t) => ({ tripleId: t.term_id as Hex, counterTripleId: t.counter_term_id as Hex, entryId: t.subject!.term_id as Hex, title: t.subject!.label || "Untitled entry", ...thing(t.subject), submittedBy: getAddress(t.creator_id), submittedAt: t.created_at, stakes: stakesOf(t) }));
        const changes = data.triples.flatMap((t) => [...(t.positions ?? []), ...(t.counter_positions ?? [])].map((p) => p.updated_at).filter((u): u is string => !!u));
        lastVoteChangeAt = changes.length ? changes.reduce((a, b) => (Date.parse(a) >= Date.parse(b) ? a : b)) : null;
      }
      return {
        id: s.term_id as Hex,
        tripleId: r.term_id as Hex,
        counterTripleId: r.counter_term_id as Hex,
        title: s.label || "Unnamed quest",
        ...thing(s),
        proposedBy: getAddress(r.creator_id),
        proposedAt: r.created_at,
        // ontology.ts `adminMetaValue`: the first admin-created reward claim
        reward: meta.find((t) => adminSet.has(t.creator_id.toLowerCase()) && t.predicate?.label === META.reward)?.object?.label ?? null,
        schedule,
        // with no admin list nothing counts: every held timestamp schedule is a candidate
        others: otherSchedules(meta, admins.addresses, contractAdmins),
        stakes: stakesOf(r),
        entries,
        entriesTruncated,
        lastVoteChangeAt,
      };
    }),
  );

  const membership: AgendaSnapshot["membership"] =
    admins.source === "unknown"
      ? { checked: false, reason: "who the admins are is not known: a membership counts only when an admin backs it" }
      : (() => {
          const set = new Set(admins.addresses.map((a) => a.toLowerCase()));
          const backedBy = backers.filter((b) => set.has(b.toLowerCase()));
          return { checked: true as const, member: backedBy.length > 0, nominated: claims.length > 0, backedBy };
        })();

  return { wallet: address, now, admins, quests, questsTruncated: questData.triples.length >= MAX_QUESTS, membership };
}

// ───────────────────────────── memory: seen, and told ─────────────────────────────

export const entryKey = (tripleId: string) => `entry:${tripleId.toLowerCase()}`;
/** A quest with a session, open or to come. A proposal that gets scheduled is news again under this key. */
export const questKey = (questId: string) => `quest:${questId.toLowerCase()}`;
export const proposalKey = (questId: string) => `proposal:${questId.toLowerCase()}`;

/** What the snapshot holds that the member can be told about, as memory keys. */
function itemsOf(snap: AgendaSnapshot): string[] {
  return snap.quests.flatMap((q) =>
    q.schedule.status === "proposed" ? [proposalKey(q.id)] : q.schedule.status === "past" ? [] : [questKey(q.id), ...q.entries.map((e) => entryKey(e.tripleId))],
  );
}

/**
 * The memory with everything this read listed for the first time, dated `at`. Seen is not told: an item
 * stays new until `markTold`. Nothing is recorded when the admins are unknown (nothing was decided).
 */
export function rememberSeen(memory: AgendaMemory, snap: AgendaSnapshot, at: string): AgendaMemory {
  const next: AgendaMemory = { ...memory, items: { ...memory.items }, lastCheckedAt: at };
  if (snap.admins.source === "unknown") return next;
  for (const key of itemsOf(snap)) if (!next.items[key]) next.items[key] = { firstSeenAt: at };
  return next;
}

/**
 * The member was told what the read of `through` listed as new: everything first seen at or before that
 * read, and not yet told, is marked told at `at`. What a later read found stays new. Returns the keys marked.
 */
export function markTold(memory: AgendaMemory, through: string, at: string): { memory: AgendaMemory; marked: string[] } {
  const limit = Date.parse(through);
  const items = { ...memory.items };
  const marked: string[] = [];
  for (const [key, item] of Object.entries(items)) {
    if (item.toldAt || Date.parse(item.firstSeenAt) > limit) continue;
    items[key] = { ...item, toldAt: at };
    marked.push(key);
  }
  return { memory: { ...memory, items }, marked };
}

// ───────────────────────────── the view (the command's JSON) ─────────────────────────────

const trust = (wei: bigint) => formatEther(wei);
const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** "2 d 4 h", "5 h 12 min", "43 min". */
export function timeLeft(ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60_000));
  const d = Math.floor(min / 1440);
  const h = Math.floor((min % 1440) / 60);
  return d > 0 ? `${d} d ${h} h` : h > 0 ? `${h} h ${min % 60} min` : `${min} min`;
}

const stakeView = (stakes: Stake[], total: bigint) => {
  if (stakes.length === 0) return null;
  const [main, other] = [...stakes].sort((a, b) => (b.value > a.value ? 1 : b.value < a.value ? -1 : 0));
  return {
    side: main!.side,
    /** What the position is worth now, in TRUST (shares at the vault's current price). */
    held: trust(main!.value),
    ...(total > 0n ? { shareOfVoice: Math.round(Number((main!.value * 1000n) / total)) / 10 } : {}),
    ...(other ? { otherSide: { side: other.side, held: trust(other.value) } } : {}),
  };
};

export type Priority = {
  rank: number;
  kind: "new_entries_where_voted" | "closing_without_vote" | "new_entries" | "new_quest" | "new_proposals";
  reason: string;
  deadline: string | null;
  timeLeft: string | null;
  quest?: { id: Hex; title: string };
  entries?: { tripleId: Hex; title: string; submittedBy: Address; submittedAt: string; url: string | null }[];
  proposals?: { id: Hex; title: string }[];
};

export function agendaView(snap: AgendaSnapshot, memory: AgendaMemory, site: { origin: string }) {
  const { wallet, now } = snap;
  /** Not told yet. What the member did themselves (an entry they submitted, a vote they hold) is never news to them. */
  const isNew = (key: string, ownAct = false) => !ownAct && !memory.items[key]?.toldAt;
  const firstSeen = (key: string) => memory.items[key]?.firstSeenAt ?? null;
  const mine = (a: Address) => a.toLowerCase() === wallet.toLowerCase();
  const scheduleView = (q: AgendaQuest) => ({
    start: iso(q.schedule.start),
    end: iso(q.schedule.end),
    timeZone: q.schedule.timeZone,
    /** Which admin list decided these dates; `assumed: true` when it is not the app's own. */
    decidedBy: snap.admins.source,
    ...(snap.admins.assumed ? { assumed: true } : {}),
    ...(q.others.length ? { competing: q.others } : {}),
  });

  const open = snap.quests
    .filter((q) => q.schedule.status === "ongoing")
    .sort((a, b) => a.schedule.end!.getTime() - b.schedule.end!.getTime())
    .map((q) => {
      const total = q.entries.reduce((s, e) => s + e.stakes.reduce((x, k) => x + k.value, 0n), 0n);
      const voted = q.entries.filter((e) => e.stakes.length > 0);
      const lastVote = q.lastVoteChangeAt && voted.length ? Date.parse(q.lastVoteChangeAt) : null;
      const entries = q.entries.map((e) => ({
        tripleId: e.tripleId,
        counterTripleId: e.counterTripleId,
        title: e.title,
        url: e.url,
        description: e.description,
        submittedBy: e.submittedBy,
        byMember: mine(e.submittedBy),
        submittedAt: e.submittedAt,
        myVote: stakeView(e.stakes, total),
        isNew: isNew(entryKey(e.tripleId), mine(e.submittedBy) || e.stakes.length > 0),
        firstSeenAt: firstSeen(entryKey(e.tripleId)),
        /** Submitted after the member last changed their votes on this quest: their split was made without it. */
        ...(lastVote !== null && Date.parse(e.submittedAt) > lastVote ? { afterMyLastVote: true } : {}),
      }));
      return {
        id: q.id,
        title: q.title,
        url: q.url,
        description: q.description,
        page: `${site.origin}/app/quest/${q.id}/vote`,
        reward: q.reward,
        endsAt: iso(q.schedule.end)!,
        timeLeft: timeLeft(q.schedule.end!.getTime() - now.getTime()),
        schedule: scheduleView(q),
        isNew: isNew(questKey(q.id), voted.length > 0),
        firstSeenAt: firstSeen(questKey(q.id)),
        myVotes: { entries: voted.length, total: trust(total), lastChangedAt: voted.length ? q.lastVoteChangeAt : null },
        entryCount: entries.length,
        ...(q.entriesTruncated ? { entriesTruncated: true } : {}),
        newEntries: entries.filter((e) => e.isNew).map((e) => e.tripleId),
        entries,
      };
    });

  const upcoming = snap.quests
    .filter((q) => q.schedule.status === "upcoming")
    .sort((a, b) => a.schedule.start!.getTime() - b.schedule.start!.getTime())
    .map((q) => ({ id: q.id, title: q.title, url: q.url, page: `${site.origin}/app/quest/${q.id}/overview`, reward: q.reward, startsAt: iso(q.schedule.start)!, startsIn: timeLeft(q.schedule.start!.getTime() - now.getTime()), schedule: scheduleView(q), isNew: isNew(questKey(q.id)), firstSeenAt: firstSeen(questKey(q.id)) }));

  const undecided = snap.admins.source === "unknown";
  const proposals = snap.quests
    .filter((q) => q.schedule.status === "proposed")
    .map((q) => ({
      id: q.id,
      tripleId: q.tripleId,
      counterTripleId: q.counterTripleId,
      title: q.title,
      url: q.url,
      description: q.description,
      proposedBy: q.proposedBy,
      byMember: mine(q.proposedBy),
      proposedAt: q.proposedAt,
      /** The member's stake on the proposal: support (FOR) or opposition (AGAINST). It schedules nothing. */
      myStake: stakeView(q.stakes, 0n),
      isNew: !undecided && isNew(proposalKey(q.id), mine(q.proposedBy) || q.stakes.length > 0),
      firstSeenAt: firstSeen(proposalKey(q.id)),
      // schedules somebody holds that do not count (or, with no admin list, cannot be judged)
      ...((q.others.length ? (undecided ? { candidateSchedules: q.others } : { ignoredSchedules: q.others }) : {}) as { candidateSchedules?: OtherSchedule[]; ignoredSchedules?: OtherSchedule[] }),
    }));

  // ── priorities, in the order the member should hear them ──
  const priorities: Omit<Priority, "rank">[] = [];
  const brief = (e: (typeof open)[number]["entries"][number]) => ({ tripleId: e.tripleId, title: e.title, submittedBy: e.submittedBy, submittedAt: e.submittedAt, url: e.url });
  const where = (q: (typeof open)[number]) => ({ quest: { id: q.id, title: q.title }, deadline: q.endsAt, timeLeft: q.timeLeft });
  const fresh = (q: (typeof open)[number]) => q.entries.filter((e) => e.isNew);

  for (const q of open.filter((q) => q.myVotes.entries > 0 && fresh(q).length > 0)) {
    const news = fresh(q).sort((a, b) => Number(!!b.afterMyLastVote) - Number(!!a.afterMyLastVote));
    const late = news.filter((e) => e.afterMyLastVote).length;
    priorities.push({
      kind: "new_entries_where_voted",
      ...where(q),
      entries: news.map(brief),
      reason:
        `${news.length} entr${news.length === 1 ? "y" : "ies"} on "${q.title}" the member has not been told about, and they already vote on this quest (${q.myVotes.entries} of ${q.entryCount} entries): ` +
        (late ? `${late} ${late === 1 ? "was" : "were"} submitted after their last vote, so their split was made without ${late === 1 ? "it" : "them"}` : "none was submitted after their last vote, but they have not heard of them from you") +
        `. Voting closes in ${q.timeLeft}`,
    });
  }
  for (const q of open.filter((q) => q.myVotes.entries === 0)) {
    priorities.push({
      kind: "closing_without_vote",
      ...where(q),
      reason: `"${q.title}" closes in ${q.timeLeft} and the member has no vote on it` + (q.entryCount ? ` (${q.entryCount} entr${q.entryCount === 1 ? "y" : "ies"} to vote on)` : " (no entry yet: they can still submit one)"),
    });
  }
  for (const q of open.filter((q) => q.myVotes.entries === 0 && fresh(q).length > 0)) {
    const news = fresh(q);
    priorities.push({ kind: "new_entries", ...where(q), entries: news.map(brief), reason: `${news.length} entr${news.length === 1 ? "y" : "ies"} on "${q.title}" the member has not been told about` });
  }
  for (const q of open.filter((q) => q.isNew)) priorities.push({ kind: "new_quest", ...where(q), reason: `"${q.title}" is open and the member has not been told: it closes in ${q.timeLeft}` });
  for (const q of upcoming.filter((q) => q.isNew)) priorities.push({ kind: "new_quest", quest: { id: q.id, title: q.title }, deadline: null, timeLeft: null, reason: `"${q.title}" is scheduled and the member has not been told: it opens in ${q.startsIn} (${q.startsAt})` });
  const newProposals = proposals.filter((p) => p.isNew);
  if (newProposals.length) {
    priorities.push({
      kind: "new_proposals",
      deadline: null,
      timeLeft: null,
      proposals: newProposals.map((p) => ({ id: p.id, title: p.title })),
      reason: `${newProposals.length} quest proposal${newProposals.length === 1 ? "" : "s"} the member has not been told about: they can support or oppose ${newProposals.length === 1 ? "it" : "them"} (${site.origin}/app/proposals); no deadline, stakes schedule nothing`,
    });
  }

  const membership = snap.membership.checked
    ? {
        checked: true,
        member: snap.membership.member,
        /** Only members' votes enter a quest's result; anyone else's are real stakes, shown, and not counted. */
        votesCount: snap.membership.member,
        backedBy: snap.membership.backedBy,
        ...(snap.membership.member ? {} : { note: snap.membership.nominated ? "nominated, but no admin backs the claim yet: their votes are shown and do not enter the result" : "no membership claim for this wallet: their votes are shown and do not enter the result" }),
      }
    : { checked: false, votesCount: null, note: snap.membership.reason };

  return {
    membership,
    open,
    upcoming,
    proposals,
    past: snap.quests.filter((q) => q.schedule.status === "past").length,
    new: {
      entries: open.flatMap((q) => q.newEntries),
      quests: [...open, ...upcoming].filter((q) => q.isNew).map((q) => q.id),
      proposals: newProposals.map((p) => p.id),
    },
    priorities: priorities.map((p, i): Priority => ({ rank: i + 1, ...p })),
  };
}

export type AgendaView = ReturnType<typeof agendaView>;
