import { parseAbi } from "viem";

export const delegationManagerAbi = parseAbi([
  "struct Caveat { address enforcer; bytes terms; bytes args; }",
  "struct Delegation { address delegate; address delegator; bytes32 authority; Caveat[] caveats; uint256 salt; bytes signature; }",
  "function redeemDelegations(bytes[] _permissionContexts, bytes32[] _modes, bytes[] _executionCallDatas)",
  "function disableDelegation(Delegation _delegation)",
  "function disabledDelegations(bytes32) view returns (bool)",
  "function getDelegationHash(Delegation _input) pure returns (bytes32)",
  "function getDomainHash() view returns (bytes32)",
  "function paused() view returns (bool)",
  "function VERSION() view returns (string)",
]);

/** Shared by the 7702 stateless DeleGator and the Hybrid DeleGator. */
export const deleGatorAbi = parseAbi([
  "struct Caveat { address enforcer; bytes terms; bytes args; }",
  "struct Delegation { address delegate; address delegator; bytes32 authority; Caveat[] caveats; uint256 salt; bytes signature; }",
  "struct Execution { address target; uint256 value; bytes callData; }",
  "function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)",
  "function disableDelegation(Delegation _delegation)",
  "function execute(Execution _execution) payable",
  "function owner() view returns (address)",
  "function getNonce() view returns (uint256)",
]);

/** HybridDeleGator views used to check the Quest agent delegation account (owner = the user's wallet, no passkey). */
export const hybridAbi = parseAbi([
  "function owner() view returns (address)",
  "function getKeyIdHashesCount() view returns (uint256)",
  "function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)",
]);

export const entryPointAbi = parseAbi([
  "struct PackedUserOperation { address sender; uint256 nonce; bytes initCode; bytes callData; bytes32 accountGasLimits; uint256 preVerificationGas; bytes32 gasFees; bytes paymasterAndData; bytes signature; }",
  "function handleOps(PackedUserOperation[] ops, address beneficiary)",
  "function getNonce(address sender, uint192 key) view returns (uint256)",
  "function depositTo(address account) payable",
  "function balanceOf(address account) view returns (uint256)",
]);

export const multiVaultAbi = parseAbi([
  "function deposit(address receiver, bytes32 termId, uint256 curveId, uint256 minShares) payable returns (uint256)",
  "function depositBatch(address receiver, bytes32[] termIds, uint256[] curveIds, uint256[] assets, uint256[] minShares) payable returns (uint256[])",
  "function redeem(address receiver, bytes32 termId, uint256 curveId, uint256 shares, uint256 minAssets) returns (uint256)",
  "function redeemBatch(address receiver, bytes32[] termIds, uint256[] curveIds, uint256[] shares, uint256[] minAssets) returns (uint256[])",
  "function createAtoms(bytes[] data, uint256[] assets) payable returns (bytes32[])",
  "function createTriples(bytes32[] subjectIds, bytes32[] predicateIds, bytes32[] objectIds, uint256[] assets) payable returns (bytes32[])",
  "function createAtomsFor(address creator, bytes[] data, uint256[] assets) payable returns (bytes32[])",
  "function createTriplesFor(address creator, bytes32[] subjectIds, bytes32[] predicateIds, bytes32[] objectIds, uint256[] assets) payable returns (bytes32[])",
  "function approve(address sender, uint8 approvalType)",
  "function getAtomCost() view returns (uint256)",
  "function getTripleCost() view returns (uint256)",
  "function calculateAtomId(bytes data) pure returns (bytes32)",
  "function calculateTripleId(bytes32 subjectId, bytes32 predicateId, bytes32 objectId) pure returns (bytes32)",
  "function isTermCreated(bytes32 id) view returns (bool)",
  "function previewDeposit(bytes32 termId, uint256 curveId, uint256 assets) view returns (uint256 shares, uint256 assetsAfterFees)",
  "function previewRedeem(bytes32 termId, uint256 curveId, uint256 shares) view returns (uint256 assetsAfterFees, uint256 sharesUsed)",
  "function maxRedeem(address sender, bytes32 termId, uint256 curveId) view returns (uint256)",
  "function getBondingCurveConfig() view returns ((address registry, uint256 defaultCurveId))",
]);

/** MultiVault `approve(sender, uint8)` bit flags. CREATION (4) exists only where `createAtomsFor` is deployed. */
export const APPROVAL = { NONE: 0, DEPOSIT: 1, REDEMPTION: 2, BOTH: 3, CREATION: 4, ALL: 7 } as const;
