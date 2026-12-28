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
type SecretFinder = (text: string, endOfQuoted: QuoteReader) => Iterable<SecretSpan>;
/** Where the value after a quote with so many backslashes ends. */
type QuoteReader = (start: number, quote: string, slashes: number) => number;

/**
 * The first group of a pattern, when it has one, is context that stays. Every match must have one
 * of `needed`, when given: looking for these is much faster than the pattern.
 */
const byPattern = (
  name: string,
  pattern: RegExp,
  needed?: ReadonlyArray<string> | RegExp,
): SecretFinder =>
  function* (text) {
    if (needed instanceof RegExp && !needed.test(text)) return;
    if (Array.isArray(needed) && !needed.some((part) => text.includes(part))) return;
    for (const match of text.matchAll(pattern)) {
      const end = match.index + match[0].length;
      yield { name, start: match.index + (match[1]?.length ?? 0), end };
    }
  };

/**
 * Tells where `pattern` next matches at or after a position, or the length of the text. While the
 * positions grow, all the calls together read the text once.
 */
function forward(text: string, pattern: RegExp): (from: number) => number {
  let found = -1;
  let asked = 0;
  return (from) => {
    if (found < from || from < asked) {
      pattern.lastIndex = from;
      found = pattern.exec(text)?.index ?? text.length;
    }
    asked = from;
    return found;
  };
}

