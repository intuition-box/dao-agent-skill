# Quest agenda: what is open for the member, what is new, what comes first

For a member of the intuition.box DAO who has a Quest setup (`operations/agent-setup-quest.md`). The
claims behind it are in `reference/quest-ontology.md`.

**The rule this page exists for: never answer about quests, entries or votes from earlier in the
conversation. Read again.** Other members submit entries, vote and schedule quests while you talk. An
answer built on a read from nine hours ago, or nine minutes ago, misses them. `quest-agenda` is the
read; it is cheap and read-only. Do not rebuild it with your own GraphQL queries.

```bash
node <skill>/delegation/run.mjs quest-agenda --chain testnet
```

One JSON object on stdout. Without `--account` it uses the wallet of the Quest setup on record
(`no_ceiling`: there is no Quest setup, say nothing). Read-only on the chain and the graph: graph
queries, two kinds of `eth_call`, one GET of the Quest site's Members page. It only updates the local
memory of what was seen.

## When to run it

- **At the start of every interaction**, with `quest-voices`, whatever the member asked.
- **Again, fresh, whenever the member asks** "what's next", "anything to do", "what's new", "where do I
  stand", or anything about a quest, an entry, a deadline or their votes — even if you ran it earlier
  in the same conversation.
- **Before a vote** you place for them, to read the entries and their current positions.

## What it returns

```json
{ "status": "ok", "chain": "testnet", "wallet": "0x…", "checkedAt": "2026-12-11T16:27:05.732Z",
  "questUrl": "https://…/app/profile",
  "admins": { "source": "quest_site", "addresses": ["0x…"], "assumed": false, "note": "…" },
  "membership": { "checked": true, "member": true, "votesCount": true, "backedBy": ["0x…"] },
  "open": [ {
      "id": "0x…", "title": "Implement a feedback", "url": "https://… (the brief)", "page": "https://…/app/quest/0x…/vote",
      "reward": "250 USDC", "endsAt": "2026-12-13T23:59:59.999Z", "timeLeft": "2 d 7 h",
      "schedule": { "start": "…", "end": "…", "timeZone": "UTC", "decidedBy": "quest_site",
        "competing": [ { "claim": "ends_on", "time": "…", "heldBy": ["0x…"], "ignoredBecause": "holder_not_admin", "holderListedByContract": true } ] },
      "isNew": false, "myVotes": { "entries": 2, "total": "0.0298", "lastChangedAt": "…" },
      "entryCount": 10, "newEntries": ["0x…"],
      "entries": [ {
          "tripleId": "0x…", "counterTripleId": "0x…", "title": "…", "url": "https://… (the deliverable)", "description": "…",
          "submittedBy": "0x…", "byMember": false, "submittedAt": "…",
          "myVote": { "side": "FOR", "held": "0.0199", "shareOfVoice": 66.8 },
          "isNew": true, "firstSeenAt": "…", "afterMyLastVote": true } ] } ],
  "upcoming": [ { "id": "0x…", "title": "…", "startsAt": "…", "startsIn": "2 d 7 h", "isNew": true } ],
  "proposals": [ { "id": "0x…", "tripleId": "0x…", "title": "…", "proposedBy": "0x…", "byMember": false,
      "myStake": { "side": "FOR", "held": "0.0198" }, "isNew": false } ],
  "past": 1,
  "new": { "entries": ["0x…"], "quests": [], "proposals": [] },
  "priorities": [ { "rank": 1, "kind": "new_entries_where_voted", "quest": { "id": "0x…", "title": "…" },
      "deadline": "2026-12-13T23:59:59.999Z", "timeLeft": "2 d 7 h",
      "entries": [ { "tripleId": "0x…", "title": "…", "submittedBy": "0x…", "submittedAt": "…", "url": "…" } ],
      "reason": "1 entry on \"Implement a feedback\" the member has not been told about, and they already vote on this quest (2 of 10 entries): 1 was submitted after their last vote, so their split was made without it. Voting closes in 2 d 7 h" } ],
  "toldCommand": "quest-agenda --chain testnet --account 0x… --told 2026-12-11T16:27:05.732Z",
  "next": "…" }
```

