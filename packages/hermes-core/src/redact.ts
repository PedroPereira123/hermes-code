export const MARK = "[segredo removido]";
export const REDACTION_NOTICE =
  "Padrões conhecidos de credenciais são ocultados. Isso não garante a ausência de segredos: revise o pacote antes de compartilhar.";

interface SecretPattern {
  readonly name: string;
  readonly pattern: RegExp;
}

const WHOLE_SECRET: ReadonlyArray<SecretPattern> = [
  {
    name: "provider_token",
    pattern:
      /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|secret_[A-Za-z0-9]{30,}|ntn_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16})\b/g,
  },
  { name: "hermes_grant", pattern: /\bhag_[A-Za-z0-9_-]{16,}/g },
  {
    // A key that was cut before its END line is removed up to the end of the text.
    name: "pem_private_key",
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  },
  {
    name: "json_web_token",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  },
  { name: "slack_token", pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { name: "google_api_key", pattern: /\bAIza[A-Za-z0-9_-]{35}/g },
  { name: "stripe_key", pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g },
  { name: "npm_token", pattern: /\bnpm_[A-Za-z0-9]{36}\b/g },
];

// Group 1 is the readable context that stays; only the value after it is removed. A value that
// starts with `$`, `<`, `[`, or `{` is a placeholder and survives.
const SECRET_VALUE: ReadonlyArray<SecretPattern> = [
  {
    // Only the last character of the scheme: scanning all of it is quadratic on long text.
    name: "url_credentials",
    pattern: /([a-z0-9+.-]:\/\/[^\s/:@"'<>]+:)(?!\$|<|\[)[^\s/@"'<>]{3,}(?=@)/gi,
  },
  {
    name: "authorization_header",
    pattern:
      /(\bAuthorization\\?["']?[ \t]*[:=][ \t]*\\?["']?(?:Basic|Bearer|Token)[ \t]+)[A-Za-z0-9._~+/=-]{8,}/gi,
  },
  { name: "bearer_token", pattern: /(\bBearer\s+)[A-Za-z0-9._~+/=-]{20,}/g },
  {
    // The whole header goes, because any of its cookies can hold the session.
    name: "cookie_header",
    pattern:
      /(\b(?:Set-)?Cookie\\?["']?[ \t]*:[ \t]*\\?["']?)(?=[^\r\n"'`]{0,4096}=["']?[^\s$<[{;"'`])(?:="[^"\r\n]*"|[^\r\n"'`])+/gi,
  },
  {
    // `session_id` is also a common variable, so its value needs a sign of randomness.
    name: "session_cookie",
    pattern:
      /(\b(?:t3_session|connect\.sid|session_id(?=[ \t]*=[^;"'`]{0,200}[A-Z0-9%+/-]))[ \t]*=[ \t]*\\?["']?)(?!\$|<|\[|\{|=|[\w$.]+\()[^\s"'`;]{8,}/g,
  },
  {
    // Uppercase names only, so ordinary code such as `const token = read()` survives.
    name: "environment_secret",
    pattern:
      /(\b[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]*[ \t]*=[ \t]*["']?)(?!\$|<|\[|\{)[^\s"'`;]{8,}/g,
  },
  {
    // `password: "value"`: a quoted value without spaces is data, never an expression.
    name: "quoted_secret",
    pattern:
      /((?:secret|token|password|passwd|(?:api|private|access)[_-]?key)\\?["'`]?[ \t]*(?::=|[:=])[ \t]*\\?(["'`]))(?!\$|<|\[|\{)(?:(?!\\?\2)\S){8,}(?=\\?\2)/gi,
  },
  {
    // `password=value` and `password: value` outside code: the value needs a digit, and calls,
    // type names, and `const` declarations are expressions.
    name: "assigned_secret",
    pattern:
      /((?:secret|token|password|passwd|(?:api|private|access)[_-]?key)(?<!\b(?:const|let|var)[ \t]{1,8}[\w$]{0,60})\\?["'`]?[ \t]*(?::=|[:=])[ \t]*\\?["'`]?)(?!\$|<|\[|\{|[=>]|[\w$.]+\(|(?:Big)?U?int\d|Float\d)(?=[^\s"'`;]{0,200}\d)[^\s"'`;]{8,}/gi,
  },
  {
    // `password=value` with no spaces, as in a query string or an ini file, where a symbol is
    // enough to tell a passphrase from an identifier.
    name: "compact_secret",
    pattern:
      /((?:secret|token|password|passwd|(?:api|private|access)[_-]?key)=)(?!\$|<|\[|\{|[=>]|[\w$.]+\()(?=[^\s"'`;]{0,200}[-+/!@#%^&*~])[^\s"'`;]{8,}/gi,
  },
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
  for (const { pattern } of WHOLE_SECRET) {
    result = result.replace(pattern, () => {
      count();
      return MARK;
    });
  }
  for (const { pattern } of SECRET_VALUE) {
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

// The body of a key that lost its BEGIN line cannot be delimited, so `redact` cannot remove it.
const ORPHAN_KEY_END: SecretPattern = {
  name: "pem_private_key_fragment",
  pattern: /-----END [A-Z ]*PRIVATE KEY-----/,
};
const DETECTED = [...WHOLE_SECRET, ...SECRET_VALUE, ORPHAN_KEY_END];
// Characters that show nothing on screen and can split a secret so that no pattern matches it.
const INVISIBLE = /[\u00AD\u180E\u200B-\u200F\u2060-\u2064\uFEFF]/g;

/** Names of the patterns that still match, never what they matched. */
export function findResidualSecrets(text: string): ReadonlyArray<string> {
  const visible = text.replace(INVISIBLE, "");
  // `search` always starts at 0 and leaves `lastIndex` alone, unlike `test` on a global pattern.
  return DETECTED.filter(({ pattern }) => visible.search(pattern) !== -1).map(({ name }) => name);
}
