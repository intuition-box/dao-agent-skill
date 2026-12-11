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
   The admins are not on the graph: see "Admins" below.
4. **Never create a duplicate.** Search for the quest, entry or nomination first; if the claim exists,
   stake on it instead of creating it again.
5. **Read fresh.** What is open, which entries exist and how the member voted change while you talk:
   run `quest-agenda` (`operations/quest-agenda.md`) each time; never answer from an earlier read.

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

Nothing on the graph says who the admins are: the list is a setting the Quest app is built with
(`VITE_QUEST_ADMINS`). The app shows it on its **Members page, as "approvers"**
(`<quest site>/app/members`), and `quest-agenda` reads it from there: its output names the list it used
(`admins.source`, `admins.addresses`). The `QuestVoteEnforcer` contract keeps a list of its own
(`isAdmin(address)`), meant to be the same; on testnet in December 2026 it is not — the contract lists a
wallet the app does not. `quest-agenda` uses the contract's list only when the site cannot be read, and
then marks every date as assumed.

So whenever an answer depends on who the admins are — is this quest scheduled or still a proposal, which
of two schedules counts, is this account a member yet, does this reward count — take it from
`quest-agenda` (`operations/quest-agenda.md`), which applies the app's rule and lists the schedules it
ignored. Do not guess from who staked or who created the claim, and never pick between two schedules
yourself. With `admins.source: "unknown"`, say what you can see (the claim exists, these accounts hold
shares on it) and that it counts only if one of them is an admin, which the member can check on the
Members page; or ask the member for the admins' addresses and pass them with `--admins`.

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
  app's vote delegation between members: see "Vote delegation" below.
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

## Vote delegation

A member can delegate their voice to other members, and pass on the voices they carry. What the agent
does with that — check for new carried voices at each interaction, relay them with the member's yes —
is in `operations/quest-delegation.md`. Testnet (13579) only: the contracts are not deployed on mainnet.

### The accounts

Each wallet has two smart accounts (MetaMask Delegation Framework 1.3.0), at addresses that follow from
the wallet alone (SimpleFactory CREATE2):

- a **voting account** — a `HybridDeleGator` owned by the wallet, empty salt: holds the voting budget;
- a **delegation account** — a `MultiSigDeleGator`, `initialize([wallet], 1)`, salt
  `keccak256("quest.delegation-manager.v<n>")`, `n` from 1 to 5; the active one is the one the wallet's
  live manager link names. Signers: the wallet, its browser keys, the agent key when the member adds it.

### The chain of a voice

Each link is a signed delegation of the framework, with a `QuestVoteEnforcer` caveat
(`0xEF4bf8cD70729BD1121011D25b58830fD52328C6` on 13579) and, only with an expiry, a `TimestampEnforcer`:

| Link | delegator → delegate | `authority` | Enforcer terms | Signed by |
|---|---|---|---|---|
| **manager link** | the owner's voting account → their delegation account | root | 128 bytes: wallet, domain, cap per quest, the delegation account | the wallet |
| **delegation** | the owner's delegation account → the delegate's delegation account | the manager link's hash | 160 bytes: the owner's wallet, domain, cap per quest, zero, the hash of the delegate's manager link (zero while they have none) | a signer of the owner's delegation account |
| **relay** | the carrier's delegation account → the next delegate's | the hash of the delegation or relay the carrier received | 160 bytes: the **owner's** wallet, same domain (or one quest of it), a cap at most the parent's, zero, the next delegate's manager link hash | a signer of the carrier's delegation account |

The domain is the collection atom `Intuition.box Quest` ("every quest") or one quest's atom.

### How it is published

| Fact | Claim | Notes |
|---|---|---|
| A delegation or a relay | `(Thing, delegates to, account atom of the delegate's wallet)` | the Thing is pinned; `name` = `Quest delegation <hash>` or `Quest relay <hash>` |
| A manager link | `(account atom of the wallet, has delegation manager, Thing)` | `name` = `Quest manager link <hash>` |

The Thing's `description` is the payload, a JSON string:

