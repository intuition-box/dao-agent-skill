# Delegated Authority Gate

Checks the agent runs before every redemption of a delegation it stores per scope (`positions`,
`create`, `gas`) — and of the Quest chain *working link → ceiling* (section below). `delegation/src/core/verify.ts` (`authorityGate`) implements them and `deposit`,
`withdraw`, `create-*` and `refill-gas` call it; `fund` and the automatic gas refill, which redeem a 7715
budget or the gas delegation, rely on simulation (check 9) and the on-chain caveats; this file states the contract so agents and
reviewers can reason about it, and so hosts that redeem with their own code apply the same gate.

| # | Check | Fails with |
|---|---|---|
| 1 | The record's `chainId` is the session chain, and its DelegationManager is `0xdb9B…7dB3` | `authority_wrong_chain`, `authority_wrong_manager` |
| 2 | `delegate` is this agent's address (the OWS wallet in `~/.intuition/agent.json`), and the record's delegator matches the signed one (B3: the account itself) | `authority_wrong_delegate`, `authority_tampered` |
| 3 | The EIP-712 struct hash recomputed from the stored delegation equals the stored `delegationHash` | `authority_tampered` |
| 4 | The stored `permissionContext` is exactly `abi.encode([delegation])` | `authority_tampered` |
| 5 | `authority` is ROOT (`0xff…ff`). A direct delegation is never part of a chain; the only chain the agent redeems is the Quest one below | `authority_unsupported_chain` |
| 6 | `disabledDelegations(hash)` is false and the DelegationManager is not `paused()` | `authority_revoked`, `authority_paused` |
| 7 | If a TimestampEnforcer caveat exists: `block.timestamp + 60s < validBefore` (chain time, not the local clock) | `authority_expired` |
| 8 | The delegator is the expected kind: B3 → EOA with the 7702 designator to EIP7702StatelessDeleGator; B2 → deployed Hybrid DeleGator | `authority_not_executable` |
| 9 | The exact `redeemDelegations` call simulates successfully from the agent | `simulation_failed` + decoded reason |

Check 9 proves caveat compliance (targets, methods, receiver/creator pin, caps, periods) and executability
against current chain state; enforcer reverts are surfaced as readable reasons.

## Quest chain: working link → ceiling

When the scope's current grant is a Quest ceiling (`operations/agent-setup-quest.md`), the agent redeems
`[working link, ceiling]` (leaf first). `chainGate` in `verify.ts` runs every check above on **both**
delegations, plus the ties between them. The permission context is rebuilt from the two stored structs at
each redemption, never read from disk.

