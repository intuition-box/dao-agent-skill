/**
 * Quest agenda, offline: a stand-in indexer answers the three queries `quest-agenda` sends, in the shapes the
 * live testnet graph returns them (December 2026), and the memory lives in a temporary INTUITION_HOME.
 *
 * The schedule rules are the Quest app's (`packages/core/src/quests/schedule.ts`): the cases below follow its
 * own tests — a schedule counts only while an admin holds shares on it, the latest held one wins.
 */
import { strict as assert } from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getAddress, keccak256, parseEther, stringToHex, type Address, type Hex } from "viem";
import { agendaView, entryKey, markTold, otherSchedules, parseApprovers, proposalKey, questKey, readAgenda, rememberSeen, resolveAdmins, resolveQuestSchedule, timeLeft, type AdminSources, type MetaTriple } from "../src/core/quest-agenda.js";
import { loadAgenda, saveAgenda } from "../src/core/store.js";

const addr = (n: number) => getAddress("0x" + n.toString(16).padStart(40, "0")) as Address;
const id = (s: string) => keccak256(stringToHex(s)) as Hex;
const ADMIN = addr(0xa1);
const ADMIN2 = addr(0xa2);
const OUTSIDER = addr(0xbad);
const MEMBER = addr(0x111);
const OTHER = addr(0x222);
const NOW = new Date("2026-12-11T16:30:00Z");
const sec = (isoTime: string) => String(Date.parse(isoTime) / 1000);
const ONE = (10n ** 18n).toString();

type EntrySpec = { title: string; by: Address; at: string; for?: string; against?: string; votedAt?: string };
type QuestSpec = { title: string; by?: Address; at?: string; meta?: MetaTriple[]; entries?: EntrySpec[]; stake?: string };
type World = { quests: QuestSpec[]; memberBackers?: Address[]; queries: string[] };

const held = (predicate: string, time: string, holders: Address[], creator = holders[0] ?? OTHER): MetaTriple => ({
  term_id: id(`${predicate}${time}${creator}`),
  creator_id: creator,
  predicate: { label: predicate },
  object: { label: "json object", data: sec(time) },
  positions: holders.map((h) => ({ account_id: h, shares: "9900000000000000" })),
});
const session = (start: string, end: string, holders: Address[] = [ADMIN]) => [held("starts_on", start, holders), held("ends_on", end, holders)];
const price = { vaults: [{ current_share_price: ONE }] };
const own = (amount?: string, at = "2026-12-08T10:00:00+00:00") => (amount ? [{ shares: parseEther(amount).toString(), updated_at: at }] : []);

/** The indexer: quests, entries and the membership claim of `w`, as the skill's queries ask for them. */
const indexer = (w: World) => async (query: string, vars: any) => {
  w.queries.push(/query (\w+)/.exec(query)![1]!);
  if (query.includes("QuestAgendaQuests")) {
    assert.equal(vars.address, MEMBER);
    return {
      triples: w.quests.map((q) => ({
        term_id: id(`claim ${q.title}`),
        counter_term_id: id(`counter ${q.title}`),
        created_at: q.at ?? "2026-12-01T00:00:00+00:00",
        creator_id: q.by ?? OTHER,
        subject: { term_id: id(q.title), label: q.title, value: { thing: { url: `https://brief.example/${encodeURIComponent(q.title)}`, description: "what to do" } }, as_subject_triples: q.meta ?? [] },
        term: price,
        counter_term: price,
        positions: own(q.stake),
        counter_positions: [],
      })),
    };
  }
  if (query.includes("QuestAgendaEntries")) {
    const q = w.quests.find((x) => id(x.title) === vars.where.object_id._eq)!;
    return {
      triples: [...(q.entries ?? [])]
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
        .map((e) => ({
          term_id: id(`entry ${q.title} ${e.title}`),
          counter_term_id: id(`counter entry ${q.title} ${e.title}`),
          created_at: e.at,
          creator_id: e.by,
          subject: { term_id: id(e.title), label: e.title, value: { thing: { url: `https://work.example/${encodeURIComponent(e.title)}`, description: null } } },
          term: price,
          counter_term: price,
          positions: own(e.for, e.votedAt),
          counter_positions: own(e.against, e.votedAt),
        })),
    };
  }
  if (query.includes("QuestAgendaMembership")) return { triples: w.memberBackers ? [{ term_id: id("member"), subject: { data: MEMBER }, positions: w.memberBackers.map((a) => ({ account_id: a })) }] : [] };
  throw new Error("unexpected query");
};

