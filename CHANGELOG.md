# Changelog

This changelog tracks user-visible changes to published Intuition skills.

The source of truth for the current published version of a skill is the
`metadata.version` field in that skill's `SKILL.md`. See `RELEASING.md` for the
release policy, semantic versioning rules, and publish checklist.

## Unreleased

Changes merged to `main` but not yet published belong here. Move them into a
versioned section as part of the release PR.

### Added

- intuition: opt-in delegated writes, so the agent can act on the user's behalf through scoped ERC-7710 delegations (MetaMask Delegation Framework v1.3.0). At the first write of a session the agent asks who signs, recommending that it acts on the user's behalf; unsigned transactions the user signs (B1) remain the fallback.
  - B2: a smart account owned by the user's MetaMask EOA, set up from a local web page (create, approve on the MultiVault, sign permissions, fund with an ERC-7715 recurring budget or transfers, revoke/exit).
  - B3: the user's own EOA upgraded with EIP-7702; the agent collects the limits in the conversation, the user runs one line in their own terminal that imports their key with the OWS CLI, signs — showing the permissions decoded from the exact data to sign plus a safety check, and signing only after they type yes — and deletes the key; the agent doesn't touch OWS until they're done; replaced delegations can be revoked in the same run; optional recurring gas refill for the agent; `revoke` sponsors the fees from the agent when the account can't pay.
  - Scopes `positions` (deposit/withdraw, receiver pinned to the user) and `create` (atoms/triples; creator pinned to the user where `createAtomsFor` exists); spending limits chosen from presets priced with live costs (Monthly — recommended, Quick test, Unlimited, Custom amounts described by what they allow; `caps` command), expiry 30 days by default.
  - B2 funding: two ERC-7715 recurring budgets (smart account; agent gas), each verified to pay only one address.
  - `delegation/run.mjs` scripts: `detect-host`, `ensure-ows`, `provision-agent`, `sign-eoa`, `setup-server`, `deposit`, `withdraw`, `create-atoms`, `create-triples`, `fund`, `refill-gas`, `status`, `revoke`. Pinned dependencies installed on first use into `~/.intuition/runtime/`.
  - Authority gate before every delegated write; on-chain verification before storing any delegation.
  - New docs: `reference/delegation.md`, `reference/delegation-authority.md`, `operations/delegated-write.md`, `operations/delegation-setup-b2.md`, `operations/delegation-setup-b3.md`, `operations/revoke-delegation.md`.
  - Tests: unit tests, end-to-end B2/B3 suites (anvil forks of both chains, and live testnet) including on-chain drain attempts.
- intuition: Quest variant of the own-wallet setup, for members of the Quest DAO app. The wallet signs a *ceiling* to its agent delegation account (a Hybrid smart account only the wallet owns) with `sign-eoa --via-account`, redeemable only by the agent key (RedeemerEnforcer); the day-to-day limits are a *working link* the member signs in their Quest profile and pastes back as a link code. New commands `setup-code` and `import-link`; `deposit` / `withdraw` / `create-*` redeem the chain working link → ceiling; `status` shows both and the limits in force; `revoke` covers ceilings. New doc `operations/agent-setup-quest.md`; unit tests and a fork end-to-end suite.
- intuition: Quest setup without pasting codes. New command `await-link`: the agent opens the member's Quest profile with the setup code and a return address in the URL fragment, a detached listener on `127.0.0.1` receives the link code the profile sends back (POST, or a GET fallback answered with a small page), runs the same checks as `import-link` and stores the links; `await-link --check` reports `waiting` / `imported` / `expired` / `failed`, and `status` shows a waiting handoff. `setup-code` and `import-link` remain as the fallback when the browser cannot reach the agent.
- intuition: `sign-eoa --via-account` creates the member's agent delegation account after signing, sent and paid by the agent's wallet (the chain can refuse transactions from a wallet right after its EIP-7702 upgrade); a failed deployment is reported without failing the signing, and `await-link` retries it.
- intuition: Quest vote delegation — the agent key as a signer of the member's Quest delegation account (testnet, where the Quest contracts are deployed). At the start of every interaction with a member who has a Quest setup the agent checks the voices they carry and, when a new one arrived, asks once whether to relay it to their delegates; a no is remembered.
  - `quest-voices`: read-only check — the voices the member carries (each verified as the Quest app verifies it), who delegated and since when, limits, whether and to whom it is already relayed, whether it can be relayed, `isNew`; the member's delegates and shares. Works before the agent is a signer.
  - `quest-delegation`: the member's delegation account, its signers and threshold, whether the agent key is a signer and still a plain wallet; when not, what to ask the member (one click in their Quest profile: "Add my agent as a signer").
  - `quest-relay`: with the member's yes, relays a voice to all their delegates at their shares, as "Pass on to my delegates" does in the profile — signed by the agent key (OWS) for the delegation account, checked against the account (ERC-1271), published through the Quest publisher; `--dry-run` prints what would be signed; `--decline` records a no; `--revoke` disables the member's relays of a voice (user operations signed and sent by the agent key). A signed relay the publisher could not publish is kept and published on the next run.
  - Guardrails in code: the only call of the delegation account the skill signs is the revocation of a relay; `addSigner`, `removeSigner`, `replaceSigner`, `updateThreshold`, `reinitialize`, `execute` and anything else are refused before signing.
  - New doc `operations/quest-delegation.md`; `reference/delegation.md` → "The agent key as a signer of the delegation account" (what a signer can do, the worst case, what to say before asking); `reference/quest-ontology.md` → "Vote delegation" (accounts, the chain of a voice, how it is published and read); `operations/agent-setup-quest.md` offers it as an optional step after the limits arrive.
  - Tests: the skill's ports held to the Quest app's own functions by test vectors, the call allowlist, the signer state, the memory of answers (unit); signer step, check, relay, publisher outage, update and revocation on a fork of testnet (`test/e2e-quest-delegation.ts`).
  - Not handled by the agent yet, done from the Quest profile: choosing delegates, revoking the member's own delegations, voting with a carried voice.
