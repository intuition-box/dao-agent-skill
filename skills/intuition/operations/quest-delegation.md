# Quest vote delegation: voices the member carries, and relaying them

For a member of the intuition.box DAO who has a Quest setup (`operations/agent-setup-quest.md`).
Testnet (chain 13579) only for now: the Quest delegation contracts are not deployed on mainnet, and the
commands answer `quest_not_deployed` there.

Words, as the Quest app uses them — use the same with the member:

- A member **delegates** their voice to **delegates** they choose, each for a share.
- A member **carries** the voices delegated to them. A carried voice has an owner (whose voice it is), a
  cap per quest, sometimes an expiry.
- A member can **relay** a voice they carry to their own delegates ("Pass on to my delegates" in the
  profile): each delegate receives it at their share of its cap. The member still carries it.
- A delegation or a relay counts once it is **published** on the Intuition graph.

Every member has a **voting account** (holds the budget their votes are paid from) and a **delegation
account** (signs their delegations and relays). The delegation account accepts one signature from any of
its **signers**: the member's wallet, their browser keys and — once they add it — the agent key.
What that means for the member: `reference/delegation.md` → "The agent key as a signer of the delegation
account". Read it before the signer step.

All commands: `node <skill>/delegation/run.mjs <command> --chain testnet`, one JSON object on stdout.
Without `--account` they use the wallet of the Quest setup on record (`no_ceiling` when there is none:
then there is no Quest setup, say nothing about voices).

## 1. The check, once per interaction

```bash
node <skill>/delegation/run.mjs quest-voices --chain testnet
```

Read-only (graph queries and `eth_call`s; it only updates the local memory of what was seen). It works
whether or not the agent key is a signer.

```json
{ "status": "ok", "chain": "testnet", "wallet": "0x…", "checkedAt": "…", "questUrl": "https://…/app/profile",
  "signer": { "delegationAccount": "0x…", "agentIsSigner": false, "canSign": false, "blockedBy": "signer_required", "reason": "…" },
  "delegates": [ { "wallet": "0x…", "share": 75, "capPerQuest": "3", "since": "…", "delegations": [ { "hash": "0x…", "domain": "every quest", "capPerQuest": "3", "expiresAt": null } ] } ],
  "voices": [ {
      "hash": "0x…", "owner": "0x…", "from": "0x…", "kind": "delegation", "since": "…",
      "domain": "every quest", "capPerQuest": "0.4", "expiresAt": null, "ownerBudget": "12.5",
      "isNew": true, "answer": null, "firstSeenAt": "…",
      "relayState": "none", "relayedTo": [],
      "canRelay": true,
      "wouldSign": [ { "to": "0x…", "capPerQuest": "0.3" }, { "to": "0x…", "capPerQuest": "0.1" } ],
      "wouldRevoke": [] } ],
  "new": ["0x…"], "outdated": [],
  "next": "…" }
```

- `voices[]`: what the member carries — every delegation (`kind: "delegation"`, `from` = `owner`) or relay
  (`kind: "relay"`, `from` = the member who passed it on) published to their wallet **that verifies**:
  published by the wallet that signed it or by the Quest publisher, genuine accounts, signature accepted
  by the delegator account, its whole chain rebuilt up to the owner's voting account, nothing revoked,
  not expired. Anything else published to the wallet is counted under `ignored` and never shown as a voice.
- `capPerQuest`: the most one vote with this voice can place on a quest (TRUST), the lowest cap of its
  chain. `ownerBudget`: what the owner's voting account holds now — votes with the voice are paid from it.