const FROM_SITE: AdminSources = { site: { url: "https://quest.example/app/members", fetchText: async () => membersPage([ADMIN]) } };
const membersPage = (admins: Address[]) =>
  `<aside><p class="mt-2">Approvers (<!-- -->${admins.length}<!-- -->):<!-- --> ${admins.map((a) => `<span><a href="https://explorer.example/address/${a}" title="${a}">${a.slice(0, 6)}…</a></span>`).join("")}</p></aside><h2>Approved members</h2>`;

const entryId = (quest: string, title: string) => id(`entry ${quest} ${title}`);
const read = (w: World, admins: AdminSources = FROM_SITE, now = NOW) => readAgenda({ gql: indexer(w), wallet: MEMBER, curveId: "1", now, admins });
const SITE = { origin: "https://quest.example" };

/** One run of the command: read, remember what was seen, build the view. Returns the view and its `checkedAt`. */
async function run(w: World, at: string, admins: AdminSources = FROM_SITE) {
  const snap = await read(w, admins, new Date(at));
  const memory = rememberSeen(loadAgenda(13579, MEMBER), snap, at);
  saveAgenda(13579, MEMBER, memory);
  return { view: agendaView(snap, memory, SITE), at, snap };
}
const tell = (through: string, at: string) => {
  const done = markTold(loadAgenda(13579, MEMBER), through, at);
  saveAgenda(13579, MEMBER, done.memory);
  return done.marked;
};
const freshHome = () => (process.env.INTUITION_HOME = mkdtempSync(join(tmpdir(), "intuition-quest-agenda-")));

/** The session of December 2026: a quest the member votes in (two entries of three), closing on the 13th. */
const voted = (): QuestSpec => ({
  title: "Implement a feedback",
  meta: session("2026-12-06T00:00:00Z", "2026-12-13T23:59:59Z"),
  entries: [
    { title: "Skill filter", by: OTHER, at: "2026-12-08T07:53:08+00:00", for: "0.01", votedAt: "2026-12-08T07:53:29+00:00" },
    { title: "Nest voices", by: ADMIN, at: "2026-12-08T19:34:50+00:00", for: "0.02", votedAt: "2026-12-08T19:40:01+00:00" },
    { title: "Empty state", by: OTHER, at: "2026-12-08T07:53:25+00:00" },
  ],
});

test("the approvers are read from the Members page as the app renders it, or not at all", () => {
  assert.deepEqual(parseApprovers(membersPage([ADMIN, ADMIN2])), [ADMIN, ADMIN2]);
  assert.deepEqual(parseApprovers(membersPage([])), []);
  assert.equal(parseApprovers("<p>Members</p>"), null);
  // the count the page announces must match the addresses found: never a partial list
  assert.equal(parseApprovers(membersPage([ADMIN, ADMIN2]).replace(`title="${ADMIN2}"`, "")), null);
});

test("the admin list: --admins, else the Quest site, else the contract's (assumed), else unknown", async () => {
  const contract = async (a: Address) => a === ADMIN2;
  const down = { url: "https://quest.example/app/members", fetchText: async () => Promise.reject(new Error("connect ECONNREFUSED")) };
  assert.deepEqual((await resolveAdmins({ flag: [OTHER], site: FROM_SITE.site, contract }, [ADMIN2])).addresses, [OTHER]);
  const site = await resolveAdmins({ site: FROM_SITE.site, contract }, [ADMIN2]);
  assert.deepEqual([site.source, site.addresses, site.assumed], ["quest_site", [ADMIN], false]);
  const assumed = await resolveAdmins({ site: down, contract }, [ADMIN, ADMIN2, OUTSIDER]);
  assert.deepEqual([assumed.source, assumed.addresses, assumed.assumed], ["enforcer", [ADMIN2], true]);
  assert.match(assumed.note, /^ASSUMED: .*ECONNREFUSED.*QuestVoteEnforcer/);
  const unknown = await resolveAdmins({ site: down }, [ADMIN]);
  assert.deepEqual([unknown.source, unknown.addresses, unknown.assumed], ["unknown", [], true]);
  assert.match(unknown.note, /--admins/);
});

