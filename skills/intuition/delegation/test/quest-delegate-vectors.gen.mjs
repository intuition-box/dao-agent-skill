// Regenerates test/quest-delegate-vectors.json by running the Quest app's OWN functions on fixed inputs, so
// that test/quest-delegate.test.ts can hold the skill's ports to them byte for byte: the delegation of a
// member's own voice (`buildDelegation`), the plan of a save (`planDelegateChanges`, `planSave`), the loop
// check (`findCycle`), the published payload and the revocation call. Read-only; needs bun and a checkout of
// the Quest app (with its dependencies installed):
//
//   QUEST_REPO=/path/to/quest bun test/quest-delegate-vectors.gen.mjs > test/quest-delegate-vectors.json
//
// Salts are the app's random ones: hashes change at each run, the test follows them.
import { readFileSync } from "node:fs";
const REPO = process.env.QUEST_REPO;
if (!REPO) throw new Error("set QUEST_REPO to a checkout of the Quest app");
const Q = `${REPO}/packages/core/src/delegation`;
const { deriveDelegationAccount } = await import(`${Q}/delegation-account.ts`);
const { deriveVotingAccount } = await import(`${Q}/voting-account.ts`);
const { buildManagerLink, managerLinkHash, delegateLinkOf } = await import(`${Q}/manager-link.ts`);
const { buildDelegation, delegationTerms } = await import(`${Q}/delegations.ts`);
const { delegationTypedData } = await import(`${Q}/signing.ts`);
const { encodeManagerPublication } = await import(`${Q}/publication.ts`);
const { planSave } = await import(`${Q}/relay-plan.ts`);
const { planDelegateChanges, capOf } = await import(`${Q}/delegate-split.ts`);
const { findCycle } = await import(`${Q}/cycles.ts`);
const { disableCalldata } = await import(`${Q}/revocation.ts`);
const { getDelegationHashOffchain } = await import(`${REPO}/packages/core/node_modules/@metamask/smart-accounts-kit/dist/utils/index.mjs`);
const viem = await import(`${REPO}/packages/core/node_modules/viem/_esm/index.js`);
const manifest = JSON.parse(readFileSync(`${REPO}/packages/core/deployments/13579.json`, "utf8"));

const chainId = 13579;
const config = { chainId, multivault: manifest.multivault, enforcer: manifest.questVoteEnforcer, collectionId: manifest.collectionId, bestOfId: manifest.bestOfId, startsOnId: manifest.startsOnId, endsOnId: manifest.endsOnId };
const A = "0x1111111111111111111111111111111111111111", B = "0x2222222222222222222222222222222222222222", C = "0x3333333333333333333333333333333333333333", D = "0x4444444444444444444444444444444444444444";
const big = (_, v) => (typeof v === "bigint" ? v.toString() : v);
const sig = "0x" + "ab".repeat(65);
const E18 = 10n ** 18n;
const out = { chainId, config, wallets: { A, B, C, D } };
const dm = async (w, v = 1) => deriveDelegationAccount(chainId, w, v);
out.accounts = {};
for (const [k, w] of Object.entries({ A, B, C, D })) out.accounts[k] = { votingAccount: (await deriveVotingAccount(chainId, w)).address, manager: (await dm(w)).address };
const salt = (n) => viem.toHex(BigInt(n), { size: 32 });
const linkA = { ...(await buildManagerLink({ config, wallet: A, capPerQuest: E18, manager: await dm(A), salt: salt(1) })), signature: sig };
const linkB = { ...(await buildManagerLink({ config, wallet: B, capPerQuest: 5n * E18, manager: await dm(B), salt: salt(2) })), signature: sig };
out.managerLinks = { A: linkA, B: linkB };
out.managerLinkHashes = { A: managerLinkHash(linkA), B: managerLinkHash(linkB) };
const dlB = await delegateLinkOf(config, B, linkB);
out.delegateLinks = { B: dlB };

