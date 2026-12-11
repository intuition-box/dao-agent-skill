# Quest ontology (intuition.box DAO)

How the Quest app of the intuition.box DAO (https://quest.dao.intuition.box) writes on the Intuition
graph: quests, quest proposals, entries, votes, and member nominations. Read this before any read or
write that concerns Quest. The app keeps no data of its own: everything below is atoms, triples and
stakes, so an agent that writes the same claims does exactly what the app does.

Use it with the rest of the skill: find atoms as in SKILL.md → "Finding canonical atoms", pin as in
`reference/schemas.md`, write as in `operations/` (or `operations/delegated-write.md` when acting for a
member).

## Rules that hold for everything here

1. **Find atoms by label, never by a hard-coded id.** Among atoms with the exact label, take the one
   whose `type` is not `TextObject`. If none exists, pin `{ "name": "<label>" }` and create it.
2. **Staking is voting.** A deposit in a triple's vault is FOR; a deposit in its counter-triple's vault
   (`counter_term_id`) is AGAINST. This holds for entries, proposals and nominations alike.
3. **Some claims count only when an admin backs them** (schedule, reward, membership). An agent that
   creates one of these changes nothing. Do not create them unless the member is an admin and asks.
   You cannot list the admins yourself: see "Admins" below.
4. **Never create a duplicate.** Search for the quest, entry or nomination first; if the claim exists,
   stake on it instead of creating it again.

## The claims

| Claim | Who creates it | What makes it count | Meaning |
|---|---|---|---|
| `(quest, best of, Intuition.box Quest)` | anyone | existing | A quest. Until an admin schedules it, it is a **proposal**; stakes FOR / AGAINST rank proposals |
| `(entry, best of, quest)` | anyone, during the quest's session | existing | An **entry** to the quest. Stakes FOR / AGAINST on it are the **votes** |
| `(quest, starts_on, <unix time>)` | an admin | an admin holds shares on it | The quest's start |
| `(quest, ends_on, <unix time>)` | an admin | an admin holds shares on it | The quest's end, its last second |
| `(quest, total cash prize, <amount ticker>)` | an admin | an admin created it | The reward, e.g. `250 USDC` |
| `(account, is member of, intuition.box)` | anyone | an admin holds a FOR stake on it | A **member nomination**; once an admin backs it, the account is a member |

There is one predicate for both levels, `best of`: entry → quest, quest → collection.

## The atoms

| Atom | Form | Notes |
|---|---|---|
| Quest | pinned schema.org Thing: `name`, `description`, `url`, optional `image` | `url` is the public brief (a GitHub issue, a Discord post, a document) |
| Entry | pinned schema.org Thing: `name`, `description`, `url`, optional `image` | `url` is the deliverable (a pull request, a video, an article) |
| `Intuition.box Quest` | pinned Thing | the collection, object of every quest claim |
| `best of`, `starts_on`, `ends_on`, `total cash prize` | pinned Things | the predicates |
| Start and end times | **plain text**, the unix time in seconds, no leading zeros | the one exception to pinning: a contract reads them. **Read the time from the atom's `data`, never from its `label`**: the graph labels a plain-text timestamp atom "json object" |
| Account | its data is the **checksummed address** | subject of a nomination; not pinned |
| `is member of`, `intuition.box` | pinned Things | the app also reads `is a member of` and `Intuition Box`; write the first wording |

On Intuition testnet (13579), for checking what the label search returns — still resolve by label:

| Label | Term id |
|---|---|
| `Intuition.box Quest` | `0xae2a10b4b578a90f843ca9b13ec2d6ee5471e0d67d9290852717e60ecab68659` |
| `best of` | `0xda00c8b305eda3350956f78c2d14b6cd7d794cadac6d2bb23d4d425abf002313` |
| `starts_on` | `0x2cb1ffb607e726d6e4b375acc63c114b6b9f84d8eae1a2da64cfa6d5de308d5c` |
| `ends_on` | `0xe8fc2097d0de4dbc436cd0a1a3e89e9e7da875cf9d86c99a5ced86b15f5477d6` |

## Quests and proposals

- **Proposal**: its claim `(quest, best of, Intuition.box Quest)` exists and no admin holds shares on a
  `starts_on` and an `ends_on` claim for it.
- **Scheduled quest**: an admin holds shares on both. Its **session** runs from `starts_on` to `ends_on`
  (UTC, one week). Entries are submitted and votes count during the session.
- Anyone can create a competing schedule triple; it is ignored. Read a quest's dates only from triples
  an admin holds shares on.
- The date itself is the object atom's **`data`** (the unix time in seconds, as text). Its `label` is
  not the date: for these plain-text atoms the graph's label reads "json object". Ask for `object { data }`
  and convert that; if `data` is not a whole number of seconds, say you could not read the date.

### Admins

The skill cannot list the admins from the chain or the graph: nothing written there says who they are.
The Quest app lists them on its **Members page, as "approvers"** (https://quest.dao.intuition.box).

So whenever an answer depends on who the admins are — is this quest scheduled or still a proposal, which
of two schedules counts, is this account a member yet, does this reward count — do not guess from who
staked or who created the claim. Say what you can see (the claim exists, these accounts hold shares on
it) and that it counts only if one of them is an admin, which the member can check on the Members page;
or ask the member for the admins' addresses and work from those for the session.

### Propose a quest

Fields the app asks for: title (3 to 80 characters), what to do (one or two sentences, 11 to 600
characters), the full link to a public brief, optionally a cover image link. The brief should exist
before the proposal: it states the rules, the expected work and how entries are assessed.

1. Search for a proposal with the same title or brief; stop if one exists.
2. Pin the quest: `{ "name": <title>, "description": <what to do>, "url": <brief>, "image": <cover> }`.
3. Create the quest atom from the `ipfs://` URI.
4. Create the triple `(quest, best of, Intuition.box Quest)`.

Show the member the claim before writing: *their quest* — "best of" — "Intuition.box Quest". Once
indexed it is listed at `/app/proposals`.

### Support or oppose a proposal

Deposit on the proposal's triple (FOR) or on its counter-triple (AGAINST). Stakes approve nothing: they
show the admins what people want. Only an admin schedules.

## Entries and votes

### Submit an entry

Only while the quest's session is open.

1. Pin the entry: `{ "name", "description", "url": <the deliverable>, "image"? }`.
2. Create the entry atom, then the triple `(entry, best of, quest)` — the object is the **quest atom**,
   not the collection.

### Vote

Deposit FOR or AGAINST on `(entry, best of, quest)` during the session.

- A wallet's **voice** on a quest is everything it staked FOR and AGAINST that quest's entries. Each
  voice weighs 1 whatever the amounts: the stakes are normalised to sum to 1, so what matters is how a
  wallet spreads its stake between entries, not how much it stakes.
- Only **members'** voices pick the three winners. Anyone else's votes are real stakes and are shown,
  but do not enter the result.
- An agent acting for a member under a delegation deposits **as the member's wallet** (receiver = the
  wallet): it is the member's own vote, valid during the whole session. This is different from the
  app's vote delegation between members, which this skill does not handle.
- Votes are positions: withdrawing one before the session ends removes it from the result.

**A vote given as a percentage** ("put 30% on this entry") can mean two things. Ask which, before
computing anything:

- **a share of their voice on that quest** — after the vote, this entry weighs that share among
  everything the wallet has staked on the quest's entries. Read the wallet's positions on every entry of
  the quest, FOR and AGAINST, at their **current asset value** (shares converted to assets, not the
  amounts once deposited); let `T` be their sum and `e` the part already on this entry and side. The
  stake `x` to add satisfies `(e + x) / (T + x) = share`, so `x = (share × T − e) / (1 − share)` — with
  nothing yet on this entry, `x / (T + x) = share`. If `T` is 0 any stake gives 100%: ask for an amount.
  If `x` comes out negative they already hold more than that share; reaching it means withdrawing, or
  staking on other entries. 100% is only possible when they hold nothing on the other entries. Tell the
  member the amount this gives, in TRUST, before staking;
- **a share of their limit** — that fraction of what the agent may still spend for them (`status` →
  the `positions` limit in force, `capLeft`).

**Taking a vote back needs withdrawals.** A vote is withdrawn with a redemption, which the agent can do
only if the member's limits allow withdrawals: `status` → `quest.scopes.positions.inForce.methods` must
list `redeem`. When it does not, **say so before placing the vote**: *"With your current limits I can
place this vote but not take it back; you can withdraw it yourself at any time, or allow withdrawals in
your Quest profile."* Then place it if they still want it.

## Member nominations

Membership is the claim `(account, is member of, intuition.box)`. The claim alone makes no member: an
account is a member while at least one admin holds a FOR stake on it.

### Nominate an account

1. Search for the claim (both wordings). If it exists, stake FOR on it instead.
2. Make sure the account atom exists: its data is the checksummed address, as a plain URI — do not pin
   it.
3. Create `(account, is member of, intuition.box)` and stake FOR on it. The app does both in one
   `createTriples` call by paying the triple cost plus the stake; the excess is deposited FOR.

### Support or oppose a nomination

Deposit FOR or AGAINST on the claim. These stakes approve no one; they show the admins who the community
wants. An agent's stake approves only if the member it acts for is an admin.

## Reading

Filters for `triples(where: …)` (see `reference/graphql-queries.md` for the query shape):

```graphql
# every quest, proposals included
{ predicate: { label: { _eq: "best of" } }, object: { label: { _eq: "Intuition.box Quest" } } }

# the entries of one quest
{ predicate: { label: { _eq: "best of" } }, object_id: { _eq: "<quest term id>" } }

# a quest's schedule and reward claims (keep those an admin holds or created)
{ subject_id: { _eq: "<quest term id>" },
  predicate: { label: { _in: ["starts_on", "ends_on", "total cash prize"] } } }

# every nomination
{ predicate: { label: { _in: ["is member of", "is a member of"] } },
  object: { label: { _in: ["intuition.box", "Intuition Box"] } },
  subject: { type: { _eq: "Account" } } }
```

Ask for `term_id`, `counter_term_id`, `creator_id` and the subject's `label`; for schedule claims also
the object's `data` (the time — its `label` reads "json object"). The GraphQL index lags the
chain by a few seconds: after a write, confirm on chain (`reference/post-write-verification.md`) before
trusting a query.

## Who a member is

What other accounts say about a member (trust, follows, skills such as `governance`) is written by
Atlas: `reference/atlas-ontology.md`.

## What an agent can and cannot do for a member

| Action | Needs | Delegation scope |
|---|---|---|
| Propose a quest, submit an entry, nominate an account | atoms and a triple created | `create` |
| Vote on entries, support or oppose a proposal or a nomination | a deposit | `positions` |
| Take back a vote or a stake | a redemption | `positions`, with withdrawals allowed in the limits — say so before placing a vote when they are not |
| Schedule a quest, set a reward, approve a member | an admin's wallet | not offered: do not attempt it for a non-admin |
| Say who the admins are | — | not possible from the chain: the app's Members page lists them as "approvers" |

Before a write, tell the member which claim will be created or staked, on which side, and for how much.