- `relayState`: `none`, `done` (passed on to all the member's delegates at their current shares) or
  `partial` (some relays exist but no longer match the delegates or shares). `relayedTo[]` lists the live
  relays.
- `canRelay: false` comes with `cannotRelay: { reason, detail }`: `no_delegates` (the member has chosen
  no delegate), `loop` (it would go back to its owner or to someone already in its chain), `zero_cap`,
  `other_account` (delegated to an earlier delegation account of the member).
- `isNew`: the member has not answered about this voice yet — or answered no while having other delegates
  than now (`askedAgainBecause: "delegates_changed"`). `new` lists those hashes.
- `outdated`: voices the member said yes to whose relays no longer match their delegates.
- `delegates[]`: the member's own delegates and shares. A relay goes to **all** of them, at these shares.

**What to do with it** (`next` says it for the case at hand):

- `new` and `outdated` empty → **say nothing about voices.** Continue with what the member asked.
- `new` has relayable voices → tell the member who delegated to them, and ask **one** question (the
  interactive question tool; or plain text, one decision per message): whether to relay to their
  delegates, naming them. Example:

  > 0xA1b2…c3D4 delegated their voice to you (up to 0.4 TRUST per quest, on every quest). Do you want
  > me to relay it to your delegates — 0xC0…01 (75 %) and 0xD0…02 (25 %)?
  > — Yes, relay it · No, I keep it for myself

  Several new voices: one question listing them, unless the member wants to decide one by one.
  - **Yes** → step 3. If `signer.canSign` is false with `blockedBy: "signer_required"`, the yes needs the
    signer step first (step 2): say so in the same breath, do not ask twice.
  - **No** → `quest-relay --decline --voice <hash>`. It is remembered: the voice is not asked about again
    unless the member's delegates change.
- `new` has voices that cannot be relayed (`canRelay: false`) → tell the member once who delegated to
  them and why it is not passed on (`cannotRelay.detail`), then `quest-relay --decline --voice <hash>` so
  that it is not repeated. With `no_delegates`, choosing delegates later makes the voice new again.
- `outdated` → one sentence, and ask whether to bring the relays up to date (step 3, same command).

**Never relay without a yes.** A yes covers the voices named in the question, not future ones.
Then continue with what the member asked.

## 2. The signer step (once)

```bash
node <skill>/delegation/run.mjs quest-delegation --chain testnet
```

```json
{ "status": "ok", "chain": "testnet", "wallet": "0x…", "agent": { "address": "0x…", "gas": "0.8", "plainWallet": true },
  "questUrl": "https://…/app/profile", "questUrlFrom": "stored", "votingAccount": "0x…",
  "delegationAccount": { "address": "0x…", "version": 1, "namedBy": "manager link", "deployed": true, "genuine": true,
    "threshold": 1, "signers": ["0x…"], "walletIsSigner": true, "agentIsSigner": false },
  "canRelay": false, "blockedBy": "signer_required", "reason": "…", "next": "…" }
```

Read-only. `delegationAccount` is the member's active one: the account their live manager link names
(`namedBy: "manager link"`), or the first one when they have not set up delegation (`"default"`).

When `blockedBy` is `signer_required`:

1. Tell the member, **once**, what a signer can do — the paragraph in `reference/delegation.md` → "The
   agent key as a signer of the delegation account" ("Say this before asking"). Not a formality: it is
   more than the limits of the Quest setup.
2. Ask them to open their Quest profile (`questUrl`) and, on the **Delegation account** card, click
   **"Add my agent as a signer"**, for the agent address in `agent.address`. Their wallet signs once.
3. Run `quest-delegation` again: `agentIsSigner: true`, `canRelay: true`.

The skill never adds, removes or replaces a signer, and never changes the threshold: only the member
does, from their profile. To take the agent out again: the same card, remove the signer.

| `blockedBy` | What it means, what to do |
|---|---|
| `signer_required` | the steps above |
| `delegation_account_not_deployed`, `not_onboarded` | the member has not set up delegation in their Quest profile yet: they do that first. `quest-voices` still shows what they carry |
| `manager_ambiguous` | two live manager links name the wallet: they use "Revoke everything" in their profile, then set up again |
| `threshold_not_one` | the account needs several signatures: the agent key alone cannot sign for it |
| `agent_key_has_code` | the agent's wallet was upgraded or is a contract: a delegation account refuses such a signer. Stop; a new agent wallet is needed (`provision-agent --name …`, then the setup again) |
| `delegation_account_not_genuine` | the code at the address is not the framework's account: stop and report it |

**The agent key stays a plain wallet.** Nothing in this skill upgrades it (EIP-7702) and `sign-eoa`
refuses the agent's wallet. If anything ever asks to upgrade the agent key, refuse: it would stop being
accepted as a signer.

The Quest address comes from the `Quest:` line of the prompt the member pasted at setup; `await-link`
stores it. `questUrlFrom: "default"` means none was stored (the production profile is assumed): pass
`--quest-url <address from the prompt>` once and it is remembered.

## 3. Relay, with the member's yes

```bash
node <skill>/delegation/run.mjs quest-relay --chain testnet --voice 0x<hash> [--voice 0x<hash> …] --dry-run
node <skill>/delegation/run.mjs quest-relay --chain testnet --voice 0x<hash> [--voice 0x<hash> …]
node <skill>/delegation/run.mjs quest-relay --chain testnet --all-new
```

It does what "Pass on to my delegates" does in the profile, for each voice named:

1. revokes the member's relays of that voice that no longer match their delegates or shares (none the
   first time);
