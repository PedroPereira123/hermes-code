export const MARK = "[segredo removido]";
export const REDACTION_NOTICE =
  "Padrões conhecidos de credenciais são ocultados. Isso não garante a ausência de segredos: revise o pacote antes de compartilhar.";

/** Where a secret starts and ends. The readable context around it stays. */
interface SecretSpan {
  readonly name: string;
  readonly start: number;
  readonly end: number;
}
/** Every finder reads the text once, in time proportional to its length, whatever it holds. */
type SecretFinder = (text: string) => Iterable<SecretSpan>;

/**
 * The first group of a pattern, when it has one, is context that stays. Every match must have one
 * of `needed`, when given: looking for these is much faster than the pattern.
 */
const byPattern = (name: string, pattern: RegExp, needed?: ReadonlyArray<string>): SecretFinder =>
  function* (text) {
    if (needed !== undefined && !needed.some((part) => text.includes(part))) return;
    for (const match of text.matchAll(pattern)) {
      const end = match.index + match[0].length;
      yield { name, start: match.index + (match[1]?.length ?? 0), end };
    }
  };

/**
 * Tells where `pattern` next matches at or after a position, or the length of the text. Positions
 * may only grow, so all the calls together read the text once.
 */
function forward(text: string, pattern: RegExp): (from: number) => number {
  let found = -1;
  return (from) => {
    if (found < from) {
      pattern.lastIndex = from;
      found = pattern.exec(text)?.index ?? text.length;
    }
    return found;
  };
}

const COOKIE_VALUE = /(?:="[^"\r\n]*"|[^\r\n"'`])+/y;