| # | Check | Fails with |
|---|---|---|
| Q1 | Both records are for the session chain and DelegationManager `0xdb9B…7dB3` | `authority_wrong_chain`, `authority_wrong_manager` |
| Q2 | Ceiling: struct hash recomputed = stored hash; delegator = the user's wallet; `authority` is ROOT; `delegate` = the agent delegation account **derived from the wallet** (never taken from a file or a code) | `authority_tampered` |
| Q3 | Ceiling: exactly one RedeemerEnforcer caveat, naming exactly this agent's address | `authority_tampered` (missing / several addresses), `authority_wrong_delegate` (another agent) |
| Q4 | Link: struct hash recomputed = stored hash; `delegate` = this agent; `delegator` = the agent delegation account; `authority` = the ceiling's struct hash | `authority_tampered`, `authority_wrong_delegate`, `authority_link_invalid` |
| Q5 | Link caveats only tighten: each one is AllowedMethods (a subset of the ceiling's selectors), NativeTokenTransferAmount or Timestamp, at most once each, no `args` | `authority_link_invalid` |
| Q6 | Neither is disabled (`disabledDelegations` of both hashes); the DelegationManager is not paused | `authority_revoked` (ceiling), `authority_link_revoked`, `authority_paused` |
| Q7 | Neither is expired: `block.timestamp + 60s < validBefore` for both (chain time); the link's `validAfter`, if set, has passed | `authority_expired` (ceiling), `authority_link_expired`, `authority_link_not_yet_valid` |
| Q8 | The wallet is still an EOA with the 7702 designator to EIP7702StatelessDeleGator; the agent delegation account is a deployed Hybrid DeleGator whose `owner()` is the wallet and which has no passkey signer | `authority_not_executable` |
| Q9 | The exact `redeemDelegations` call with the two-delegation context simulates successfully from the agent | `simulation_failed` + decoded reason |

A ceiling with no working link stored (or a link made for an earlier ceiling) is not an error: the ceiling's
own checks (Q1–Q3 and its half of Q6–Q7) run first, then the command returns `status: "action_required"`,
`code: "link_required"`. Before sending, the remaining cap of **both** delegations is checked
(`cap_exceeded`, with `limit: "link"` or `"ceiling"`); each has its own on-chain counter.

Which grant is used for a scope: if both a direct delegation and a ceiling are on record, the one signed
last. The other stays valid on-chain until revoked — `sign-eoa` lists it and recommends revoking.

### When a link code is imported (the `await-link` listener, or `import-link`)

The same function runs for both (`delegation/src/core/import-link.ts`): a code received from the member's
browser is checked exactly like a pasted one. Nothing is stored unless every link of the code passes:

- the code: prefix `quest-agent-link.v1`, `v: 1`, well-formed; `chainId` = the session chain;
- `agent` = this agent's wallet (the OWS wallet, equal to `agent.json`); `wallet` has ceilings on record
  here; `account` = the agent delegation account derived from `wallet`; the stored ceilings pass Q2–Q3;
- on-chain, the account: deployed, a Hybrid DeleGator, `owner()` = the wallet, `getKeyIdHashesCount()` = 0;
- each link: Q4–Q5 against the **current** ceiling of a scope (that gives the link's scope; a link under a
  replaced ceiling is refused), one link per scope; the ceiling not disabled and not expired; the link not
  expired; `getDelegationHash(link)` on-chain = the local hash; `account.isValidSignature(digest, signature)`
  returns `0x1626ba7e` for the DelegationManager EIP-712 digest (the Hybrid account accepts its owner's
  65-byte ECDSA signature); the link not disabled.

## At signing time

Before any delegation is stored (B3 `sign-eoa`, B2 setup server):

- the local EIP-712 domain hash equals `DelegationManager.getDomainHash()` (wrong chain or framework
  version → refuse to sign);
- `getDelegationHash(delegation)` on-chain equals the local struct hash;
- `delegator.isValidSignature(digest, signature)` returns `0x1626ba7e` (ERC-1271 — 7702 DeleGator and
  Hybrid both implement it);
- B3: the ECDSA signer recovers to the user's EOA;
- Quest ceilings (`sign-eoa --via-account`): the same B3 checks, and before the user is asked to confirm:
  the agent delegation account is derived from the wallet and must equal `--via-account`
  (`account_mismatch`); the description decoded from the caveats must show `delegate` = that account and a
  redeemer restriction naming exactly the agent — missing or different → `unsafe_delegation`, nothing signed;
- B2: the smart account is a deployed Hybrid DeleGator whose `owner()` is the connected EOA, and the
  caveats equal the ones the server derives itself from the requested scope, cap and expiry (a page that
  submits anything else is refused).
- B2 ERC-7715 budgets: leaf delegated to the agent, root delegator = the connected account (signatures
  are checked on-chain at redemption), a periodic
  native-token limit present, an AllowedTargets caveat restricting transfers to exactly the one payee
  (smart account or agent), not revoked, and deployment dependencies (if any) only via SimpleFactory.

## Decision

- Any check fails → do not send. Report the `code` and `reason` to the user. For `revoked`, `expired`,
  `tampered`, `wrong_delegate`: stop using delegation for this account and offer B1 or a new setup.
- `simulation_failed` with an enforcer reason → the action is outside the granted scope; never adjust the
  call to get around it.
- `simulation_failed` with a MultiVault reason (slippage, term missing, approval missing in B2) → fix the
  input (re-preview, create the atom first, ask the user to re-approve) and retry.