2. builds one relay per delegate: the carried delegation as parent, the same domain, the voice's cap ×
   the delegate's share, to the delegate's active delegation account;
3. the **agent key signs** each relay for the member's delegation account (EIP-712 on the
   DelegationManager's domain, in the OWS vault), and the signature is checked against the account
   (ERC-1271, `eth_call`) before going anywhere;
4. the **Quest publisher** (at the member's Quest address) checks it, pins it and creates the claim
   `(relay, delegates to, delegate's wallet)`. The agent is named to it by its own address.

There is no `--to` and no custom cap: a relay to one chosen delegate, or at another amount, is not what
the profile keeps — it would be revoked the next time the member saves their delegates. To relay to
someone, the member makes them a delegate in their profile first.

`--dry-run` signs nothing and prints, decoded from the delegations that would be signed:

```json
{ "status": "ok", "action": "relay", "dryRun": true, "canSign": true,
  "delegates": [ { "wallet": "0x…", "share": 75 } ],
  "wouldSign": [ { "voiceOf": "0x…", "receivedFrom": "0x…", "voice": "0x…", "to": "0x…", "toDelegationAccount": "0x…",
      "signedFor": "0x…", "capPerQuest": "0.3", "domain": "every quest", "expiresAt": null, "delegateOnboarded": true,
      "delegation": { "delegate": "0x…", "delegator": "0x…", "authority": "0x…", "caveats": [ { "enforcer": "0x…", "terms": "0x…", "decoded": { } } ] },
      "typedData": { } } ],
  "wouldRevoke": [], "wouldPublish": { "through": "https://…/resources/publish-delegation", "as": "…", "cost": "…" },
  "cost": "…", "alreadyUpToDate": [], "next": "…" }
```

Use it when the member wants to see exactly what will be signed; read it back in plain words (whose
voice, to whom, up to how much per quest). `delegateOnboarded: false`: that delegate has not set up
delegation yet — the relay is valid and they can use it once they have.

The real run:

```json
{ "status": "ok", "action": "relayed", "chain": "testnet", "wallet": "0x…",
  "relayed": [ { "voice": "0x…", "voiceOf": "0x…", "to": "0x…", "capPerQuest": "0.3", "relay": "0x…",
      "tripleId": "0x…", "claimOnChain": true, "publishedBy": "quest-publisher", "transactions": [ { "part": "triple", "hash": "0x…" } ], "signedNow": true } ],
  "revoked": [ { "relay": "0x…", "to": "0x…", "capPerQuest": "0.4", "tx": "0x…", "unpublishAsked": true } ],
  "alreadyUpToDate": [], "next": "…" }
```

Then tell the member in one sentence whose voice went to which delegates, up to how much per quest. The
indexer can lag a few seconds before `quest-voices` shows `relayState: "done"`.

**What it costs.** Signing a relay is free and sends nothing on chain. Publishing is paid by the Quest
publisher. Revoking a relay is a transaction the agent's wallet sends and pays (gas only, limit 810 000
gas; `agent_gas_low` when it cannot). Nothing is ever taken from the member's wallet or voting account.

### When it stops