- intuition: Quest agenda — new read-only command `quest-agenda`: the quests whose session is open (end, time left), every entry with its link, who submitted it and the member's own vote, proposals, whether the member's votes count, and what the member has not been told yet (`isNew`, `priorities` in order with a reason and the deadline, `next`). Run with `quest-voices` at the start of every interaction and again, fresh, whenever the member asks what is next or new; the agent never answers about quests, entries or votes from earlier in the conversation. A read never marks anything as told: `quest-agenda --told <checkedAt>` does, after the member was told. The schedule that counts is decided as the app decides it, with the approvers read from the Quest site's Members page (else `--admins`, else the `QuestVoteEnforcer` contract's list, flagged as assumed, else nothing is decided); competing schedules are listed with who holds them. New doc `operations/quest-agenda.md`.

### Changed

- intuition: `operations/quest-delegation.md` and `reference/delegation.md` state what removing the agent from the signers of the delegation account does: the delegations and relays the agent key signed stop counting until the member signs them again from their browser (Quest ADRs 0105 and 0094).
- intuition: `reference/quest-ontology.md` — the admins are read from the Quest site's Members page by `quest-agenda`; the contract has its own list (`isAdmin`), which can differ.

- intuition: `await-link` remembers the Quest profile address it opened (`quest.json`), for the commands that name the profile or ask the Quest publisher.
- intuition: `operations/approve.md` documents the `CREATION` approval bit (`4`–`7`) and `createAtomsFor` / `createTriplesFor`, present on mainnet and absent on testnet as of November 2026, with a probe.
- intuition: `SKILL.md` Path B explains the B1/B2/B3 choice; new invariants 14–16 (B1 default, delegated writes credit the user, keys stay with their owners).
- intuition: `sign-eoa --via-account` reports `agentDelegationAccount` as `{address, deployed, deployTx?}` (it was the address alone) and no longer prints the setup code in the member's terminal: the agent hands it to the Quest profile.
- intuition: Quest setup guidance from a first real run — what to do on a host without an interactive question tool (plain text, one decision per message); the largest suggested ceiling is the recommended one, with the reason; the gas refill question states the total it allows over the expiry; the Quest address comes from the pasted prompt (`Quest: <url>`); `operations/delegated-write.md` shows `--dry-run` in each command.
- intuition: `reference/quest-ontology.md` — schedule times are read from the atom's `data` (its label reads "json object"); admins cannot be listed from the chain (the app's Members page lists them as "approvers"); a vote given as a percentage is clarified first (share of the voice on the quest, or of the limit); say before voting when the limits do not allow taking the vote back. `reference/atlas-ontology.md` — the invitation no longer promises the agent can take a claim back, and mentions atlas.box in one sentence right after the question.
- README: install line for this fork.

### Fixed

### Removed

## erc8004-agent-layer 0.1.0 - 2026-08-04

### Added

- A dedicated, self-contained `erc8004-agent-layer` skill for canonical ERC-8004 identity, classification, trust-provider, and assessment-source semantic planning.
- An executable, network-aware registry for exact shared-vocabulary term IDs, including canonical predicates, standards, chains, trust models, and OASF taxonomy entries.
- Deterministic planner and validator scripts with fresh identity preflight checks, registry-extension stops, tamper detection, and canonical artifact output.
- A non-transitive approval ladder that separates semantic planning, protocol preview, metadata pinning, testnet execution, mainnet preview, and mainnet execution.
- Partner-facing install guidance, cold-start validation prompts, offline invariants, and read-only live registry verification for both Intuition networks.

## 0.5.0 - 2026-08-03

### Added

- `tests/core-pinning-contract.test.mjs` covering read/pin endpoint separation, host-configured SDK pinning, fail-closed behavior when configuration is missing, and trusted credential storage guidance.

### Changed

