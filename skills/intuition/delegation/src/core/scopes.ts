/**
 * What each delegation lets the agent do. Browser-safe: the B2 page builds the same caveats.
 *
 * Security model (see reference/delegation.md):
 *  - Every MultiVault scope pins the first argument (receiver / creator) to the user's account
 *    via AllowedCalldataEnforcer at calldata offset 4, so shares, redeemed TRUST and created
 *    terms can only ever be attributed to the user. The only exception is `create` where the
 *    chain has no `createAtomsFor` (testnet as of November 2026) and the delegator is a B2 smart account:
 *    there is no creator argument to pin; terms are created by the smart account itself.
 *  - Spending is bounded by an optional cumulative cap (NativeTokenTransferAmountEnforcer, which
 *    sums `execution.value` across redemptions) and an optional expiry (TimestampEnforcer).
 *  - All enforcers used here only accept single-call default mode, so batch tricks are rejected.
 */
import { concat, encodePacked, pad, toFunctionSelector, type Address, type Hex } from "viem";
import type { Caveat } from "./delegation.js";
import { FRAMEWORK } from "./networks.js";

export type ScopeName = "positions" | "create" | "gas";
export type DelegationPath = "b2" | "b3";

export type ScopeOptions = {
  /** User's account: receiver of positions / creator of terms. B3: the EOA itself. B2: the EOA owning the smart account. */
  account: Address;
  multiVault: Address;
  /** Cumulative TRUST cap in wei, or null for no cap (explicit user choice). */
  capWei: bigint | null;
  /** Unix seconds after which the delegation is dead, or null for no expiry (explicit user choice). */
  expiresAt: number | null;
  /** B2 only: chain supports createAtomsFor/createTriplesFor (+ CREATION approval). */
  createFor?: boolean;
  /** `gas` scope only. */
  agent?: Address;
  gasPeriodAmountWei?: bigint;
  gasPeriodSeconds?: number;
  gasStart?: number;
  /** Chain time (block.timestamp) — enforcers compare against it, not the local clock. Defaults to now. */
  now?: number;
};

const E = FRAMEWORK.enforcers;
const sel = (sig: string) => toFunctionSelector(`function ${sig}`);

export const POSITION_METHODS = [
  "deposit(address,bytes32,uint256,uint256)",
  "depositBatch(address,bytes32[],uint256[],uint256[],uint256[])",
  "redeem(address,bytes32,uint256,uint256,uint256)",
  "redeemBatch(address,bytes32[],uint256[],uint256[],uint256[])",
];
export const CREATE_METHODS = ["createAtoms(bytes[],uint256[])", "createTriples(bytes32[],bytes32[],bytes32[],uint256[])"];
export const CREATE_FOR_METHODS = [
  "createAtomsFor(address,bytes[],uint256[])",
  "createTriplesFor(address,bytes32[],bytes32[],bytes32[],uint256[])",
];

export const caveat = {
  allowedTargets: (targets: Address[]): Caveat => ({
    enforcer: E.allowedTargets,
    terms: concat(targets.map((t) => encodePacked(["address"], [t]))),
    args: "0x",
  }),
  allowedMethods: (methods: string[]): Caveat => ({
    enforcer: E.allowedMethods,
    terms: concat(methods.map(sel)),
    args: "0x",
  }),
  /** calldata[4:36] (first ABI argument) must equal `who`. Terms: uint256 startIndex ‖ expected bytes. */
  pinFirstArg: (who: Address): Caveat => ({
    enforcer: E.allowedCalldata,
    terms: encodePacked(["uint256", "bytes32"], [4n, pad(who, { size: 32 })]),
    args: "0x",
  }),
  exactCalldata: (data: Hex): Caveat => ({ enforcer: E.exactCalldata, terms: data, args: "0x" }),
  /** Cumulative native value across all redemptions of this delegation. Terms: abi.encode(uint256). */
  totalValueCap: (wei: bigint): Caveat => ({
    enforcer: E.nativeTokenTransferAmount,
    terms: encodePacked(["uint256"], [wei]),
    args: "0x",
  }),
  /** Terms: uint128 validAfter ‖ uint128 validBefore (0 = unset, bounds exclusive). */
  expiresAt: (unixSeconds: number): Caveat => ({
    enforcer: E.timestamp,
    terms: encodePacked(["uint128", "uint128"], [0n, BigInt(unixSeconds)]),
    args: "0x",
  }),
  /** Only these addresses may redeem (msg.sender of redeemDelegations). Terms: packed 20-byte addresses. */
  redeemer: (who: Address[]): Caveat => ({
    enforcer: E.redeemer,
    terms: concat(who.map((w) => encodePacked(["address"], [w]))),
    args: "0x",
  }),
  /** Terms: periodAmount ‖ periodDuration ‖ startDate (3 × uint256). */
  periodicNative: (amountWei: bigint, periodSeconds: number, start: number): Caveat => ({
    enforcer: E.nativeTokenPeriodTransfer,
    terms: encodePacked(["uint256", "uint256", "uint256"], [amountWei, BigInt(periodSeconds), BigInt(start)]),
    args: "0x",
  }),
};