- `open`: the quests whose session is open now, soonest to close first. `endsAt` is the session's last
  instant; `timeLeft` is counted from `checkedAt`. `entries` are newest first.
- `entries[].myVote`: the member's own position on the entry — the side, what it is worth now in TRUST
  (`held`), and its part of everything they staked on this quest (`shareOfVoice`, percent). `null`: no
  vote on it. A vote the agent placed for them under their limits is theirs and shows here.
  `tripleId` (FOR) and `counterTripleId` (AGAINST) are the terms a vote deposits on.
- `afterMyLastVote`: the entry was submitted after the member last changed their votes on this quest.
  Their split was decided without it.
- `upcoming`: scheduled, not open yet. `proposals`: quests no admin has scheduled; the member can
  support or oppose them (`myStake`), which schedules nothing. `past`: how many quests are over.
- `membership.votesCount`: only members' votes enter a quest's result. `false`: say so before they
  vote — their stakes are real and shown, and do not count. `checked: false`: not checked, with why.
- `isNew`, `new`, `priorities`, `next`: below.

## Which quests are open, and which schedule counts

The rule is the Quest app's (`packages/core/src/quests/schedule.ts`, `resolveQuestSchedule`): a quest's
dates are the latest `starts_on` and `ends_on` timestamps **an admin holds shares on**; a start without
an end lasts seven days; older quests carry pinned whole days an admin created (`timeZone: "local"`:
read in this machine's timezone, as the app reads them in the visitor's). No such claim: a proposal.

Who the admins are is a setting of the app (`VITE_QUEST_ADMINS`), not something the graph holds. The
command takes the list, in this order, and says which in `admins.source`:

| `admins.source` | Where the list comes from | What to do |
|---|---|---|
| `quest_site` | the approvers on the Members page of the member's Quest site (`<quest site>/app/members`) — the list the app itself uses | nothing: the dates are the app's |
| `flag` | `--admins 0x…,0x…` | nothing: you were given them |
| `enforcer` | **assumed**: the Quest site could not be read, so the wallets the `QuestVoteEnforcer` contract lists (`isAdmin`) are used. The app does not read that list, and it can differ | every `schedule` carries `assumed: true`. When a date matters, tell the member it is assumed and why (`admins.note`) |
| `unknown` | nothing could be read | nothing is decided: `open` is empty, every quest is listed under `proposals` with its `candidateSchedules`, nothing is new. Say what is listed and that you cannot tell which quest is open; ask the member for the approvers on the Members page and run again with `--admins` |

**Competing schedules.** Anyone can create a `starts_on` or `ends_on` claim and stake on it. When
somebody holds a schedule that did not give the quest's dates, it is listed in `schedule.competing`
(for a proposal: `ignoredSchedules`), with who holds it and why it is ignored: `holder_not_admin`, or
`an_admin_holds_a_later_one`. `holderListedByContract: true` means the holder is an admin for the
contract and not for the app: the two lists disagree. **Give the dates in `schedule.start` and
`schedule.end`; never pick between schedules yourself.** If the member asks about the other dates, say
who holds them and that the app ignores them.

## New, and told

`isNew` means **the member has not been told yet**. It is kept in a local memory
(`~/.intuition/delegations/<chainId>/<wallet>/quest-agenda.json`): per entry, quest and proposal, when
it was first seen (`firstSeenAt`) and when the member was told (`toldAt`).

- What the member did themselves is never new: an entry they submitted, an entry or a quest they hold
  a vote on, a proposal they made or staked on.
- A proposal that gets scheduled is new again, as a quest.
- On the **first check** for a wallet nothing was ever told, so everything open is new. `next` says so:
  keep it to the open quests and the entries marked `afterMyLastVote`, and give the rest as counts.

**A read never marks anything as told.** Only this does, after you told the member:

```bash
node <skill>/delegation/run.mjs quest-agenda --chain testnet --told <checkedAt of that read>
```

(`toldCommand` gives it ready to run.) It marks everything that read listed, and nothing a later read
found: an entry that arrived in between stays new.

