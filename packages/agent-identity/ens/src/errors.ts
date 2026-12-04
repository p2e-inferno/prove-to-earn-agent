export type EnsIdentityErrorCode =
  | "INVALID_AGENT_NAME"
  | "ENS_RESOLVER_MISMATCH"
  | "ENS_NAME_UNAVAILABLE"
  | "ENS_PUBLISHER_BUSY"
  | "ENS_WALLET_MISMATCH"
  | "ENS_METADATA_UNAVAILABLE";

// The message is the bare code so callers can keep matching on /^ENS_[A-Z_]+$/.
export class EnsIdentityError extends Error {
  constructor(readonly code: EnsIdentityErrorCode) {
    super(code);
    this.name = "EnsIdentityError";
  }
}
