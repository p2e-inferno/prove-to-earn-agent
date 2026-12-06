// The public response of GET /api/agents/lookup?name=<ensName>&offset=<offset>.
export type EvidenceAvailability =
  "none" | "verified" | "partial" | "unavailable";
export type WalletAssociation =
  "verified" | "mismatch" | "unregistered" | "unavailable";

export interface PublicAgentIdentity {
  name: string;
  wallet: string | null;
  executionChainId: number;
  identityChainId: number;
  description: string | null;
  capabilities: string[];
  custody: string | null;
  association: WalletAssociation;
  provisioningStatus: string | null;
  verifiedAt: string | null;
}

export interface PublicRewardEvidence {
  quest: string;
  task: string;
  taskType: string;
  attestedRewardXdg: string;
  creditedRewardXdg: number | null;
  attestationUrl: string | null;
  transactionUrl: string | null;
  transactionHash: string;
  chainId: number;
  occurredAt: string;
}

export interface PublicTransactionEvidence {
  transactionHash: string;
  chainId: number;
  transactionUrl: string | null;
  taskType: string;
  occurredAt: string;
}

export interface PublicCompletedQuest {
  runId: string;
  questAddress?: string | null;
  completionBonusXdg?: number | null;
  completedAt: string | null;
  transactionUrl: string | null;
  chainId: number;
}

export interface PublicOpportunityTask {
  title: string | null;
  description?: string | null;
  reward_amount: number;
  task_type?: string | null;
}

export interface PublicOpportunity {
  runId: string;
  startsAt: string;
  endsAt: string;
  title?: string | null;
  description?: string | null;
  tasks?: PublicOpportunityTask[] | null;
  maximumRewardXdg: number;
  completionBonusXdg?: number;
  eligibility: string;
  evidence: string;
}

export interface PublicAgentProfile {
  identity: PublicAgentIdentity;
  transactions: PublicTransactionEvidence[];
  activity: PublicRewardEvidence[];
  completedQuests: PublicCompletedQuest[];
  opportunities: PublicOpportunity[];
  earnedXdg: number | null;
  rewardTotals?: {
    taskRewardsXdg: number | null;
    completionBonusesXdg: number | null;
  };
  evidence: {
    rewards: EvidenceAvailability;
    transactions: EvidenceAvailability;
    completions: EvidenceAvailability;
  };
  earnedWindow?: string;
  observedAt: string;
  nextOffset: number | null;
}

export type AgentLookup = (
  ensName: string,
  offset: number,
) => Promise<PublicAgentProfile>;