Why it works this way: if "told" were recorded when the command runs, an agent that crashes, runs out of
turn, or does not use the output would lose the news for good — the member would never hear of the
entry. So seeing and telling are two steps, and the failure goes the safe way: an agent that tells the
member and forgets to record it repeats itself once; it never stays silent.

- Run `--told` once your message to the member says it, in the same turn. Not before you know what you
  will write.
- **Do not record what you did not say.** If you only mentioned part of `new` and gave the rest as a
  count ("and six older entries"), that is told. If you said nothing, do not run it.
- `--told` with a time no read was made at is refused (`bad_argument`).

## What to say

`priorities` is the order, each with a `reason` and its `deadline`:

1. `new_entries_where_voted` — new entries on a quest the member already votes in: their split may now
   be stale. The entries submitted after their last vote come first.
2. `closing_without_vote` — open quests where the member has no vote, soonest to close first.
3. `new_entries` — new entries on those quests.
4. `new_quest`, `new_proposals` — a quest that opened or was scheduled, proposals to support or oppose.

**The member asked something else, and `new` is not empty** → say it briefly, first or last, in one or
two sentences: the title, who submitted it, the link, the deadline. Then do what they asked. Do not
turn their request into a vote discussion. Example:

> Before that: a new entry came in on "Implement a feedback", where you vote on two entries — "PR: show
> the agent key balance…" by 0xffbB…39Ce (github.com/…/pull/53). Voting closes in 2 days. Tell me if
> you want to look at it. Now, your question: …

Then `--told`.

**The member asked what is next, what is new, or what there is to do** → run it fresh and **lead with
`priorities`**, in order, each with its deadline. Then the rest if useful: where they stand on the open
quests (`myVotes`, `entries[].myVote`), the proposals. With `priorities` empty, answer from `open`:
what closes when, what they vote on. Then `--told` if `new` was not empty.

**`new` is empty and they asked something else** → say nothing about quests.

Never vote, stake or submit because of this list. It tells the member what there is; they decide. A
vote is placed on their instruction, as in `reference/quest-ontology.md` → Vote.

## Errors

| Result | What to do |
|---|---|
| `error` / `no_ceiling` | no Quest setup on record: say nothing about quests, or pass `--account` if the member gave their wallet |
| `error` / `missing_argument` | `--chain` is required; several wallets have a setup: pass `--account` |
| `error` / `bad_argument` | `--admins` is not a list of addresses, or `--told` names no read |
| `error` / `unexpected` | the indexer or the RPC did not answer: say you could not read the quests just now. **Do not fall back on what you read earlier** |

## Mainnet

The graph reads are the same on both networks (atoms are found by label), so `--chain mainnet` works.
As of December 2026 the mainnet graph holds no Quest claim — no `Intuition.box Quest` atom, no quest —
and the Quest contracts are on testnet only: on mainnet the command answers with empty lists, and the
`enforcer` source does not exist there. The Members page of a Quest site lists the admins of the
network that site runs on.

## Where each rule was verified

- Quests, schedule, status: the app's `apps/web/src/quests/use-quests.ts` (`useQuests`,
  `questSchedule`) and `packages/core/src/quests/schedule.ts` (`heldTimestamp`,
  `resolveQuestSchedule`); the proposals are the quests with status `proposed`
  (`apps/web/src/routes/proposals.tsx`).
- Entries and the wallet's positions: `apps/web/src/quests/use-quest-triples.ts`,
  `packages/core/src/intuition/queries.ts` (`GET_TRIPLES_WITH_POSITIONS`); a position's worth:
  `packages/core/src/quests/score-standings.ts` (`wei`).
- Membership: `apps/web/src/quests/standings.ts` (`useQuestMembers`).
- Admins: `apps/web/src/lib/constants.ts` (`QUEST_ADMINS`, from `VITE_QUEST_ADMINS`), rendered by
  `apps/web/src/routes/members.tsx` ("Approvers"); the contract's own list:
  `contracts/src/QuestVoteEnforcer.sol` (`isAdmin`).
- Read back from the live testnet graph in December 2026: a quest with two held schedules, one by the
  app's admin and one by a wallet only the contract lists; the app's dates came out.