const COOKIE_VALUE = /(?:=\\{0,7}"[^"\r\n]*"|(?!\\{1,7}["'`])[^\r\n"'`])+/y;

/** The whole header goes, because any of its cookies can hold the session. */
const cookieHeaders: SecretFinder = function* (text) {
  const header = /\b(?:Set-)?Cookie\\{0,7}["']?[ \t]*:[ \t]*\\{0,7}["']?/gi;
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

type Reach = "line" | "paragraph";
const BLANK_LINE = /\r?\n[ \t]*(?:\r?\n|$)/y;

/**
 * One character as a text means it, inside `layers` of strings that `holder` delimits, and where the
 * next one starts. It is empty where the line, or the paragraph, or one of these strings ends.
 */
function characterAt(
  text: string,
  at: number,
  layers: number,
  holder: string,
  reach: Reach,
): { readonly char: string; readonly next: number } {
  if (layers === 0) {
    const char = text.charAt(at);
    const isLineEnd = char === "\r" || char === "\n";
    const isEnd = isLineEnd && (reach === "line" || startsAt(text, BLANK_LINE, at));
    return { char: isEnd ? "" : char, next: at + 1 };
  }
  const first = characterAt(text, at, layers - 1, holder, reach);
  if (first.char === holder) return { char: "", next: at };
  return first.char === "\\" ? characterAt(text, first.next, layers - 1, holder, reach) : first;
}

/** A quote in a string has one backslash, in a string inside it three, and then seven. */
const layersOf = (slashes: number): number => Math.floor(Math.log2(slashes + 1));

/** What one reading of a value found. The last two fields are -1 when there is no such quote. */
interface Ending {
  /** A quote with nothing that keeps it inside the value. */
  readonly isClosed: boolean;
  /** Where the value closes or, when nothing closes it, the last quote inside it. */
  readonly at: number;
  /** The last quote on the way that seems to open another value. */
  readonly opening: number;
}

const BEFORE_OPENING = /[\s:=([{,]/;
/** A value that was already hidden starts with the bracket of `MARK`. */
const WORD_CHARACTER = /[\p{L}\p{N}[]/u;
/** What is the same at any depth and only goes by. */
const ORDINARY = /[^\\"'`\r\n]+/y;
/** How the shell writes `'` between these quotes, by itself or in a string. */
const SHELL_QUOTE = /'\\{1,8}''/y;
/** A last quote that something keeps inside the value, although the value seems to end there. */
const LAST_QUOTE = /\\{0,7}["'`][ \t]*(?:[,;:)}\]\r\n]|$)/y;

/**
 * Tells where quoted values end. A quote inside a value is written as `\"`, `""`, `'\''`, or
 * `` `" ``. When a value was cut, the next quote opens another one: it comes after a space or a
 * sign, and before a word.
 */
function quoteReader(text: string): QuoteReader {
  // Reading goes on in the same way after the same quote, wherever it began. So what one reading
  // finds answers the ones that reach any of its quotes, and none of them reads a part again.
  const known: Array<Map<number, Ending>> = [];

  const readTo = (
    reach: Reach,
    start: number,
    quote: string,
    layers: number,
    holder: string,
  ): Ending => {
    const held = "\"'`".indexOf(quote) * 2 + (holder === quote ? 1 : 0);
    const endings = (known[held * 8 + layers * 2 + (reach === "line" ? 1 : 0)] ??= new Map());
    const read = (at: number) => characterAt(text, at, layers, holder, reach);
    let ending = endings.get(start);
    if (ending !== undefined) return ending;
    const passed = [start];
    let last = -1;
    let opening = -1;
    let previous = "";
    let slashes = 0;
    let graves = 0;
    for (let at = start; ending === undefined;) {
      if (startsAt(text, ORDINARY, at)) {
        at = ORDINARY.lastIndex;
        previous = text.charAt(at - 1);
        slashes = 0;
        graves = 0;
      }
      const { char, next } = read(at);
      if (char === "") {
        const isHeld = holder === quote && at < text.length && !"\r\n".includes(text.charAt(at));
        ending = { isClosed: isHeld, at: isHeld ? at : -1, opening: -1 };
        break;
      }
      if (char !== quote) {
        previous = char;
        slashes = char === "\\" ? slashes + 1 : 0;
        graves = char === "`" ? graves + 1 : 0;
        at = next;
        continue;
      }
      const isEscaped = slashes % 2 === 1 || (quote === '"' && graves % 2 === 1);
      const second = read(next);
      const third = read(second.next);
      let after: number | undefined;
      if (quote === "'" && startsAt(text, SHELL_QUOTE, at)) {
        after = SHELL_QUOTE.lastIndex;
      } else if (second.char === quote) {
        // After an escaped quote, the second one ends the value when a separator comes next.
        let follower = third;
        while (follower.char === " " || follower.char === "\t") follower = read(follower.next);
        after = isEscaped && ",;:)}]".includes(follower.char) ? next : second.next;
      }
      if (after === undefined && !isEscaped) {
        if (!BEFORE_OPENING.test(previous) || !WORD_CHARACTER.test(second.char)) {
          ending = { isClosed: true, at, opening: -1 };
          break;
        }
        opening = at;
      }
      last = at;
      at = after ?? next;
      previous = "";
      slashes = 0;
      graves = 0;
      passed.push(at);
      ending = endings.get(at);
    }
    const isClosed = ending?.isClosed ?? false;
    const found: Ending = {
      isClosed,
      at: isClosed ? (ending?.at ?? -1) : Math.max(last, ending?.at ?? -1),
      opening: Math.max(opening, ending?.opening ?? -1),
    };
    for (const at of passed) {
      const isAhead = found.at >= at && (found.opening < 0 || found.opening >= at);
      const { at: end, opening: other } = found;
      const rest = { isClosed, at: end >= at ? end : -1, opening: other >= at ? other : -1 };
      endings.set(at, isAhead ? found : rest);
    }
    return found;
  };

  const nextSlash = forward(text, /\\/g);
  const nextLineEnd = forward(text, /[\r\n]/g);

  /** The end of a value, and how sure it is. In doubt, the rest of the line is part of it. */
  const endInLayers = (start: number, quote: string, layers: number, holder: string) => {
    const line = readTo("line", start, quote, layers, holder);
    if (line.isClosed && line.opening < 0) return { end: line.at, sureness: 3 };
    const paragraph = readTo("paragraph", start, quote, layers, holder);
    if (paragraph.isClosed && paragraph.opening < 0) return { end: paragraph.at, sureness: 2 };
    return line.at >= 0 && line.opening < 0 && startsAt(text, LAST_QUOTE, line.at)
      ? { end: line.at, sureness: 1 }
      : { end: nextLineEnd(start), sureness: 0 };
  };

  /**
   * The first quote tells by its own escapes how deep it is, as in JSON inside a text. JSON does
   * not escape the other quotes, so nothing tells how deep these are, and the longest of the surest
   * readings counts.
   */
  return (start, quote, slashes) => {
    const layers = layersOf(slashes);
    if (layers > 0 || quote === '"') return endInLayers(start, quote, layers, quote).end;
    const asWritten = endInLayers(start, quote, 0, '"');
    // The readings differ only by what follows a backslash.
    if (nextSlash(start) > asWritten.end + 1) return asWritten.end;
    const readings = [1, 2, 3].map((depth) => endInLayers(start, quote, depth, '"'));
    const sureness = Math.max(asWritten.sureness, ...readings.map((reading) => reading.sureness));
    const surest = [asWritten, ...readings].filter((reading) => reading.sureness === sureness);
    return Math.max(...surest.map((reading) => reading.end));
  };
}

/** How a space can be written inside so many strings, up to what starts a placeholder. */
const PLACEHOLDERS = [
  /[ \t]*(?:$|[$<[{])/y,
  /(?:[ \t]|\\[nrt])*(?:$|[$<[{])/y,
  /(?:[ \t]|\\{2}[nrt])*(?:$|[$<[{])/y,
  /(?:[ \t]|\\{4}[nrt])*(?:$|[$<[{])/y,
];
/** A value that is read from somewhere else, or that a person still has to write. */
const isPlaceholder = (text: string, start: number, slashes: number): boolean =>
  startsAt(text, PLACEHOLDERS[layersOf(slashes)] ?? /$/y, start);

/**
 * Values given to a name that announces a secret, as in `password: value` or `API_KEY=value`. A
 * value that starts with `$`, `<`, `[`, or `{` is a placeholder and survives, and so does code that
 * reads the secret from somewhere else.
 */
const assignments: SecretFinder = function* (text, endOfQuoted) {
  const assignment =
    /(?<![\w$.-])([\w$.-]+)(\\{0,7}["'`]?([ \t]*)(:=|[:=])[ \t]*(?:(\\{0,7})(["'`]))?)/g;
  const nextEnd = forward(text, /[\s"'`;]/g);
  const nextSpace = forward(text, /\s/g);
  const nextDigit = forward(text, /\d/g);
  const nextSymbol = forward(text, /[-+/!@#%^&*~]/g);
  const nextRandom = forward(text, /[A-Z0-9%+/-]/g);

  const secretAt = (match: RegExpExecArray, start: number): Omit<SecretSpan, "start"> | null => {
    const [, key = "", operator = "", space, sign, slashes = "", quote] = match;
    const first = text.charAt(start);
    if (isPlaceholder(text, start, slashes.length)) return null;
    if (quote !== undefined && closesText(text, start, quote, slashes.length)) return null;
    const word = nextEnd(start);
    const announces = SECRET_KEY.test(key) || ENVIRONMENT_KEYWORD.test(key);
    const closing =
      quote === undefined || !announces ? undefined : endOfQuoted(start, quote, slashes.length);
    // A quoted value without spaces is data up to its quote. One with spaces is a phrase.
    const isWhole = closing !== undefined && nextSpace(start) >= closing;
    const end = isWhole ? Math.max(word, closing) : word;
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
    if (isWhole && closing - start >= SHORTEST_VALUE)
      return { name: "quoted_secret", end: closing };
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

const OPENING = /(\\{0,7})(["'`])/y;

/**
 * Whether the quote before `start` closes a text on the same line, as in `read -p "Senha: " NAME`,
 * and does not open a value.
 */
function closesText(text: string, start: number, quote: string, slashes: number): boolean {
  if (!/^[\s),;.\]]?$/.test(text.charAt(start))) return false;
  const at = start - 1 - slashes;
  const before = text.slice(Math.max(0, at - 200), at);
  const other = before.lastIndexOf(quote);
  // A line that ends on the way, or a space right after the other quote, tells them apart.
  if (other < 0 || !/^\S[^\r\n]*$/.test(before.slice(other + 1))) return false;
  let outside = other - 1;
  while (before.charAt(outside) === "\\") outside -= 1;
  return /^[\s(=:,[{+]?$/.test(before.charAt(outside));
}

/**
 * A value whose place announces it, up to the quote that closes it or, without quotes, as far as
 * `bare` goes. The quote can also be in the groups of `before`, when it opens earlier.
 */
const argument = (name: string, needed: RegExp, before: RegExp, bare: RegExp): SecretFinder =>
  function* (text, endOfQuoted) {
    if (!needed.test(text)) return;
    const announced = new RegExp(before);
    for (let match = announced.exec(text); match !== null; match = announced.exec(text)) {
      let start = match.index + match[0].length;
      let [, slashes = "", quote] = match;
      OPENING.lastIndex = start;
      const opening = quote === undefined ? OPENING.exec(text) : null;
      if (opening !== null) {
        [, slashes = "", quote] = opening;
        start = OPENING.lastIndex;
        if (closesText(text, start, quote ?? "", slashes.length)) continue;
      }
      if (isPlaceholder(text, start, slashes.length)) continue;
      let end = quote === undefined ? undefined : endOfQuoted(start, quote, slashes.length);
      if (end === undefined && startsAt(text, bare, start)) {
        end = bare.lastIndex;
        announced.lastIndex = end;
      }
      if (end !== undefined && end > start) yield { name, start, end };
    }
  };
/** A quote inside a word is part of it, and the one that ends the text around it is not. */
const WORD = /(?:(?!\\{0,7}["'`](?!\w))\S){1,128}/y;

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

/** A text that asks a person for a password, such as the label of a field. */
const INSTRUCTION =
  /^\s*(?:informe|digite|insira|escolha|crie|confirme|repita|type|enter|choose|create|confirm|repeat)[ \t].*?(?<![a-zà-ÿ])(?:senha|frase|pass(?:word|phrase))(?![a-zà-ÿ])/i;

const NAMED = "(?:pass(?:word|wd|phrase)|senha)";
const SPACES = "[ \\t\\u00a0]";
const NEW_LINE = "(?:\\r?\\n|(?:\\\\{1,7}r)?\\\\{1,7}n)";
const GAP = "(?:\\s|\\\\{1,7}[nrt])";
const QUOTE_OF_NAME = "\\\\{0,7}[\"'`]?";
/** The ways to give a quoted value to a name. */
const ANNOUNCED = new RegExp(
  "(?:" +
    // `senha: "`, `senha === "`, `**Senha:** "`, `senha do cofre: "`, `senha: string = "`, `senha = ("`.
    `${NAMED}(?:(?:${SPACES}{1,3}[\\wÀ-ÿ()]{1,20}){1,4}|${QUOTE_OF_NAME})[*_]{0,2}${SPACES}{0,8}` +
    `(?::=|={1,3}>?|[:：](?:${SPACES}?[\\w.<>|]{1,40}${SPACES}?=)?)[*_]{0,2}${SPACES}{0,8}` +
    `(?:${NEW_LINE}${SPACES}{0,16}(?:-${SPACES})?)?(?:[([*_]|[rbfu$](?=\\\\{0,7}["'])){0,3}` +
    // `SetEnvironmentVariable("SENHA", "`.
    `|(?<=\\w\\(\\\\{0,7}["'][\\w-]{0,40})${NAMED}\\\\{0,7}["']${SPACES}{0,8},${SPACES}{0,8}` +
    ")(?:(\\\\{0,7})([\"'`])|([“”„‘‚«»‹]))",
  "gi",
);
/** A plain assignment, which `assignments` also reads. */
const PLAIN = new RegExp(
  `^${NAMED}\\\\{0,7}["']?[ \\t]{0,8}(?::=|[:=])[ \\t]{0,8}\\\\{0,7}["'\`]$`,
  "i",
);

/** What each curved quote closes. */
const CURVED: Readonly<Record<string, string>> = {
  "“": "„",
  "”": "“„",
  "‘": "‚",
  "’": "‘‚",
  "»": "«",
  "›": "‹",
};

/**
 * Where each curved quote closes. They come in pairs, and a value can have pairs inside it. One
 * that closes a pair maps to itself, because no value starts there.
 */
function curvedPairs(text: string): ReadonlyMap<number, number> {
  const pairs = new Map<number, number>();
  let open: Array<{ readonly at: number; readonly quote: string }> = [];
  // An apostrophe has a letter on both sides. An empty line ends every value.
  const curved = /[“”„‘‚«»‹›]|(?<![\p{L}\p{N}](?=’\p{L}))’|\r?\n[ \t]*\r?\n/gu;
  for (const { 0: quote, index: at } of text.matchAll(curved)) {
    if (/\n/.test(quote)) {
      open = [];
      continue;
    }
    const opens =
      /[“‘]/.test(quote) && /^(?:^|[\s([{:=])[“‘][\p{L}\p{N}[]/u.test(text.slice(at - 1, at + 2));
    const last = opens ? -1 : open.findLastIndex((other) => CURVED[quote]?.includes(other.quote));
    const start = open[last]?.at;
    if (start !== undefined) {
      pairs.set(start, at).set(at, at);
      open = open.slice(0, last);
    } else if (/[“„‘‚«‹]/.test(quote)) open = [...open.slice(-8), { at, quote }];
  }
  return pairs;
}

/**
 * Only the quotes tell where a phrase ends. A name in capitals is a variable of the environment.
 * Under any other name, an instruction that asks for a password is a label.
 */
const quotedValues: SecretFinder = function* (text, endOfQuoted) {
  const announced = new RegExp(ANNOUNCED);
  const nextSpace = forward(text, /\s/g);
  const nextLineEnd = forward(text, /[\r\n]/g);
  let pairs: ReadonlyMap<number, number> | undefined;
  for (let match = announced.exec(text); match !== null; match = announced.exec(text)) {
    const [before, slashes = "", quote, curved = ""] = match;
    const start = announced.lastIndex;
    if (isPlaceholder(text, start, slashes.length)) continue;
    if (quote !== undefined && closesText(text, start, quote, slashes.length)) continue;
    let end: number;
    if (quote === undefined) {
      pairs ??= curvedPairs(text);
      end = pairs.get(start - 1) ?? nextLineEnd(start);
    } else end = endOfQuoted(start, quote, slashes.length);
    if (end - start < SHORTEST_VALUE) continue;
    // `assignments` tells code from data when the value is one word.
    if (nextSpace(start) >= end && PLAIN.test(before)) continue;
    const value = text.slice(start, end);
    if (!/\S/.test(value)) continue;
    // With a quote in it, the value may have ended before the word that makes it an instruction.
    const isLabel = !value.includes(quote ?? curved) && INSTRUCTION.test(value);
    if (isLabel && /^[A-Z]?[a-z]/.test(before)) continue;
    announced.lastIndex = end;
    yield { name: "quoted_passphrase", start, end };
  }
};

const SOME_NAME = /pass(?:word|wd|phrase)|senha/i;
const NO_BARE_VALUE = /(?!)/y;
const LIKE_A_PASSWORD = /(?=\S{0,127}\d)(?:(?!\\{0,7}["'`](?!\w))\S){8,128}/y;

// T6, BY-10. Each repetition is bounded or stops at a character that starts the next match, so these
// also read the text once. A value that starts with `$`, `<`, `[`, or `{` is a placeholder.
const T6_FINDERS: ReadonlyArray<SecretFinder> = [
  // A block of PowerShell ends only at a quote and an at sign that start a line.
  byPattern(
    "quoted_passphrase",
    new RegExp(
      `(${NAMED}[ \\t]{0,8}=[ \\t]{0,8}@(\\\\{0,7}["'])[ \\t]{0,8}${NEW_LINE})` +
        `(?![$<[{])[\\s\\S]*?(?=${NEW_LINE}\\2@|$)`,
      "gi",
    ),
    ["@'", '@"', "@\\"],
  ),
  // A block of YAML has the lines that are further in than its name.
  byPattern(
    "quoted_passphrase",
    new RegExp(
      `((?<![\\w$.-])[\\w-]{0,40}?${NAMED}${QUOTE_OF_NAME}:[ \\t]{1,8}[|>][-+\\d]{0,2}[ \\t]{0,8}` +
        `${NEW_LINE}[ \\t]{1,40})(?![\\s$<[{])(?:(?!${NEW_LINE})[^\\r\\n"])+` +
        `(?:${NEW_LINE}[ \\t]{1,40}(?:(?!${NEW_LINE})[^\\r\\n"])+)*`,
      "gi",
    ),
    ["|", ">"],
  ),
  quotedValues,
  argument(
    "command_password",
    /SecureString/i,
    /\bConvertTo-SecureString(?:[ \t]{1,8}-[a-z]{1,20}(?::\$?\w{1,10})?){0,4}[ \t]{1,8}/gi,
    NO_BARE_VALUE,
  ),
  byPattern(
    "command_password",
    /((?<!\w)\\{0,7}(["']))(?![$<[{])(?:(?!\2)[^\r\n]){1,200}?(?=\\{0,7}\2[ \t]{0,8}\|[ \t]{0,8}ConvertTo-SecureString)/gi,
    /SecureString/i,
  ),
  argument(
    "environment_secret",
    /\bset|item/i,
    new RegExp(
      `\\b(?:setx(?:\\.exe)?${SPACES}{1,8}(?:/[a-z]${SPACES}{1,8}(?:[^\\s/"'\`]{1,60}${SPACES}{1,8})??){0,4}` +
        `|setenv${SPACES}{1,8}|set${SPACES}{1,8}(?:-{1,2}[a-z]{1,10}${SPACES}{1,8}){1,3}` +
        `|(?:set|new)-item${SPACES}{1,8}(?:-path${SPACES}{1,8})?${QUOTE_OF_NAME}env:[\\\\/]{0,2})` +
        `${QUOTE_OF_NAME}[\\w-]{0,40}?${NAMED}${QUOTE_OF_NAME}${SPACES}{1,8}(?:-value${SPACES}{1,8})?`,
      "gi",
    ),
    /(?!%)(?:(?!\\{0,7}["'`](?!\w))\S){1,128}/y,
  ),
  // An option can also have a word of its own after it, so a value with no quotes needs a digit.
  argument(
    "command_password",
    SOME_NAME,
    new RegExp(`(?<![\\w-])--?[\\w-]{0,40}?${NAMED}${SPACES}{1,8}`, "gi"),
    LIKE_A_PASSWORD,
  ),
  // `"name": "SENHA", "value": "`. Another name, such as `requirePassword`, can be a setting.
  argument(
    "environment_secret",
    SOME_NAME,
    new RegExp(
      `(?<=["'\`\\s:])(?:[A-Z0-9_]{0,40}(?:PASSPHRASE|PASSWORD|PASSWD|SENHA)[A-Z0-9_]{0,40}` +
        `|senha|password|passphrase)${QUOTE_OF_NAME}[ \\t]{0,8}(?:,${GAP}{0,40}|${GAP}{1,40})` +
        `${QUOTE_OF_NAME}value${QUOTE_OF_NAME}[ \\t]{0,8}[:=][ \\t]{0,8}`,
      "g",
    ),
    /(?:(?!\\{1,7}["'`])[^\r\n"'`,}]){8,}/y,
  ),
  // In the shell of Windows the value goes up to the end of the line or of the quotes around it.
  argument(
    "environment_secret",
    /set/i,
    new RegExp(`\\bset[ \\t]{1,8}(?:(\\\\{0,7})(["'\`]))?[\\w-]{0,40}?${NAMED}=`, "gi"),
    /(?!%)(?:(?!\\{0,7}["'`](?!\w))[^\r\n&|]){8,}/y,
  ),
  // `"SENHA=`, as in `docker run -e "SENHA=`.
  argument(
    "environment_secret",
    /=/,
    new RegExp(`(?<![\\w\\\\])(\\\\{0,7})(["'\`])[\\w-]{0,40}?${NAMED}=(?!\\\\{0,7}["'\`])`, "gi"),
    NO_BARE_VALUE,
  ),
  // `-pass pass:` and `/pass:`.
  argument("command_password", /pass:/, /(?<=[ \t][/-]?)pass:/g, LIKE_A_PASSWORD),
  argument(
    "volume_password",
    /veracrypt/i,
    /\bveracrypt(?:\.exe)?(?:\\{0,7}["'])?[ \t][^\r\n]{0,300}?(?<=[ \t])(?:\/p|\/password|-p|--password)[ \t=]{1,8}/gi,
    WORD,
  ),
  argument(
    "command_password",
    /curl/i,
    /\bcurl(?:\.exe)?[ \t][^\r\n]{0,300}?(?<=[ \t])(?:-u|--user)[ \t=]{1,8}(?:(\\{0,7})(["'`]))?[^\s:"'$<[{]{1,128}:/gi,
    WORD,
  ),
  // The semicolon after the value tells that its spaces are part of it.
  argument(
    "connection_password",
    /pwd=/i,
    /;[ \t]{0,8}pwd=/gi,
    /[^;\r\n"'`]{4,128}(?=;)|(?:(?!\\{1,7}["'`])[^;\s"'`]){4,}/y,
  ),
  argument(
    "connection_password",
    /password=/i,
    /(?:^|;)[ \t]{0,8}password=/gim,
    /[^;\s"'`()]{1,128}[ \t][^;\r\n"'`()]{3,128}(?=;)/y,
  ),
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
    /(Authorization\\{0,7}["']?[ \t]*[:=][ \t]*\\{0,7}["']?(?:Basic|Bearer|Token)[ \t]+)[A-Za-z0-9._~+/=-]{8,}/gi,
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
  let endOfQuoted = quoteReader(result);
  for (const find of FINDERS) {
    let clean = "";
    let from = 0;
    for (const { start, end } of find(result, endOfQuoted)) {
      // What announces a secret can also be a part of the one before it.
      if (start >= from) {
        clean += result.slice(from, start) + MARK;
        if (counter) counter.count += 1;
      }
      from = Math.max(from, end);
    }
    if (from === 0) continue;
    result = clean + result.slice(from);
    endOfQuoted = quoteReader(result);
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
    const endOfQuoted = quoteReader(reading);
    for (const find of DETECTORS) {
      for (const { name } of find(reading, endOfQuoted)) names.add(name);
    }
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