export type ScopeSummary = {
  scope: ScopeName;
  target: Address;
  methods: string[];
  pinned: string | null;
  capWei: string | null;
  expiresAt: number | null;
  periodic?: { amountWei: string; periodSeconds: number; start: number };
};

export function buildScope(scope: ScopeName, path: DelegationPath, o: ScopeOptions): { caveats: Caveat[]; summary: ScopeSummary } {
  const caveats: Caveat[] = [];
  let summary: ScopeSummary;

  if (scope === "positions") {
    caveats.push(caveat.allowedTargets([o.multiVault]), caveat.allowedMethods(POSITION_METHODS), caveat.pinFirstArg(o.account));
    summary = { scope, target: o.multiVault, methods: POSITION_METHODS, pinned: `receiver == ${o.account}`, capWei: null, expiresAt: null };
  } else if (scope === "create") {
    // B3: the delegator *is* the account, so plain createAtoms/createTriples attribute to it.
    // B2 + createFor: pin the creator argument to the account. B2 without createFor: smart account creates.
    const useFor = path === "b2" && o.createFor === true;
    const methods = useFor ? CREATE_FOR_METHODS : CREATE_METHODS;
    caveats.push(caveat.allowedTargets([o.multiVault]), caveat.allowedMethods(methods));
    if (useFor) caveats.push(caveat.pinFirstArg(o.account));
    summary = {
      scope,
      target: o.multiVault,
      methods,
      pinned: useFor ? `creator == ${o.account}` : path === "b3" ? `msg.sender == ${o.account} (delegator)` : null,
      capWei: null,
      expiresAt: null,
    };
  } else {
    if (path !== "b3") throw new Error("the gas refill permission exists only for your-own-wallet setups — smart-account setups fund gas with a MetaMask budget");
    if (!o.agent || !o.gasPeriodAmountWei || !o.gasPeriodSeconds) throw new Error("gas scope needs agent, amount and period");
    const start = o.gasStart ?? o.now ?? Math.floor(Date.now() / 1000);
    caveats.push(
      caveat.allowedTargets([o.agent]),
      caveat.exactCalldata("0x"),
      caveat.periodicNative(o.gasPeriodAmountWei, o.gasPeriodSeconds, start),
    );
    summary = {
      scope,
      target: o.agent,
      methods: ["<plain TRUST transfer>"],
      pinned: `recipient == agent ${o.agent}`,
      capWei: null,
      expiresAt: null,
      periodic: { amountWei: o.gasPeriodAmountWei.toString(), periodSeconds: o.gasPeriodSeconds, start },
    };
  }

  if (scope !== "gas" && o.capWei !== null) {
    if (o.capWei <= 0n) throw new Error("cap must be > 0 (pass null for no cap)");
    caveats.push(caveat.totalValueCap(o.capWei));
    summary.capWei = o.capWei.toString();
  }
  if (o.expiresAt !== null) {
    if (o.expiresAt <= (o.now ?? Math.floor(Date.now() / 1000))) throw new Error("expiry must be in the future");
    caveats.push(caveat.expiresAt(o.expiresAt));
    summary.expiresAt = o.expiresAt;
  }
  return { caveats, summary };
}

/**
 * Quest variant: the ceiling the user's wallet grants to its agent delegation account. Same caveats as
 * the direct delegation of that scope, in the same order, plus — last — a RedeemerEnforcer caveat naming
 * the agent's wallet: only the agent key can redeem a chain that goes through this ceiling.
 */
export function buildCeiling(scope: "positions" | "create", o: ScopeOptions & { agent: Address }): { caveats: Caveat[]; summary: ScopeSummary } {
  const { caveats, summary } = buildScope(scope, "b3", o);
  return { caveats: [...caveats, caveat.redeemer([o.agent])], summary };
}

/** Recommended defaults shown at signing (user can change or opt out). */
export const DEFAULTS = {
  expiryDays: 30,
  /** Quest ceilings: long-lived, the working link set in the Quest profile carries the day-to-day expiry. */
  ceilingExpiryDays: 365,
  gasPeriodAmount: "1", // TRUST
  gasPeriodDays: 7,
  /** Agent tops itself up from the gas delegation / 7715 budget below this balance. */
  minAgentGas: "0.05",
};