/** The whole header goes, because any of its cookies can hold the session. */
const cookieHeaders: SecretFinder = function* (text) {
  const header = /\b(?:Set-)?Cookie\\?["']?[ \t]*:[ \t]*\\?["']?/gi;
  const nextPair = forward(text, /=["']?[^\s$<[{;"'`]/g);
  const nextStop = forward(text, /[\r\n"'`]/g);
  while (header.exec(text) !== null) {
    const start = header.lastIndex;
    if (nextPair(start) >= nextStop(start)) continue;
    COOKIE_VALUE.lastIndex = start;
    COOKIE_VALUE.test(text);
    header.lastIndex = COOKIE_VALUE.lastIndex;
    yield { name: "cookie_header", start, end: header.lastIndex };
  }
};

const SESSION_KEY = /(?:^|\W)(?:t3_session(?:_[A-Za-z0-9]{1,16}){0,2}|connect\.sid|session_id)$/;
const ENVIRONMENT_KEYWORD =
  /SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|SENHA|API_KEY|PRIVATE_KEY|ACCESS_KEY/;
const SECRET_KEY =
  /(?:secret|token|password|passwd|passphrase|senha|(?:api|private|access)[_-]?key)$/i;
const DECLARED = /\b(?:const|let|var)[ \t]{1,8}$/i;
const CALL = /[\w$.?]+\(/y;
const NUMERIC_TYPE = /(?:(?:Big)?U?int|Float)\d/iy;
const ENVIRONMENT_READ =
  /(?:process|import\.meta|Deno|Bun)\.env(?:\[["'`]|(?:\??\.[A-Za-z_$][\w$]*)+(?=[!,)\]}]*(?:$|[\s;]|\?\?|\|\|)))/y;
// Digits would make any of these look like a generated value, so a name that has one is not enough.
const MEMBER_READ =
  /[A-Za-z_$]+(?:(?:\??\.[A-Za-z_$]+)*(?:\(|\[["'`])|(?:\??\.[A-Za-z_$]+)+(?=[!,)\]}]*(?:$|[\s;]|\?\?|\|\|)))/y;
const VARIABLE_READ = /[A-Za-z_$]+(?=[!,)\]}]*(?:$|[\s;]|\?\?|\|\|))/y;
const SHORTEST_VALUE = 8;

const startsAt = (text: string, pattern: RegExp, at: number): boolean => {
  pattern.lastIndex = at;
  return pattern.test(text);
};

/**
 * Values given to a name that announces a secret, as in `password: value` or `API_KEY=value`. A
 * value that starts with `$`, `<`, `[`, or `{` is a placeholder and survives, and so does code that
 * reads the secret from somewhere else.
 */
const assignments: SecretFinder = function* (text) {
  const assignment = /(?<![\w$.-])([\w$.-]+)(\\?["'`]?([ \t]*)(:=|[:=])[ \t]*(?:\\?(["'`]))?)/g;
  const nextEnd = forward(text, /[\s"'`;]/g);
  const nextSpace = forward(text, /\s/g);
  const nextDigit = forward(text, /\d/g);
  const nextSymbol = forward(text, /[-+/!@#%^&*~]/g);
  const nextRandom = forward(text, /[A-Z0-9%+/-]/g);
  const nextQuote = new Map(
    ['"', "'", "`"].map((quote) => [quote, forward(text, new RegExp(quote, "g"))]),
  );

  const secretAt = (match: RegExpExecArray, start: number): Omit<SecretSpan, "start"> | null => {
    const [, key = "", operator = "", space, sign, quote] = match;
    const first = text.charAt(start);
    // At the end of the text `first` is empty, which every string includes.
    if ("$<[{".includes(first)) return null;
    const end = nextEnd(start);
    const long = end - start >= SHORTEST_VALUE;
    const compared = first === "=" || first === ">";
    const isCall = startsAt(text, CALL, start);
    const readsEnvironment = quote === undefined && startsAt(text, ENVIRONMENT_READ, start);
    const before = text.slice(Math.max(0, match.index - 14), match.index);
    const declared = /^[\w$]+$/.test(key) && DECLARED.test(before);

    if (SESSION_KEY.test(key) && (sign === "=" || quote !== undefined)) {
      // `session_id` is also a common variable, so its value needs a sign of randomness.
      const random = !key.endsWith("session_id") || nextRandom(start) < end;
      if (long && random && first !== "=" && !isCall) return { name: "session_cookie", end };
    }

    const name = key.slice(Math.max(...[".", "-", "$"].map((at) => key.lastIndexOf(at))) + 1);
    if (sign !== ":" && /^[A-Z0-9_]+$/.test(name) && ENVIRONMENT_KEYWORD.test(name)) {
      // An environment file puts no space before the sign, and there `a.b` is a plain value.
      const code =
        readsEnvironment ||
        ((!!space || declared) && startsAt(text, MEMBER_READ, start)) ||
        (declared && (isCall || startsAt(text, VARIABLE_READ, start)));
      if (long && (quote !== undefined || !code)) return { name: "environment_secret", end };
    }

    if (!SECRET_KEY.test(key)) return null;
    if (quote !== undefined) {
      // A quoted value without spaces is data, never an expression.
      const closing = nextQuote.get(quote)?.(start) ?? text.length;
      const close = text.charAt(closing - 1) === "\\" ? closing - 1 : closing;
      const whole = closing < text.length && nextSpace(start) >= close;
      if (whole && close - start >= SHORTEST_VALUE) return { name: "quoted_secret", end: close };
    }
    if (!long || compared || isCall || readsEnvironment) return null;
    // Outside code the value needs a digit, because type names and variables rarely have one.
    if (!declared && nextDigit(start) < end && !startsAt(text, NUMERIC_TYPE, start)) {
      return { name: "assigned_secret", end };
    }
    // With no spaces, as in a query string, a symbol tells a passphrase from an identifier.
    return operator === "=" && nextSymbol(start) < end ? { name: "compact_secret", end } : null;
  };

  for (let match = assignment.exec(text); match !== null; match = assignment.exec(text)) {
    const start = assignment.lastIndex;
    const secret = secretAt(match, start);
    if (secret === null) continue;
    assignment.lastIndex = secret.end;
    yield { ...secret, start };
  }
};

/** Only as many lines as the header announces, because any text can come next. */
const puttyKey: SecretFinder = function* (text) {
  const line = /[A-Za-z0-9+/=]{4,}(?:\r?\n|$)/y;
  for (const match of text.matchAll(/\bPrivate-Lines: (\d{1,4})\r?\n/g)) {
    const start = match.index + match[0].length;
    let end = start;
    line.lastIndex = start;
    for (let left = Number(match[1]); left > 0 && line.test(text); left -= 1) end = line.lastIndex;
    if (end > start) yield { name: "putty_private_key", start, end };
  }
};

/**
 * Where a quoted value ends, on its own line. A quote inside it is written as `\"`, `""`, `'\''`,
 * or `` `" ``, and any of these can also be the end, when no other quote follows. An escaped value,
 * as in JSON inside a text, ends at the next quote that is escaped as much as its first one.
 */
function endOfQuoted(text: string, start: number, quote: string, isEscaped: boolean) {
  let last: number | undefined;
  for (let at = start; at < text.length && !"\r\n".includes(text.charAt(at)); at += 1) {
    if (text.charAt(at) !== quote) continue;
    let slashes = 0;
    while (at - slashes > start && text.charAt(at - slashes - 1) === "\\") slashes += 1;
    if (isEscaped) {
      if (slashes < 3) return at - Math.min(slashes, 1);
      continue;
    }
    const isShell = text.startsWith(`${quote}\\${quote}${quote}`, at);
    const isDoubled = text.charAt(at + 1) === quote;
    const isGrave = quote === '"' && at > start && text.charAt(at - 1) === "`";
    if (slashes % 2 === 0 && !isShell && !isDoubled && !isGrave) return at;
    last = at;
    at += isShell ? 3 : isDoubled ? 1 : 0;
  }
  return last;
}

/** A text that asks a person for a password, such as the label of a field. */
const INSTRUCTION =
  /^\s*(?:informe|digite|insira|escolha|crie|confirme|repita|type|enter|choose|create|confirm|repeat)[ \t].*?(?<![a-zà-ÿ])(?:senha|frase|pass(?:word|phrase))(?![a-zà-ÿ])/i;

/**
 * A phrase has spaces, so only its quotes tell where it ends. A name in capitals is a variable of
 * the environment. Under any other name, an instruction that asks for a password is a label.
 */
const quotedPhrases: SecretFinder = function* (text) {
  const announced =
    /(PASSPHRASE|PASSWORD|PASSWD|SENHA|[Pp]ass(?:word|wd|[Pp]hrase)|[Ss]enha)\\?["']?[ \t]{0,8}(?::=|[:=])[ \t]{0,8}(\\?)(["'`])/g;
  for (let match = announced.exec(text); match !== null; match = announced.exec(text)) {
    const [, name = "", slash, quote = ""] = match;
    const start = announced.lastIndex;
    const end = endOfQuoted(text, start, quote, slash !== "");
    if (end === undefined || end - start < SHORTEST_VALUE) continue;
    const value = text.slice(start, end);
    if (!/\S/.test(value) || !/\s/.test(value) || /^\s*[$<[{]/.test(value)) continue;
    // With a quote in it, the value may have ended before the word that makes it an instruction.
    const isLabel = !value.includes(quote) && INSTRUCTION.test(value);
    if (isLabel && name !== name.toUpperCase()) continue;
    announced.lastIndex = end;
    yield { name: "quoted_passphrase", start, end };
  }
};

// T6, BY-10. Each repetition is bounded or stops at a character that starts the next match, so these
// also read the text once. A value that starts with `$`, `<`, `[`, or `{` is a placeholder.
const T6_FINDERS: ReadonlyArray<SecretFinder> = [
  quotedPhrases,
  byPattern(
    "volume_password",
    /(\b(?:veracrypt|VeraCrypt|VERACRYPT)(?:\.exe)?["']?[ \t][^\r\n]{0,300}?(?<=[ \t])(?:\/p|\/password|-p|--password)[ \t=]{1,8})(?!["']?[$<[{])(?:"[^"\r\n]{1,128}"|'[^'\r\n]{1,128}'|[^\s"']{1,128})/g,
    ["veracrypt", "VeraCrypt", "VERACRYPT"],
  ),
  byPattern(
    "command_password",
    /(\bcurl(?:\.exe)?[ \t][^\r\n]{0,300}?(?<=[ \t])(?:-u|--user)[ \t=]{1,8}["']?[^\s:"'$<[{]{1,128}:)(?![$<[{])[^\s"']{3,128}/g,
    ["curl"],
  ),
  byPattern("connection_password", /(;[ \t]{0,8}(?:pwd|Pwd|PWD)=)(?![$<[{])[^;\s"'`]{4,}/g, [
    "pwd=",
    "Pwd=",
    "PWD=",
  ]),
  byPattern("storage_key", /(\b(?:AccountKey|SharedAccessKey)=)[A-Za-z0-9+/]{20,}={0,2}/g, [
    "AccountKey=",
    "SharedAccessKey=",
  ]),
  byPattern(
    "signed_url",
    /([?&](?:sig|wsTicket|X-Amz-Signature|X-Goog-Signature)=)[A-Za-z0-9%+/=_.~-]{16,}/g,
    ["sig=", "wsTicket=", "Signature="],
  ),
  byPattern(
    "webhook_url",
    /(\/\/(?:hooks\.slack\.com\/(?:services|workflows|triggers)\/|(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/\d{1,20}\/))[\w/-]{20,}/g,
    ["hooks.slack.com/", "/api/webhooks/"],
  ),
  puttyKey,
  byPattern(
    "service_token",
    /glpat-[\w-]{20,}(?:\.[\w-]+)*|(?<![A-Za-z0-9])hf_[A-Za-z0-9]{30,}|do[opr]_v1_[0-9a-f]{64}|gsk_[A-Za-z0-9]{30,}|(?<![A-Za-z0-9])xai-[A-Za-z0-9]{40,}|sbp_[0-9a-f]{40}|\bya29\.[\w-]{20,}|(?<![\w/])1\/\/0[\w-]{30,}|GOCSPX-[\w-]{20,}|ASIA[0-9A-Z]{16}(?![0-9A-Za-z])|\bSG\.[\w-]{16,}\.[\w-]{32,}|(?<=(?<!\d)\d{8,10}):AA[\w-]{32,33}(?![\w-])/g,
    [
      "glpat-",
      "hf_",
      "_v1_",
      "gsk_",
      "xai-",
      "sbp_",
      "ya29.",
      "1//0",
      "GOCSPX-",
      "ASIA",
      "SG.",
      ":AA",
    ],
  ),
];

// `\b` sees no boundary next to `_` or a digit, and names of files often put one there. So a prefix
// that no word contains needs nothing before it. `sk-` also ends words like "task-", so after a
// letter its value needs a digit and no hyphen.
const FINDERS: ReadonlyArray<SecretFinder> = [
  byPattern(
    "provider_token",
    /gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?<![A-Za-z])sk-[A-Za-z0-9_-]{20,}|sk-(?:(?:proj|svcacct|admin|ant-[a-z0-9]+)-)?(?=[A-Za-z_]*\d)[A-Za-z0-9_]{20,}|secret_[A-Za-z0-9]{30,}|ntn_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16}(?![0-9A-Za-z])/g,
  ),
  byPattern("hermes_grant", /hag_[A-Za-z0-9_-]{16,}/g),
  // A key that was cut before its END line is removed up to the end of the text.
  byPattern(
    "pem_private_key",
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  ),
  // The lookahead settles on one start for each run of characters, so no run is read again.
  byPattern(
    "json_web_token",
    /(?<![\w-])(?=([\w-]*?)(?:(?<![A-Za-z])eyJ|eyJ(?=hbGci|0eXAi|raWQi))[\w-]{8})\1eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g,
  ),
  byPattern("slack_token", /xox[abposr]-[A-Za-z0-9-]{10,}/g),
  byPattern("google_api_key", /AIza[A-Za-z0-9_-]{35}/g),
  byPattern("stripe_key", /(?:sk|rk)_(?:live|test)_(?=[A-Za-z]*\d)[A-Za-z0-9]{16,}/g),
  byPattern("npm_token", /npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])/g),
  // Only the last character of the scheme: scanning all of it is quadratic on long text.
  byPattern("url_credentials", /([a-z0-9+.-]:\/\/[^\s/:@"'<>]+:)(?!\$|<|\[)[^\s/@"'<>]{3,}(?=@)/gi),
  byPattern(
    "authorization_header",
    /(Authorization\\?["']?[ \t]*[:=][ \t]*\\?["']?(?:Basic|Bearer|Token)[ \t]+)[A-Za-z0-9._~+/=-]{8,}/gi,
  ),
  byPattern("bearer_token", /(Bearer\s+)[A-Za-z0-9._~+/=-]{20,}/g),
  ...T6_FINDERS,
  cookieHeaders,
  assignments,
];

export interface RedactionCounter {
  count: number;
}

/** Detects known patterns: it lowers the risk but does not prove that no secret remains. */
export function redact(text: string, counter?: RedactionCounter): string {
  let result = String(text);
  for (const find of FINDERS) {
    let clean = "";
    let from = 0;
    for (const { start, end } of find(result)) {
      clean += result.slice(from, start) + MARK;
      from = end;
      if (counter) counter.count += 1;
    }
    if (from > 0) result = clean + result.slice(from);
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

const DETECTORS: ReadonlyArray<SecretFinder> = [
  ...FINDERS,
  // The body of a key that lost its BEGIN line cannot be delimited, so `redact` cannot remove it.
  byPattern("pem_private_key_fragment", /-----END [A-Z ]*PRIVATE KEY-----/g),
];
// Characters that show nothing on screen and can split a secret so that no pattern matches it.
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

/** Names of the patterns that still match, never what they matched. */
export function findResidualSecrets(text: string): ReadonlyArray<string> {
  const names = new Set<string>();
  // Without the invisible characters two words can join, so the text is also read as it is.
  for (const reading of new Set([text.replace(INVISIBLE, ""), text])) {
    for (const find of DETECTORS) for (const { name } of find(reading)) names.add(name);
  }
  return [...names];
}

/** The same for every key and text inside `value`, read alone and as `"key":"text"`. */
export function findResidualSecretsDeep(value: unknown): ReadonlyArray<string> {
  const names = new Set<string>();
  const seen = new Set<object>();
  const scan = (text: string) => {
    for (const name of findResidualSecrets(text)) names.add(name);
  };
  const visit = (item: unknown, key?: string): void => {
    if (typeof item === "string") {
      scan(item);
      if (key !== undefined) scan(`"${key}":"${item}"`);
    } else if (item !== null && typeof item === "object" && !seen.has(item)) {
      seen.add(item);
      if (Array.isArray(item)) for (const entry of item) visit(entry, key);
      else {
        for (const [name, entry] of Object.entries(item)) {
          scan(name);
          visit(entry, name);
        }
      }
    }
  };
  visit(value);
  return [...names].toSorted();
}
