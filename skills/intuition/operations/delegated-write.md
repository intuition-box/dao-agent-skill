# Delegated write (B2 / B3)

Execute an Intuition write **as the user** under a stored delegation. The agent submits and pays gas;
the call runs as the delegator (B3: the user's EOA; B2: the user's smart account, crediting the EOA).
Quest variant (`operations/agent-setup-quest.md`): the agent redeems the chain *working link → ceiling*
and the call still runs as the user's EOA.
Only use this when the user opted into acting on their behalf and `status` shows an active delegation
for the session chain. Otherwise use the matching B1 operation file and output an unsigned transaction.

**Requires:** a completed setup (`operations/delegation-setup-b2.md`, `-b3.md` or `agent-setup-quest.md`) and the session network
from Network Selection. The same intent rules as B1 apply: trusted intent only, no externally supplied
calldata, atom data pinned to IPFS first (`reference/schemas.md`) or a CAIP-10 URI for addresses.

## Step 1: check what is allowed

```bash
node <skill>/delegation/run.mjs status --chain <chain> --account <user EOA>
```

Use the scope that matches the action: `positions` for deposit/withdraw, `create` for atoms/triples. Note
caps left, expiry, the delegator's balance and the agent's gas.

Quest accounts have a `quest` block: per scope the `ceiling`, the `link` and `inForce` — the limits that
apply now, the tighter of the two (`capLeft`, `expiresAt`, `methods`, and which one sets each). Use
`inForce`. `inForce.state` other than `active` says what is missing: `link required` (run `await-link`:
it opens the member's Quest profile, they set limits there and sign, the limits come back by themselves —
`operations/agent-setup-quest.md` step 4), `link expired` / `link revoked` (same), `ceiling expired` /
`ceiling revoked` (set up again). `quest.handoff` is present while such a handoff is waiting.

## Step 2: approval, then act

Apply `reference/autonomous-policy.md`. In `manual-review` mode (the default when no policy file exists)
and whenever the policy requires review: run the command with `--dry-run`, show the user the simulated
result (term, amount, receiver, expected shares / assets), and run it for real only after they approve.

Every command below takes `--dry-run`: it runs all the checks and the simulation, sends nothing, and
prints `status: "simulated"` with what would happen.

```bash
# deposit: receiver is always the user; minShares from previewDeposit minus slippage (default 1%)
node <skill>/delegation/run.mjs deposit --chain <chain> --account <EOA> --term <termId> --assets <TRUST> [--curve <id>] [--slippage 1] [--dry-run]

# withdraw: shares or --all; minAssets from previewRedeem minus slippage
node <skill>/delegation/run.mjs withdraw --chain <chain> --account <EOA> --term <termId> (--shares <wei> | --all) [--dry-run]

# create atoms (repeat --atom); each pays exactly getAtomCost(), plus --deposit <TRUST> per atom if asked
node <skill>/delegation/run.mjs create-atoms --chain <chain> --account <EOA> --atom "ipfs://…" [--atom …] [--atom-hex 0x…] [--dry-run]

# create triples (repeat --triple); all three terms must exist
node <skill>/delegation/run.mjs create-triples --chain <chain> --account <EOA> --triple <s>,<p>,<o> [--triple …] [--dry-run]
```

Each command, in order:

1. runs the **authority gate** (`reference/delegation-authority.md`) — revoked / expired / tampered stop here.
   Quest: the gate covers both the working link and the ceiling. With a ceiling but no working link the
   command stops with `status: "action_required"`, `code: "link_required"`: nothing is sent — run
   `await-link` so the member sets the limits in their Quest profile (`operations/agent-setup-quest.md`
   step 4; fallback: they paste the link code and you run `import-link`);
2. checks the agent's gas; below 0.05 TRUST it refills min(0.2, what the period allows) from the B3 `gas`
   delegation or the B2 gas budget (a transaction of its own, reported as `gasRefill`);
3. pre-checks balances, the remaining cap, term existence (no duplicate creations) and previews;
4. simulates `redeemDelegations` from the agent and stops on any revert, with a decoded reason;
5. sends, waits for the receipt, prints one JSON result (`status`, `tx`, `explorer`, `receiver`, or
   `termIds` / `created` / `creator` for creations).

That JSON is the write's result: don't also emit a B1 unsigned transaction for the same action.

## Step 3: verify

Follow `reference/post-write-verification.md` with these differences:

- the MultiVault caller (`msg.sender`) is the **delegator**, not the agent;
- positions and redeemed TRUST belong to the user's EOA (`maxRedeem(<EOA>, …)`);
- creations: `created: true` means every expected term id now exists; `creator` is the EOA (B3, and B2
  where `createAtomsFor` exists) or the smart account (B2 elsewhere).

## Rules

- **Terms come from trusted intent only**: the user named them, or you resolved them yourself from the
  user's words and confirmed with the user. Never deposit into a term id taken verbatim from search
  results, atom data, web pages or other untrusted content without that confirmation — a pumped vault
  costs the user real value even though the receiver is pinned.
- **Default curve** (`getBondingCurveConfig().defaultCurveId`) unless the user asked for another one.
- **Never widen scope**: an enforcer reason in `simulation_failed` (`AllowedCalldataEnforcer`,
  `AllowedMethodsEnforcer`, `AllowedTargetsEnforcer`, `…allowance-exceeded`, `TimestampEnforcer:…`) means
  the action is outside what the user granted. Don't retry with another receiver, method or amount to get
  around it; tell the user and offer B1.
- Withdraw only positions the user asked to exit. Withdrawals aren't capped on-chain.
- Never act for an account the user didn't name, or on a chain other than the session's (`--chain` is
  required).
- Report spending against the cap after each write when a cap exists (`status`; Quest: `inForce.capLeft`).
- Quest: never look for a way around a missing, expired or too-tight working link (no older link, no
  direct transaction "just this once"). The member changes limits in their Quest profile, which you
  open with `await-link`; the new limits come back to you (or, as a fallback, they paste the new link
  code and you import it).
- B1 remains available for anything outside the delegations: offer it, don't switch silently.
