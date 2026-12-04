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
