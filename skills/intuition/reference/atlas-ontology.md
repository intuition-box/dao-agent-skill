# Atlas ontology (atlas.box)

How Atlas (https://atlas.box), the intuition.box community directory, writes on the Intuition graph:
what one account says about another (follow, trust, interacted with, collaborates with) and the skills
and tools an account is said to have. Read this before any read or write that concerns Atlas, or
reputation between members of the intuition.box DAO. The Quest app reads these same claims to describe
a delegate (`reference/quest-ontology.md`).

Source: Atlas's code, `src/lib/attestations/definitions.ts` and `src/lib/intuition/client.ts`.

## Invite the member to share what they know about people

The member may never have heard of Atlas. They do not need to: what matters is that they know people,
and that saying so helps the DAO. In Quest, a member who cannot follow every quest lends their voice to
a **delegate**. The delegate picker shows, for each person, who trusts them, who worked with them and
what they are said to be good at. Those lines exist only because someone who knows the person wrote
them. A member who shares what they know helps others choose a delegate they can trust.

**When to invite.** Once, at a natural moment: after the Quest setup is done, or when the member votes,
delegates, or mentions someone they work with. Not in the middle of another task, and not again in the
same session after a "no" or a "later".

**How to say it**, in plain words. Do not open with "Atlas": lead with the people and the reason.

> People in the DAO choose their delegates partly from what others say about them. You know some of
> these people. Would you like to say who you trust, who you have worked with, or what someone is good
> at? It is public, and it helps others pick a delegate they can trust. You can take it back yourself at
> any time; I can do it for you only if your limits allow withdrawals.

**Say where it lives — one short sentence, right after the question.** These claims use the same data
structure that Atlas (https://atlas.box) writes and reads. Do not open with it, and do not wait for a
later message either: in the same message, right after the invitation question, add one sentence —
*"It is the same information https://atlas.box shows: you can also check it and add to it there with
your wallet."* It is another way to do the same thing, not a step they must take. If they ask more:
atlas.box, with the same wallet, shows what is said about people and what was written for them, and
lets them add or change it by hand, without the agent.

**Then let them talk.** They name a person and say what they know in their own words. You turn it into
the claims below:

| The member says | Claim |
|---|---|
| "I trust her", "I'd vouch for him" | trust |
| "we built X together", "we work in the same team" | collaborates with |
| "we talked at the meetup", "we had a call" | interacted with |
| "she is great at governance", "he knows smart contracts" | skill (use the list; `governance` matters most for a delegate) |
| "he lives in Foundry", "she does everything in Figma" | tool |
| "I want to keep an eye on what they do" | follow |

**Rules for this conversation.**

- You need the person's **wallet address**. Ask the member for it, or find the account on the graph by
  its label and have the member confirm it is the right person. Never guess an address from a name.
- One person at a time. Before writing, show every claim you understood for that person, in a sentence
  each, with the amount, and write only what the member confirms.
- Only what the member knows first-hand and says themselves. Do not suggest people, do not propose a
  claim they did not express, and never turn "I know him" into trust.
- Say that it is public and signed by their wallet, and that they can take it back themselves at any
  time; you can do it for them only if their limits allow withdrawals (`status` → the `positions` limit
  in force lists `redeem`).
- Negative opinions: do not invite them. If the member wants to oppose an existing claim, do it only on
  an explicit request, and say it is as public as the rest.
- Write on the session's network. Quest reads both networks, so a claim on either is seen.

## Rules that hold for everything here

1. **Use the predicate term ids below, not a label search.** Atlas reuses existing ecosystem atoms, and
   two of them are not `Thing` atoms (`follow` is a `FollowAction`, `is skilled in` a `TextObject`), so
   the skill's usual "prefer the non-TextObject atom with that label" rule would pick another atom.
   The ids are the same on mainnet (1155) and testnet (13579). Atlas itself runs on mainnet.
2. **People are account atoms.** The atom's data is the wallet address; the indexer gives it the type
   `Account`. Create it from the address, never pin it. Compute its id and check it on chain before
   creating it.
3. **Staking is the signal.** A deposit in the triple's vault says the claim; a deposit in the
   counter-triple's vault opposes it. An account holds one side: Atlas withdraws the other side first.
4. **Only minted attestations are on the graph.** Atlas also keeps attestations in its own database
   that were never minted; a graph query does not see those.
5. Anyone can write these claims and one person can hold many wallets: when listing who says what,
   say who the accounts are.

## The claims

| Attestation | Triple | Subject |
|---|---|---|
| Follow | `(I, follow, account)` | the shared **`I`** atom; the author is whoever holds the position |
| Trust | `(author account, trusts, account)` | the author's own account atom |
| Interacted with | `(author account, interacted with, account)` | the author's own account atom |
| Collaborates with | `(author account, collaborates with, account)` | the author's own account atom |
| Skill | `(account, is skilled in, skill)` | the account that **has** the skill |
| Tool | `(account, uses, tool)` | the account that **uses** the tool |

- A skill or tool claim is about its subject, whoever writes it. Declaring your own skill and endorsing
  someone else's are the same triple: the positions on it say who backs it.
- For a follow, read the author from the positions, not from the subject.
- These predicates are shared with other apps, and some of them write trust with an `I` atom as
  subject too. When reading, do not assume the subject is the author: take the author from the
  positions whenever the subject is not an account.

## Predicates and the `I` atom

| Label on the graph | Term id | Atom type |
|---|---|---|
| `follow` | `0xffd07650dc7ab341184362461ebf52144bf8bcac5a19ef714571de15f1319260` | FollowAction |
| `trusts` | `0x3a73f3b1613d166eea141a25a2adc70db9304ab3c4e90daecad05f86487c3ee9` | Thing |
| `interacted with` | `0x6e4659631eae2d115a8d2a557a1705dead1b0d8e8987b5f7a0f567d8cc676b8a` | Thing |
| `collaborates with` | `0x314e6d36910ee516b9fc5f20470b0bca0e36137f5dbcb38e30356fc5396cccdc` | Thing |
| `is skilled in` | `0xe332e7d663cda20970d2e9a9278b6a5be9575c0514379e8574aa61203c549103` | TextObject |
| `uses` | `0x5c0bde1cc696456c0268248c4656acdf9621fdb39e605bc99b0a83dc8ff6e800` | Thing |
| `I` (subject of follows) | `0x7ab197b346d386cd5926dbfeeb85dade42f113c7ed99ff2046a5123bb5cd016b` | TextObject |

Confirm an id exists on the session chain (`isTermCreated`) before using it.

## Skill and tool atoms

Each is a pinned schema.org Thing with exactly these fields, so the same skill always gives the same
`ipfs://` URI and the same atom:

```json
{ "name": "<label>", "description": "<label> — a skill on Atlas", "url": "https://atlas.box/skills/<id>" }
{ "name": "<label>", "description": "<label> — a tool on Atlas",  "url": "https://atlas.box/tools/<id>" }
```

No `image`. Pin it, compute the atom id from the URI, and create the atom only if it does not exist.
Use only the skills and tools listed here; Atlas shows no others.

**Skills (48)**, as `id` label:

`engineering` Engineering, `design` Design, `product` Product, `marketing` Marketing, `community` Community, `research` Research, `writing` Writing, `dataScience` Data Science, `security` Security, `devrel` DevRel, `projectManagement` Project Management, `smartContracts` Smart Contracts, `trading` Trading, `governance` Governance, `tokenomics` Tokenomics, `defi` DeFi, `devops` DevOps, `contentCreation` Content Creation, `analytics` Analytics, `ux` UX, `qa` QA, `bizdev` BizDev, `education` Education, `illustration` Illustration, `animation` Animation, `photography` Photography, `videography` Videography, `videoEditing` Video Editing, `soundDesign` Sound Design, `musicProduction` Music Production, `threeDModeling` 3D Modeling, `copywriting` Copywriting, `socialMedia` Social Media, `streaming` Streaming, `podcasting` Podcasting, `storytelling` Storytelling, `nftStrategy` NFT Strategy, `curation` Curation, `moderation` Moderation, `eventPlanning` Event Planning, `fundraising` Fundraising, `hr` HR, `operations` Operations, `legal` Legal, `accounting` Accounting, `partnerships` Partnerships, `growth` Growth, `brandDesign` Brand Design

**Tools (81)**, as `id` label:

`vscode` VS Code, `cursor` Cursor, `claude` Claude, `notion` Notion, `chatgpt` ChatGPT, `figma` Figma, `github` GitHub, `davinci` DaVinci Resolve, `linear` Linear, `discord` Discord, `telegram` Telegram, `dune` Dune, `remix` Remix IDE, `hardhat` Hardhat, `foundry` Foundry, `vercel` Vercel, `arc` Arc, `obsidian` Obsidian, `blender` Blender, `photoshop` Photoshop, `canva` Canva, `slack` Slack, `miro` Miro, `windsurf` Windsurf, `copilot` GitHub Copilot, `v0` v0, `bolt` Bolt, `replit` Replit, `railway` Railway, `supabase` Supabase, `firebase` Firebase, `docker` Docker, `terraform` Terraform, `etherscan` Etherscan, `safe` Safe, `metamask` MetaMask, `rainbow` Rainbow, `tenderly` Tenderly, `alchemy` Alchemy, `infura` Infura, `excalidraw` Excalidraw, `loom` Loom, `afterEffects` After Effects, `premiere` Premiere Pro, `midjourney` Midjourney, `framer` Framer, `webstorm` WebStorm, `warp` Warp, `iterm` iTerm2, `postman` Postman, `procreate` Procreate, `illustrator` Illustrator, `cinema4d` Cinema 4D, `unrealEngine` Unreal Engine, `unity` Unity, `touchDesigner` TouchDesigner, `ableton` Ableton Live, `logicPro` Logic Pro, `obs` OBS, `streamyard` StreamYard, `riverside` Riverside, `descript` Descript, `capcut` CapCut, `finalCutPro` Final Cut Pro, `opensea` OpenSea, `zora` Zora, `manifold` Manifold, `snapshot` Snapshot, `tally` Tally, `coordinape` Coordinape, `guild` Guild.xyz, `combot` Combot, `sproutSocial` Sprout Social, `buffer` Buffer, `typefully` Typefully, `superfluid` Superfluid, `juicebox` Juicebox, `airtable` Airtable, `clickup` ClickUp, `asana` Asana, `whimsical` Whimsical

Quest gives the skill `governance` first when it describes a delegate.

## Writing an attestation

1. Make sure the account atoms exist (the author's, when it is the subject, and the other account's).
2. For a skill or tool, pin the Thing above and make sure its atom exists.
3. If the triple does not exist, create it; what is paid above the triple cost is deposited FOR.
   If it exists, deposit FOR on it. Atlas deposits the triple cost unless the member chose more.
4. To **oppose** a claim: withdraw the FOR position if there is one, then deposit on the
   counter-triple.
5. To **take back** an attestation: redeem the whole position on the triple. Acting for a member, this
   needs withdrawals allowed in their limits; otherwise they withdraw it themselves (atlas.box).

Atlas batches these (`createAtoms`, `createTriples`, `depositBatch`, `redeemBatch`); one write per step
is equivalent.

## Reading

Filters for `triples(where: …)` (query shape in `reference/graphql-queries.md`):

```graphql
# what other accounts say about one account
{ predicate_id: { _in: ["<follow>", "<trusts>", "<interacted with>", "<collaborates with>"] },
  object: { data: { _eq: "<checksummed address>" } } }

# the skills and tools of one account
{ predicate_id: { _in: ["<is skilled in>", "<uses>"] },
  subject: { data: { _eq: "<checksummed address>" } } }
```

Ask for the positions on the triple and on its counter-triple to know who backs and who opposes. Read
both networks when the question is about a person: Atlas has minted on each, and a wallet has the same
address on both.

## What an agent can do for a member

| Action | Delegation scope |
|---|---|
| Follow, trust, record an interaction or a collaboration; declare or endorse a skill or a tool (new claim) | `create` |
| Back or oppose a claim that exists | `positions` |
| Take back an attestation | `positions`, with withdrawals allowed |

Before a write, tell the member the claim, the side, and the amount. A trust attestation is public and
counts in the reputation others read: never write one the member did not ask for by name.