test("a quest's dates: timestamps an admin holds, the latest held one, else the pinned days, else a proposal", () => {
  const at = (meta: MetaTriple[], admins = [ADMIN]) => {
    const s = resolveQuestSchedule(meta, admins, NOW);
    return [s.status, s.start?.toISOString() ?? null, s.end?.toISOString() ?? null, s.timeZone];
  };
  assert.deepEqual(at(session("2026-12-06T00:00:00Z", "2026-12-13T23:59:59Z")), ["ongoing", "2026-12-06T00:00:00.000Z", "2026-12-13T23:59:59.999Z", "UTC"]);
  assert.deepEqual(at(session("2026-12-01T00:00:00Z", "2026-12-07T23:59:59Z"))[0], "past");
  assert.deepEqual(at(session("2026-12-14T00:00:00Z", "2026-12-20T23:59:59Z"))[0], "upcoming");
  // a start with no end lasts seven days
  assert.deepEqual(at([held("starts_on", "2026-12-06T00:00:00Z", [ADMIN])])[2], "2026-12-12T23:59:59.999Z");
  // held by someone who is not an admin, or created by an admin who no longer holds it: nothing
  assert.deepEqual(at(session("2026-12-06T00:00:00Z", "2026-12-13T23:59:59Z", [OUTSIDER])), ["proposed", null, null, null]);
  assert.deepEqual(at([{ ...held("starts_on", "2026-12-06T00:00:00Z", [], ADMIN) }])[0], "proposed");
  assert.deepEqual(at([{ ...held("starts_on", "2026-12-06T00:00:00Z", [ADMIN]), positions: [{ account_id: ADMIN, shares: "0" }] }])[0], "proposed");
  // two admins hold different schedules: the latest instant, per claim
  const two = [...session("2026-12-06T00:00:00Z", "2026-12-13T23:59:59Z", [ADMIN]), ...session("2026-12-09T00:00:00Z", "2026-12-15T23:59:59Z", [ADMIN2])];
  assert.deepEqual(at(two, [ADMIN, ADMIN2]).slice(1, 3), ["2026-12-09T00:00:00.000Z", "2026-12-15T23:59:59.999Z"]);
  // quests scheduled before the timestamp atoms: pinned whole days an admin created, in the local timezone
  const pinned = (p: string, day: string, creator: Address): MetaTriple => ({ term_id: id(p + day), creator_id: creator, predicate: { label: p }, object: { label: day, data: "ipfs://bafy" }, positions: [] });
  const local = resolveQuestSchedule([pinned("starts_on", "2026-12-07", ADMIN), pinned("ends_on", "2026-12-13", ADMIN)], [ADMIN], NOW);
  assert.deepEqual([local.status, local.timeZone, local.start?.getTime(), local.end?.getTime()], ["ongoing", "local", new Date(2026, 11, 7).getTime(), new Date(2026, 11, 14).getTime() - 1]);
  assert.equal(resolveQuestSchedule([pinned("starts_on", "2026-12-07", OUTSIDER)], [ADMIN], NOW).status, "proposed");
});