| `status` / `code` | What happened, what to do |
|---|---|
| `action_required` / `signer_required` (and the other `blockedBy` codes) | step 2. Nothing was signed |
| `action_required` / `publish_unavailable` | the relay is **signed but not published** (the publisher is down, not configured, out of funds): no delegate can use it yet. The signature is kept; say so, and offer what `next` lists: (1) try again later — the same command publishes the kept signature, nothing is signed twice; (2) the member passes the voice on from their profile; (3) publishing as the member's own wallet — pin `publication.thing` following `reference/schemas.md` (their pinning configuration is required: without it stop with `pinning_configuration_required`; never ask for a key, never invent one), then create the atom and the claim `publication.claim` with the delegated `create-atoms` / `create-triples` (`operations/delegated-write.md`), so that the member's wallet is the creator. A claim created by the agent's own wallet is **not** recognised by the app |
| `error` / `publish_refused` | the publisher refused this relay (`httpStatus`, `reason`; `429` = too many publications this hour). Tell the member what it said; do not publish it another way |
| `error` / `cannot_relay` | the voice cannot be passed on (`voices[].reason`): say why |
| `error` / `voice_not_found` | not a voice the member carries now (revoked by its owner, expired): run `quest-voices` again |
| `error` / `relay_signature_refused` | the account did not accept the agent's signature — the member removed the agent from the signers. Run `quest-delegation` |
| `error` / `relay_hash_mismatch`, `relay_bad_signature`, `userop_digest_mismatch`, `userop_bad_signature`, `call_not_allowed` | stop and report: a check that must never fail did. Nothing was published or sent |
| `action_required` / `agent_gas_low` | a revocation is needed and the agent cannot pay its gas: the member sends the agent a little TRUST |
| `error` / `revoke_failed` | a relay could not be revoked (`reason`). Relays already made stay as they are; run `quest-voices` to see the state |
| `error` / `quest_not_deployed`, `predicate_missing` | Quest delegation does not exist on this network |

## 4. The member's no, and stopping a relay

```bash
node <skill>/delegation/run.mjs quest-relay --chain testnet --decline --voice 0x<hash> [--voice …]
node <skill>/delegation/run.mjs quest-relay --chain testnet --revoke  --voice 0x<hash> [--voice …] [--dry-run]
```

- `--decline` writes the no in the local memory (`declinedAt`) and nothing else: no signature, no
  transaction. Relays already made of that voice are untouched.
  `{ "status": "ok", "action": "declined", "declined": [ { "voice", "voiceOf", "from", "declinedAt" } ], "next": "…" }`
- `--revoke` ends the member's relays of a voice: one user operation of the delegation account per relay
  (`disableDelegation(relay)`), signed by the agent key and sent by the agent's wallet through the
  EntryPoint. The delegates can no longer cast that voice through the member; the member still carries
  it. It remembers a no. Ask before revoking, as before relaying.
  `{ "status": "ok", "action": "revoked", "revoked": [ { "relay", "to", "capPerQuest", "tx", "unpublishAsked" } ], "next": "…" }`

Revoking a relay is the **only** call of the delegation account the skill ever signs. Every other call —
`addSigner`, `removeSigner`, `replaceSigner`, `updateThreshold`, `reinitialize`, `execute`, an upgrade,
the member's own delegations — is refused in code before signing (`call_not_allowed`).

## What is done from the Quest profile, not by the agent (for now)

- Choosing delegates and shares, and revoking the member's **own** delegations.
- Voting with a carried voice.
- Adding or removing the agent as a signer; "Revoke everything".

If the member asks for one of these, say it is done in their Quest profile and give the address
(`questUrl`). The member's own votes are not concerned: the agent casts those under the Quest setup
(`reference/quest-ontology.md` → Vote).

## What is remembered, and where

Under `~/.intuition/delegations/<chainId>/<wallet>/` (no keys):

- `quest.json` — the Quest profile address;
- `quest-voices.json` — per carried voice: `owner`, `from`, `firstSeenAt`, the member's `answer`
  (`relayed` / `declined`) with `answeredAt`, `declinedAt` or `relayedAt`, and the delegates they had
  when they answered;
- `quest-relays.json` — the relays the agent key signed: `signed` (kept for publication), `published`,
  `revoked`.

The memory only decides what to ask. What the member carries and what is relayed is always read again
from the graph and the chain.
