export const MARK = "[segredo removido]";
export const REDACTION_NOTICE =
  "Padrões conhecidos de credenciais são ocultados. Isso não garante a ausência de segredos: revise o pacote antes de compartilhar.";

const WHOLE_SECRET = [
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|secret_[A-Za-z0-9]{30,}|ntn_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16})\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /\bAIza[A-Za-z0-9_-]{35}/g,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /\bnpm_[A-Za-z0-9]{36}\b/g,
];
// Group 1 is the readable context that stays; only the value after it is removed.
const SECRET_VALUE = [
  /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@"'<>]+:)(?!\$|<|\[)[^\s/@"'<>]{3,}(?=@)/gi,
  /(\bBearer\s+)[A-Za-z0-9._~+/=-]{20,}/g,
  // Uppercase names only, so ordinary code such as `const token = read()` survives.
  /(\b[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]*[ \t]*=[ \t]*["']?)(?!\$|<|\[|\{)[^\s"'`;]{8,}/g,
];

export interface RedactionCounter {
  count: number;
}

/** Detects known patterns: it lowers the risk but does not prove that no secret remains. */
export function redact(text: string, counter?: RedactionCounter): string {
  const count = () => {
    if (counter) counter.count += 1;
  };
  let result = String(text);
  for (const pattern of WHOLE_SECRET) {
    result = result.replace(pattern, () => {
      count();
      return MARK;
    });
  }
  for (const pattern of SECRET_VALUE) {
    result = result.replace(pattern, (_match, prefix: string) => {
      count();
      return prefix + MARK;
    });
  }
  return result;
}

function redactUnknown(value: unknown, counter?: RedactionCounter): unknown {
  if (typeof value === "string") return redact(value, counter);
  if (Array.isArray(value)) return value.map((item) => redactUnknown(item, counter));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactUnknown(item, counter)]),
    );
  }
  return value;
}

/** Copies the structure and hides secrets in every text inside it. */
export const redactDeep = <T>(value: T, counter?: RedactionCounter): T =>
  redactUnknown(value, counter) as T;