test("competing schedules: the one the app's admin holds counts, the other is listed with who holds it and why it is ignored", async () => {
  // the live case: the app lists one admin; another wallet, an admin for the contract only, holds later dates
  const quest: QuestSpec = { ...voted(), meta: [...session("2026-12-06T00:00:00Z", "2026-12-13T23:59:59Z", [ADMIN]), ...session("2026-12-09T00:00:00Z", "2026-12-15T23:59:59Z", [ADMIN2])] };
  const w: World = { quests: [quest], queries: [] };
  const contract = async (a: Address) => a === ADMIN || a === ADMIN2;
  const snap = await read(w, { ...FROM_SITE, contract });
  const view = agendaView(snap, { version: 1, items: {} }, SITE);
  assert.equal(view.open.length, 1);
  assert.deepEqual(view.open[0]!.schedule, {
    start: "2026-12-06T00:00:00.000Z",
    end: "2026-12-13T23:59:59.999Z",
    timeZone: "UTC",
    decidedBy: "quest_site",
    competing: [
      { claim: "starts_on", time: "2026-12-09T00:00:00.000Z", heldBy: [ADMIN2], ignoredBecause: "holder_not_admin", holderListedByContract: true },
      { claim: "ends_on", time: "2026-12-15T23:59:59.000Z", heldBy: [ADMIN2], ignoredBecause: "holder_not_admin", holderListedByContract: true },
    ],
  });
  assert.equal(view.open[0]!.timeLeft, "2 d 7 h");

  // the site cannot be read: the contract's list is used, and every date says it was assumed
  const down: AdminSources = { site: { url: "https://quest.example/app/members", fetchText: async () => Promise.reject(new Error("timeout")) }, contract };
  const assumed = agendaView(await read({ ...w, queries: [] }, down), { version: 1, items: {} }, SITE);
  assert.deepEqual([assumed.open[0]!.schedule.end, assumed.open[0]!.schedule.decidedBy, assumed.open[0]!.schedule.assumed], ["2026-12-15T23:59:59.999Z", "enforcer", true]);
  assert.deepEqual(assumed.open[0]!.schedule.competing?.map((c) => c.ignoredBecause), ["an_admin_holds_a_later_one", "an_admin_holds_a_later_one"]);

  // no list at all: nothing is picked — the quest is not shown as open, its schedules are candidates, nothing is new
  const none: AdminSources = { site: down.site };
  const snapNone = await read({ ...w, queries: [] }, none);
  const undecided = agendaView(snapNone, rememberSeen({ version: 1, items: {} }, snapNone, NOW.toISOString()), SITE);
  assert.deepEqual([undecided.open, undecided.priorities, undecided.new], [[], [], { entries: [], quests: [], proposals: [] }]);
  assert.equal(undecided.proposals[0]!.candidateSchedules?.length, 4);
  assert.deepEqual(undecided.membership, { checked: false, votesCount: null, note: "who the admins are is not known: a membership counts only when an admin backs it" });
  assert.deepEqual(rememberSeen({ version: 1, items: {} }, snapNone, NOW.toISOString()).items, {});

  // an admin who rescheduled without redeeming: the earlier one is ignored, and said so
  assert.deepEqual(
    otherSchedules([held("ends_on", "2026-12-13T23:59:59Z", [ADMIN]), held("ends_on", "2026-12-10T23:59:59Z", [ADMIN])], [ADMIN], null).map((o) => [o.time, o.ignoredBecause]),
    [["2026-12-10T23:59:59.000Z", "an_admin_holds_a_later_one"]],
  );
});

test("a first check, then nothing new: what the member did themselves is not news, and a read alone never marks anything as told", async () => {
  freshHome();
  const w: World = { quests: [voted()], memberBackers: [ADMIN], queries: [] };
  const first = await run(w, "2026-12-11T10:00:00.000Z");
  assert.deepEqual(w.queries.sort(), ["QuestAgendaEntries", "QuestAgendaMembership", "QuestAgendaQuests"]);
  // the two entries they vote on and the quest they vote in are not news; the third entry is
  assert.deepEqual(first.view.new, { entries: [entryId("Implement a feedback", "Empty state")], quests: [], proposals: [] });
  assert.deepEqual(first.view.membership, { checked: true, member: true, votesCount: true, backedBy: [ADMIN] });
  const q = first.view.open[0]!;
  assert.deepEqual(q.myVotes, { entries: 2, total: "0.03", lastChangedAt: "2026-12-08T19:40:01+00:00" });
  assert.deepEqual(q.entries.map((e) => [e.title, e.myVote?.side ?? null, e.myVote?.held ?? null, e.myVote?.shareOfVoice ?? null, e.isNew]), [
    ["Nest voices", "FOR", "0.02", 66.6, false],
    ["Empty state", null, null, null, true],
    ["Skill filter", "FOR", "0.01", 33.3, false],
  ]);
  assert.equal(q.entries[0]!.url, "https://work.example/Nest%20voices");
  assert.equal(q.page, `https://quest.example/app/quest/${id("Implement a feedback")}/vote`);

  // the agent crashed, or ignored the output: the next read says the same
  const again = await run(w, "2026-12-11T11:00:00.000Z");
  assert.deepEqual(again.view.new, first.view.new);
  assert.equal(again.view.open[0]!.entries[1]!.firstSeenAt, "2026-12-11T10:00:00.000Z");

  // told: nothing new, no priority, across runs (the memory is on disk)
  assert.deepEqual(tell(again.at, "2026-12-11T11:00:05.000Z").sort(), [entryKey(entryId("Implement a feedback", "Empty state")), entryKey(entryId("Implement a feedback", "Nest voices")), entryKey(entryId("Implement a feedback", "Skill filter")), questKey(id("Implement a feedback"))].sort());
  const quiet = await run(w, "2026-12-11T12:00:00.000Z");
  assert.deepEqual([quiet.view.new, quiet.view.priorities], [{ entries: [], quests: [], proposals: [] }, []]);
  assert.equal(loadAgenda(13579, MEMBER).items[questKey(id("Implement a feedback"))]!.toldAt, "2026-12-11T11:00:05.000Z");
  assert.deepEqual(tell(quiet.at, "2026-12-11T12:00:05.000Z"), []);
});

