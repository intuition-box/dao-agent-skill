/**
 * Quest: create the member's agent delegation account when it does not exist yet. The deployment is a
 * plain SimpleFactory CREATE2 call anyone may send — the address depends only on the wallet — so the
 * agent's wallet sends it and pays, like the EIP-7702 upgrade. (Right after that upgrade the chain can
 * refuse transactions from the member's own wallet for a while, so the Quest profile cannot be relied on
 * to do it.) Never throws: a failure is reported and retried later (`await-link`).
 */
import type { Address, Hex, PublicClient, WalletClient } from "viem";
import { accountKind, errorMessage } from "./client.js";
import { FRAMEWORK, type Network } from "./networks.js";
import { agentDelegationAccount, checkAccountOnChain } from "./quest.js";

export type AccountDeploy = {
  address: Address;
  /** True only when the account is deployed and is what it should be: a Hybrid DeleGator owned by the wallet alone. */
  deployed: boolean;
  /** Set when this call deployed it. */
  deployTx?: Hex;
  /** Why it is not deployed (or not usable). */
  failure?: string;
};

export async function ensureAgentDelegationAccount(client: PublicClient, net: Network, wallet: Address, sender: () => { client: WalletClient; address: Address }): Promise<AccountDeploy> {
  const { address, factoryData } = await agentDelegationAccount(wallet);
  /** null = not deployed; otherwise whether the code at the address is the expected account. */
  const look = async (): Promise<AccountDeploy | null> => {
    if ((await accountKind(client, address)) === "eoa") return null;
    const problem = await checkAccountOnChain(client, address, wallet);
    return problem ? { address, deployed: false, failure: `${problem.code}: ${problem.reason}` } : { address, deployed: true };
  };
  let deployTx: Hex | undefined;
  try {
    const before = await look();
    if (before) return before;
    const agent = sender();
    deployTx = await agent.client.sendTransaction({ account: agent.client.account!, chain: net.chain, to: FRAMEWORK.simpleFactory, data: factoryData, value: 0n });
    const rc = await client.waitForTransactionReceipt({ hash: deployTx });
    if (rc.status !== "success") throw new Error(`the deployment transaction reverted: ${deployTx}`);
    const after = await look();
    if (!after) throw new Error(`the deployment ${deployTx} was mined but ${address} has no code`);
    return after.deployed ? { ...after, deployTx } : after;
  } catch (e) {
    // Someone else (the Quest profile) may have deployed it meanwhile: what counts is the state now.
    const now = await look().catch(() => null);
    if (now) return now;
    return { address, deployed: false, ...(deployTx ? { deployTx } : {}), failure: errorMessage(e) };
  }
}

/** The two fields commands print for it. */
export const accountDeployJson = (d: AccountDeploy) => ({
  agentDelegationAccount: { address: d.address, deployed: d.deployed, ...(d.deployTx && d.deployed ? { deployTx: d.deployTx } : {}) },
  ...(d.deployed ? {} : { accountDeploy: { status: "failed", reason: d.failure ?? "unknown", ...(d.deployTx ? { tx: d.deployTx } : {}) } }),
});