```json
{"type":"quest-delegation","version":2,"chainId":13579,"kind":"delegation|relay|manager-link",
 "from":"<wallet that signs: the owner, or the carrier for a relay>","to":"<the delegate's wallet>",
 "delegation":{"delegate":"0x…","delegator":"0x…","authority":"0x…","caveats":[{"enforcer":"0x…","terms":"0x…"}],"salt":"0x… (32 bytes)","signature":"0x…"}}
```

`image` and `url` are empty strings. `delegates to` is resolved by label like the other predicates (the
structured atom, not a `TextObject`); `has delegation manager` is a fixed term id of the deployment.

A published row **counts** only if all of this holds:

- its creator is the `from` wallet, **or** the Quest publisher (`0x0bCA5Bd498d089e4585c6e2D02dD73AAaE28A234`
  on 13579) while it still holds a position on the triple — the publisher withdraws when a delegation is
  revoked. A claim created by anyone else, the agent's own wallet included, is ignored;
- the payload's `to` is the account the triple points at, and its `chainId` is the chain;
- the delegator and delegate are delegation accounts of `from` and `to`, and the delegator account
  accepts the signature (ERC-1271);
- its whole chain can be rebuilt from published parents up to a manager link from the owner's voting
  account, every signature holds, and nothing in it is disabled on the DelegationManager.

### Reading

- **The voices a wallet carries**: the rows whose object is the wallet's account atom, each checked as
  above; the wallet's own voice and expired ones left out. The cap is the lowest of the chain.
- **A wallet's delegates**: the rows it published, or that the publisher published with it as `from`,
  of kind `delegation`. Shares are each delegate's part of the total of the caps.
- **The relays a wallet signed**: the same rows, of kind `relay`; a relay's `authority` names the carried
  voice it passes on.

`quest-voices` does all of this and returns the result; do not rebuild it by hand.

### Where each fact was verified

- Account derivation, the three kinds of terms, relay rules, the payload, the shares and the relay plan:
  ported from the Quest app's `packages/core/src/delegation/` (`delegation-account.ts`,
  `voting-account.ts`, `quest-vote-enforcer.ts`, `delegations.ts`, `publication.ts`, `relay-plan.ts`,
  `delegate-split.ts`) and held to it by test vectors produced by running the app's own functions
  (`delegation/test/quest-voice-vectors.json`).
- Addresses, the collection atom, the publisher and the `has delegation manager` id: the app's
  `packages/core/deployments/13579.json`.
- The published shape and the reading rules: the app's `published-delegations.ts` and
  `carried-voices.ts`; read back from the live testnet graph in December 2026 (real delegations and
  relays created by the publisher decode and verify with the skill's readers; `delegates to` is term
  `0x8a53de18114cfd3e03e7550b92afb221ad4dc8a78b98291bfc7653b3ee3e2f08` there, a Thing).
- Signing and revoking as a signer of the delegation account: a fork of testnet
  (`delegation/test/e2e-quest-delegation.ts`).
- What the enforcer refuses (withdrawals, other receivers, non-quest terms): the app's
  `how-it-works/security` page — not re-verified by this skill.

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

**For what is open, a quest's entries and the member's votes, run `quest-agenda`**
(`operations/quest-agenda.md`): it sends the queries below, applies the schedule and membership rules,
and remembers what the member was told. The filters are here for what it does not cover (a past quest,
every nomination) and for checking.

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
| See the voices the member carries; relay them to their delegates; revoke those relays | the agent key as a signer of the member's delegation account (the check itself needs nothing) | none: `operations/quest-delegation.md` |
| Choose delegates, revoke the member's own delegations, vote with a carried voice | — | not by the agent for now: done in the member's Quest profile |
| Schedule a quest, set a reward, approve a member | an admin's wallet | not offered: do not attempt it for a non-admin |
| Say what is open, what is new, how the member voted | nothing (read-only) | none: `operations/quest-agenda.md` |
| Say who the admins are | — | not on the graph: `quest-agenda` reads the "approvers" of the app's Members page and names the list it used |

Before a write, tell the member which claim will be created or staked, on which side, and for how much.