test("one new entry on a quest the member voted in comes first, flagged as submitted after their last vote", async () => {
  freshHome();
  const quest = voted();
  const proposal: QuestSpec = { title: "Builder starter kit", at: "2026-12-05T04:33:00+00:00" };
  const w: World = { quests: [proposal, quest], memberBackers: [ADMIN], queries: [] };
  const before = await run(w, "2026-12-11T07:00:00.000Z");
  tell(before.at, "2026-12-11T07:00:10.000Z");

  // nine hours later another member has submitted an entry, and someone proposed a quest
  quest.entries!.push({ title: "Agent card balance", by: OTHER, at: "2026-12-11T16:12:18+00:00" });
  w.quests.unshift({ title: "Walk a newcomer", at: "2026-12-11T15:00:00+00:00" });
  const { view } = await run(w, "2026-12-11T16:30:00.000Z");
  const added = entryId("Implement a feedback", "Agent card balance");
  assert.deepEqual(view.new, { entries: [added], quests: [], proposals: [id("Walk a newcomer")] });
  assert.deepEqual(
    view.priorities.map((p) => [p.rank, p.kind, p.deadline, p.timeLeft]),
    [
      [1, "new_entries_where_voted", "2026-12-13T23:59:59.999Z", "2 d 7 h"],
      [2, "new_proposals", null, null],
    ],
  );
  assert.deepEqual(view.priorities[0]!.entries, [{ tripleId: added, title: "Agent card balance", submittedBy: OTHER, submittedAt: "2026-12-11T16:12:18+00:00", url: "https://work.example/Agent%20card%20balance" }]);
  assert.match(view.priorities[0]!.reason, /1 entry on "Implement a feedback".*2 of 4 entries.*1 was submitted after their last vote.*closes in 2 d 7 h/);
  const entry = view.open[0]!.entries[0]!;
  assert.deepEqual([entry.title, entry.isNew, entry.afterMyLastVote, entry.byMember, entry.myVote], ["Agent card balance", true, true, false, null]);
  assert.equal(view.open[0]!.entries.filter((e) => e.afterMyLastVote).length, 1);
  assert.deepEqual(view.priorities[1]!.proposals, [{ id: id("Walk a newcomer"), title: "Walk a newcomer" }]);
});