// ── buildDelegation: A's own voice to B (onboarded) at 60 % of 1 TRUST, to D (not onboarded) at 40 % ──
const toB = buildDelegation({ config, managerLink: linkA, delegateManager: out.accounts.B.manager, delegateLink: dlB.delegateLink, domainId: config.collectionId, capPerQuest: capOf(E18, 60) });
const toD = buildDelegation({ config, managerLink: linkA, delegateManager: out.accounts.D.manager, delegateLink: null, domainId: config.collectionId, capPerQuest: capOf(E18, 40) });
const withExpiry = buildDelegation({ config, managerLink: linkA, delegateManager: out.accounts.B.manager, delegateLink: dlB.delegateLink, domainId: config.bestOfId, capPerQuest: 7n, expiresAt: 2_000_000_000n });
out.delegations = { toB, toD, withExpiry };
out.hashes = Object.fromEntries(Object.entries(out.delegations).map(([k, d]) => [k, getDelegationHashOffchain(d)]));
out.digests = Object.fromEntries(Object.entries(out.delegations).map(([k, d]) => [k, viem.hashTypedData(delegationTypedData(d, chainId))]));
out.typedData = { toB: delegationTypedData(toB, chainId) };
out.terms = { toB: delegationTerms(toB, config), toD: delegationTerms(toD, config) };
const errors = {};
const tryIt = (k, f) => { try { f(); errors[k] = "no error"; } catch (e) { errors[k] = e.message; } };
const base = { config, managerLink: linkA, delegateManager: out.accounts.B.manager, delegateLink: null, domainId: config.collectionId, capPerQuest: 1n };
tryIt("capZero", () => buildDelegation({ ...base, capPerQuest: 0n }));
tryIt("ownManager", () => buildDelegation({ ...base, delegateManager: out.accounts.A.manager }));
tryIt("ownWallet", () => buildDelegation({ ...base, delegateManager: A }));
tryIt("ownVotingAccount", () => buildDelegation({ ...base, delegateManager: out.accounts.A.votingAccount }));
tryIt("zeroDelegate", () => buildDelegation({ ...base, delegateManager: viem.zeroAddress }));
tryIt("anyDelegate", () => buildDelegation({ ...base, delegateManager: "0x0000000000000000000000000000000000000a11" }));
tryIt("notAManagerLink", () => buildDelegation({ ...base, managerLink: { ...toB, signature: sig } }));
tryIt("zeroDomain", () => buildDelegation({ ...base, domainId: viem.zeroHash }));
tryIt("badExpiry", () => buildDelegation({ ...base, expiresAt: 0n }));
out.buildErrors = errors;

// ── published payload and revocation call of an own delegation ──
const signedToB = { ...toB, signature: sig, hash: out.hashes.toB };
out.publication = { thing: encodeManagerPublication({ chainId, kind: "delegation", from: A, to: B, delegation: signedToB }) };
out.disableToB = disableCalldata(signedToB);