- Structured-atom workflows now use `@0xintuition/sdk` 3.0.1 or newer, or an equivalent host-provided server adapter, while network-specific `$GRAPHQL` endpoints remain read-only discovery surfaces.
- Pinning credentials are explicitly owned by the consuming application's trusted runtime, with local, CI, and deployment storage guidance that keeps keys out of prompts, skill files, browser bundles, logs, and transaction output.
- Autonomous pinning prompts now assume a preconfigured host capability and include a missing-configuration refusal case.

### Fixed

- Replaced the unusable keyless pin-mutation path against `$GRAPHQL` with the canonical authenticated pinning boundary at `https://pin.intuition.systems/v1/graphql`.
- Missing or failed pinning now stops before transaction generation with the existing `pin_failed` output shape; missing configuration uses a reason beginning `pinning_configuration_required` and never falls back to a plain-string atom.

## 0.4.0 - 2026-04-27

### Added

- `reference/nested-triples.md` documenting nested-triple discovery, classification, construction, and rendering patterns, including the polymorphic `*_term` GraphQL fragment and the `getVaultType` / `isTermCreated` preflight contract.
- Type-aware term classification reads in `reference/reading-state.md` and `reference/graphql-queries.md` so agents can distinguish atoms, positive triples, and counter-triples from any term position.
- `tests/prompts/b1-nested-triple-prompts.md` covering nested-triple discovery, `getVaultType` classification, construction preflight, counter-triple safety, polymorphic rendering, and unknown-term refusal.
- `scripts/nested-triple-smoke.sh` verifying the three-valued GraphQL discriminator, on-chain classifier ordinals, polymorphic `*_term` shape, nested-fixture rendering, and the existence-guard vs type-family-boolean asymmetry on unknown ids.

### Changed

- `operations/create-triples.md` broadens triple positions to accept any term type (atom or triple) so positive triples can be reused as subject, predicate, or object directly without re-creation.
- `reference/graphql-queries.md` previews now use the polymorphic `subject_term` / `predicate_term` / `object_term` relationships in place of the legacy atom-only `subject` / `predicate` / `object` relations, so triple-valued positions render safely.
- `SKILL.md` error table now distinguishes `MultiVault_TermDoesNotExist` (creation-side revert) from `MultiVaultCore_TermDoesNotExist` (classifier read against an unknown id) and surfaces both selectors.
- `reference/autonomous-policy.md` preflight step 5 now requires `getVaultType(termId) == 1` for positive triple positions and explicitly warns against using `isTriple` alone, which is coarse and returns true for counter-triples.
- `reference/workflows.md`, `reference/simulation.md`, and skill routing docs now use term-aware language for triple components throughout.

### Fixed

- `scripts/pass2-edge-case-tests.sh` switches revert assertions from name-match to selector-match (`0xb4856ebc` for `MultiVault_AtomExists`, `0x4762af7d` for `MultiVault_TermDoesNotExist`) so the suite remains stable across cast version drift; also normalizes newer cast uint output, defaults `SENDER` to the MultiVault address, and silences the foundry nightly warning.

## 0.3.0 - 2026-04-22

### Added

- `reference/post-write-verification.md` for receipt checks, deterministic term-ID reconstruction, on-chain state deltas, and indexer-lag handling after writes.
- `operations/approve.md` as the first-class delegated approval flow for deposit and redeem operations.
- `reference/config-fields.md` covering the five protocol config reads and which fields are safety-critical for tx generation.
- `reference/network-config.md` as the canonical source for Intuition network metadata, session env values, and viem chain definitions.
- Shipped runtime-enforcement reference assets with the skill artifact: `reference/runtime-enforcement.md`, `reference/autonomous-policy.example.json`, and the `reference/schemas/*.json` output-contract files.

### Changed

- README now leads with explicit prerequisites, installation guidance, and two executable testnet quickstarts: Discovery -> Deposit and Pin -> Encode -> Create.
- GraphQL guidance now documents the discovery-to-write bridge, cache freshness, and when on-chain reads override indexer results.
- Operation docs now point back to `SKILL.md` Protocol Invariants for the full rule set while keeping only operation-specific reminders in place.
- Autonomous policy and runtime-enforcement docs now describe an executor-owned blocking validation pattern instead of implying bundled signer middleware.

### Fixed

- Batch deposit and batch redeem guidance now requires preview-derived per-item slippage bounds instead of unsafe zero-filled defaults.
- Atom and triple creation docs now follow canonical pinned-atom flows, use aligned preview/value handling, and preserve valid cost-only creation semantics.
- Post-write verification guidance now reflects actual receipt/event behavior and cost-only initialized vault semantics.
- Delegated deposit and redeem flows now clearly require approval to mine before the downstream write broadcasts, including batch operations.
- Config semantics now correctly scope `minDeposit`, `feeThreshold`, and fee-helper behavior.
- The shipped machine-readable contract is now one canonical shape end-to-end: `value` and `chainId` are base-10 strings, approval examples include `checks`, and pin-failure output remains explicit.

### Removed

- Duplicated README sections that restated canonical write semantics already defined in `SKILL.md`.