test("priorities: new entries where they voted, then quests closing soonest without a vote, then new entries there, then new quests and proposals", async () => {
  freshHome();
  const later: QuestSpec = { title: "Closes later", meta: session("2026-12-08T00:00:00Z", "2026-12-14T23:59:59Z"), entries: [{ title: "L1", by: OTHER, at: "2026-12-09T00:00:00+00:00" }] };
  const soon: QuestSpec = { title: "Closes tonight", meta: session("2026-12-05T00:00:00Z", "2026-12-11T23:59:59Z"), entries: [{ title: "S1", by: OTHER, at: "2026-12-09T00:00:00+00:00" }, { title: "S2", by: MEMBER, at: "2026-12-09T01:00:00+00:00" }] };
  const empty: QuestSpec = { title: "No entry yet", meta: session("2026-12-10T00:00:00Z", "2026-12-12T11:59:59Z") };
  const next: QuestSpec = { title: "Opens Monday", meta: session("2026-12-14T00:00:00Z", "2026-12-20T23:59:59Z") };
  const done: QuestSpec = { title: "Over", meta: session("2026-11-30T00:00:00Z", "2026-12-06T23:59:59Z") };
  const mineProposal: QuestSpec = { title: "My own proposal", by: MEMBER };
  const backed: QuestSpec = { title: "A proposal I back", stake: "0.5" };
  const w: World = { quests: [later, voted(), { title: "A proposal" }, soon, empty, next, done, mineProposal, backed], queries: [] };
  const { view } = await run(w, NOW.toISOString());

  assert.deepEqual(view.open.map((q) => q.title), ["Closes tonight", "No entry yet", "Implement a feedback", "Closes later"]);
  assert.deepEqual(
    view.priorities.map((p) => [p.rank, p.kind, p.quest?.title ?? null, p.timeLeft]),
    [
      [1, "new_entries_where_voted", "Implement a feedback", "2 d 7 h"],
      [2, "closing_without_vote", "Closes tonight", "7 h 29 min"],
      [3, "closing_without_vote", "No entry yet", "19 h 29 min"],
      [4, "closing_without_vote", "Closes later", "3 d 7 h"],
      [5, "new_entries", "Closes tonight", "7 h 29 min"],
      [6, "new_entries", "Closes later", "3 d 7 h"],
      [7, "new_quest", "Closes tonight", "7 h 29 min"],
      [8, "new_quest", "No entry yet", "19 h 29 min"],
      [9, "new_quest", "Closes later", "3 d 7 h"],
      [10, "new_quest", "Opens Monday", null],
      [11, "new_proposals", null, null],
    ],
  );
  assert.ok(view.priorities.every((p) => p.reason.length > 0 && (p.kind === "new_proposals" || p.kind === "new_quest" ? true : p.deadline !== null)));
  assert.match(view.priorities[1]!.reason, /closes in 7 h 29 min and the member has no vote on it \(2 entries to vote on\)/);
  assert.match(view.priorities[2]!.reason, /no entry yet/);
  // the member's own entry is not news to them; nor their own proposal, nor one they already back
  assert.deepEqual(view.priorities[4]!.entries!.map((e) => e.title), ["S1"]);
  assert.deepEqual(view.priorities[10]!.proposals!.map((p) => p.title), ["A proposal"]);
  assert.deepEqual(view.proposals.map((p) => [p.title, p.byMember, p.myStake?.side ?? null, p.isNew]), [
    ["A proposal", false, null, true],
    ["My own proposal", true, null, false],
    ["A proposal I back", false, "FOR", false],
  ]);
  assert.deepEqual([view.upcoming.map((q) => [q.title, q.startsAt, q.startsIn]), view.past], [[["Opens Monday", "2026-12-14T00:00:00.000Z", "2 d 7 h"]], 1]);
  // not a member (no claim): the votes are not counted, and it is said
  assert.deepEqual([view.membership.checked, view.membership.votesCount], [true, false]);
  // entries are read only for the open quests
  assert.equal(w.queries.filter((q) => q === "QuestAgendaEntries").length, 4);
});

test("told through a read: what a later read found stays new", async () => {
  freshHome();
  const quest: QuestSpec = { title: "Closes later", meta: session("2026-12-08T00:00:00Z", "2026-12-14T23:59:59Z"), entries: [{ title: "E1", by: OTHER, at: "2026-12-09T00:00:00+00:00" }] };
  const w: World = { quests: [quest], queries: [] };
  const first = await run(w, "2026-12-11T10:00:00.000Z");
  // an entry arrives, and a second read sees it, before the agent records that the member was told about the first read
  quest.entries!.push({ title: "E2", by: OTHER, at: "2026-12-11T10:30:00+00:00" });
  await run(w, "2026-12-11T10:31:00.000Z");
  tell(first.at, "2026-12-11T10:32:00.000Z");
  const { view } = await run(w, "2026-12-11T10:33:00.000Z");
  assert.deepEqual(view.new, { entries: [entryId("Closes later", "E2")], quests: [], proposals: [] });
  // a proposal that gets scheduled is news again, as a quest
  w.quests.push({ title: "Was a proposal" });
  const asProposal = await run(w, "2026-12-11T11:00:00.000Z");
  assert.deepEqual(asProposal.view.new.proposals, [id("Was a proposal")]);
  tell(asProposal.at, "2026-12-11T11:00:01.000Z");
  w.quests[1]!.meta = session("2026-12-12T00:00:00Z", "2026-12-18T23:59:59Z");
  const scheduled = await run(w, "2026-12-11T12:00:00.000Z");
  assert.deepEqual([scheduled.view.new.quests, scheduled.view.new.proposals], [[id("Was a proposal")], []]);
  assert.ok(loadAgenda(13579, MEMBER).items[proposalKey(id("Was a proposal"))]!.toldAt);
  delete process.env.INTUITION_HOME;
});

test("time left reads in days, hours and minutes", () => {
  assert.deepEqual([timeLeft(2 * 86_400_000 + 7.5 * 3_600_000), timeLeft(5 * 3_600_000 + 12 * 60_000), timeLeft(43 * 60_000 + 59_000), timeLeft(-5)], ["2 d 7 h", "5 h 12 min", "43 min", "0 min"]);
});