// ── planDelegateChanges ──
const col = config.collectionId, other = config.bestOfId;
const h = (n) => "0x" + n.toString(16).padStart(2, "0").repeat(32);
const live = [
  { hash: h(1), delegate: B, domainId: col, cap: 6n * E18 / 10n },
  { hash: h(2), delegate: C, domainId: col, cap: 4n * E18 / 10n },
];
const thirds = [
  { hash: h(4), delegate: B, domainId: col, cap: capOf(E18, 33.33) },
  { hash: h(5), delegate: C, domainId: col, cap: capOf(E18, 33.33) },
  { hash: h(6), delegate: D, domainId: col, cap: capOf(E18, 33.34) },
];
const cases = {
  fresh: { total: E18, rows: [{ delegate: B, percent: 60, domainId: col }, { delegate: C, percent: 40, domainId: col }], current: [] },
  unchanged: { total: E18, rows: [{ delegate: B, percent: 60, domainId: col, current: h(1) }, { delegate: C, percent: 40, domainId: col, current: h(2) }], current: live },
  unchangedThirds: { total: E18, rows: [{ delegate: B, percent: 33.33, domainId: col, current: h(4) }, { delegate: C, percent: 33.33, domainId: col, current: h(5) }, { delegate: D, percent: 33.34, domainId: col, current: h(6) }], current: thirds },
  newShares: { total: E18, rows: [{ delegate: B, percent: 70, domainId: col, current: h(1) }, { delegate: C, percent: 30, domainId: col, current: h(2) }], current: live },
  newTotal: { total: 2n * E18, rows: [{ delegate: B, percent: 60, domainId: col, current: h(1) }, { delegate: C, percent: 40, domainId: col, current: h(2) }], current: live },
  // the same caps asked another way: 1.2 at 50 % is B's 0.6, C changes
  sameCapOtherTotal: { total: 12n * E18 / 10n, rows: [{ delegate: B, percent: 50, domainId: col, current: h(1) }, { delegate: C, percent: 50, domainId: col, current: h(2) }], current: live },
  removeOne: { total: 6n * E18 / 10n, rows: [{ delegate: B, percent: 100, domainId: col, current: h(1) }], current: live },
  addOne: { total: E18, rows: [{ delegate: B, percent: 50, domainId: col, current: h(1) }, { delegate: C, percent: 30, domainId: col, current: h(2) }, { delegate: D, percent: 20, domainId: col }], current: live },
  swap: { total: E18, rows: [{ delegate: B, percent: 60, domainId: col, current: h(1) }, { delegate: D, percent: 40, domainId: col }], current: live },
  removeAll: { total: 0n, rows: [], current: live },
  // a live delegation for one quest only, not listed: revoked
  otherDomainLeftOut: { total: E18, rows: [{ delegate: B, percent: 60, domainId: col, current: h(1) }, { delegate: C, percent: 40, domainId: col, current: h(2) }], current: [...live, { hash: h(3), delegate: B, domainId: other, cap: 5n }] },
  // two live delegations to the same delegate: one is kept, the duplicate is revoked
  duplicateLive: { total: E18, rows: [{ delegate: B, percent: 60, domainId: col, current: h(1) }, { delegate: C, percent: 40, domainId: col, current: h(2) }], current: [...live, { hash: h(7), delegate: B, domainId: col, cap: 6n * E18 / 10n }] },
  noTotal: { total: 0n, rows: [{ delegate: B, percent: 100, domainId: col }], current: [] },
  zeroShare: { total: E18, rows: [{ delegate: B, percent: 100, domainId: col }, { delegate: C, percent: 0, domainId: col }], current: [] },
  not100: { total: E18, rows: [{ delegate: B, percent: 60, domainId: col }, { delegate: C, percent: 30, domainId: col }], current: [] },
  over100: { total: E18, rows: [{ delegate: B, percent: 60, domainId: col }, { delegate: C, percent: 60, domainId: col }], current: [] },
  twice: { total: E18, rows: [{ delegate: B, percent: 60, domainId: col }, { delegate: B.toUpperCase().replace("0X", "0x"), percent: 40, domainId: col }], current: [] },
  capRoundsToZero: { total: 1n, rows: [{ delegate: B, percent: 60, domainId: col }, { delegate: C, percent: 40, domainId: col }], current: [] },
};
out.planCases = Object.fromEntries(Object.entries(cases).map(([k, c]) => [k, { input: c, plan: planDelegateChanges(c) }]));

// ── planSave: the same edit with a carried voice and its live relays (what the profile's Save does to relays) ──
const voice = { hash: h(0x20), owner: D, chain: [D, A], domainId: col, cap: E18 };
const relays = [
  { hash: h(0x21), parent: voice.hash, delegate: B, domainId: col, cap: capOf(E18, 60) },
  { hash: h(0x22), parent: voice.hash, delegate: C, domainId: col, cap: capOf(E18, 40) },
];
const save = (k) => ({ input: { ...cases[k], voices: [voice], relays }, plan: planSave({ ...cases[k], voices: [voice], relays }) });
out.saveCases = { unchanged: save("unchanged"), newShares: save("newShares"), removeOne: save("removeOne"), removeAll: save("removeAll") };

// ── findCycle ──
const edges = [{ from: B, to: C }, { from: C, to: D }, { from: D, to: B }];
out.cycles = {
  edges,
  cases: [{ from: A, to: B }, { from: D, to: A }, { from: C, to: B }, { from: A, to: A }, { from: B, to: D }].map((p) => ({ proposed: p, check: findCycle(edges, p) })),
};
console.log(JSON.stringify(out, big, 2));
