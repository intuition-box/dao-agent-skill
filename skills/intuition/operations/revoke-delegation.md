# Revoke a delegation

Stops the agent from acting under a delegation, immediately and on-chain. Always the **user's decision**:
the agent can't revoke without the user's key (B3) or the user's MetaMask (B2).

## B3 (own EOA)

Same key handling and the same presentation as the setup (`operations/delegation-setup-b3.md`, step 3):
three steps, each in its own ```bash block with a one-line explanation — import your key, revoke, delete
your key — then "or run it all at once", and don't touch OWS or their wallet until they say it's done:

```bash
ows wallet import --name intuition-signing --private-key && clear && \
node <skill>/delegation/run.mjs revoke --chain <chain> --wallet intuition-signing ; \
ows wallet delete --wallet intuition-signing --confirm
```

(Add `--scopes positions,create,gas` to revoke only some permissions.)

Afterwards: `wallet-check --wallet intuition-signing` must say `present: false`, and `status` shows the
scopes `revoked`.

It disables, from the user's EOA, every still-valid delegation of those scopes ever signed for the
account — the current ones and any they replaced. Default: all three scopes. Output: `results` per
delegation (`revoked <link>` / `already revoked` / `FAILED …`), `status: ok` or `partial`.

**Quest ceilings** (`operations/agent-setup-quest.md`) are signed by the same wallet, so the same command
revokes them; they appear in `results` as `ceiling-<scope>:…`. Revoking a ceiling stops every working link
under it, at once and on-chain — this is the member's kill switch, and it needs nothing from the Quest app.
To only tighten or pause the day-to-day limits, the member changes them in their Quest profile instead
(`await-link` opens it and brings the new limits back; `operations/agent-setup-quest.md`). A working link alone can't be revoked from here: its delegator is the agent
delegation account, not the wallet.

The revocations are always sent by the user's account (the DelegationManager requires it). If that
account has too little TRUST for the fees — for instance because the agent spent its balance — the agent's
wallet first sends it exactly what's needed (`feesSponsoredByAgent` in the output). If the agent can't
either (`no_gas`), the user sends a little TRUST to their account from any wallet and runs it again.

Don't use an EIP-7702 "reset to address 0" to stop the agent: it only suspends delegations (re-upgrading the
account revives every unrevoked one), and on Intuition testnet it left accounts unable to send ordinary
transactions (inconsistent nonce state, observed 2026-11-30). Revoke instead.

## B2 (smart account)

```bash
node <skill>/delegation/run.mjs setup-server --chain <chain> &
```

On the page, section 6 "Manage or stop":

- **Revoke** next to a permission — the owner signs a UserOp in MetaMask, then their EOA submits it to the
  EntryPoint (`HybridDeleGator.disableDelegation`). The fee is pre-deposited to the EntryPoint by the EOA,
  so this works even if the smart account is empty. The page reports success only if the inner call
  succeeded.
- **Remove MultiVault approval** — `approve(smartAccount, 0)`: the smart account can no longer deposit,
  redeem or create for the EOA, even with a valid delegation.
- **Withdraw TRUST from smart account** — sends the whole balance back to the EOA.
- Recurring budgets are stopped in MetaMask → Permissions.

`run.mjs revoke --chain <chain> --account <EOA>` on a B2 account returns `status: "action_required"`
pointing to the page.

## Check

`status` shows the scope `revoked` and `olderStillValid: 0`; any further action returns
`authority_revoked`. Quest: `quest.scopes.<scope>.ceiling.state` is `revoked` and `inForce.state` is
`ceiling revoked`.

## Expiry vs revocation

Delegations with an expiry die on their own at `validBefore` (chain time). Revoke to stop earlier, after
lowering limits (the replaced delegation stays valid until revoked), or for delegations with no expiry.
