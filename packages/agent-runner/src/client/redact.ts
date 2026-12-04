export function createRedactor(secrets: Array<string | null | undefined>) {
  const exact = secrets
    .filter((secret): secret is string => typeof secret === "string" && secret.length >= 8)
    .flatMap((secret) => [secret, secret.replace(/^0x/, "")])
    .filter((secret) => secret.length >= 8);
  return (text: string): string => {
    let out = text;
    for (const secret of exact) out = out.split(secret).join("[redacted]");
    return out
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/g, "Bearer [redacted]")
      .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[redacted-jwt]")
      .replace(/("?(?:payment-signature|x-payment)"?\s*[:=]\s*"?)[A-Za-z0-9+/=]{16,}/gi, "$1[redacted]");
  };
}

const SECRET_ENV = ["AGENT_PRIVATE_KEY", "OPENROUTER_API_KEY", "ALCHEMY_API_KEY", "INFURA_API_KEY"];

// RPC errors quote the request URL, which embeds the provider key.
export function createClientRedactor(extra: Array<string | null | undefined> = []) {
  return createRedactor([...extra, ...SECRET_ENV.map((name) => process.env[name])]);
}
