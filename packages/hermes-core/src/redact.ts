export const MARK = "[segredo removido]";
export const REDACTION_NOTICE =
  "Padrões conhecidos de credenciais são ocultados. Isso não garante a ausência de segredos: revise o pacote antes de compartilhar.";

/** Where a secret starts and ends. The readable context around it stays. */
interface SecretSpan {
  readonly name: string;
  readonly start: number;
  readonly end: number;
}
/** Every one reads the text once, in time proportional to its length, whatever it holds. */
type Find = (text: string, quotes: Quotes) => Iterable<SecretSpan>;
/**
 * No text without one of `needed` has what `find` looks for. Most texts are short and have none of
 * them, and to know this is much faster than to look for the secrets.
 */
interface SecretFinder {
  readonly needed: RegExp | ReadonlyArray<string>;
  readonly find: Find;
}
/** Where the value after a quote with so many backslashes ends. */
type QuoteReader = (start: number, quote: string, slashes: number) => number;
interface Block {
  readonly start: number;
  readonly end: number;
  /** After what closes it. */
  readonly next: number;
}
interface Quotes {
  readonly endOf: QuoteReader;
  /** The same by the rules of PowerShell alone, or -1 when nothing closes the value. */
  readonly endInPowerShell: QuoteReader;
  /** As above, when the quotes of an editor count too. */
  readonly endOfMixed: QuoteReader;
  /** Whether the quote before `start` closes a text, as in `read -p "Senha: " NAME`. */
  readonly closesText: (start: number) => boolean;
  /** The block of PowerShell that opens at a position. */
  readonly blockAt: (at: number) => Block | null;
  /** Where a value without quotes ends, or `at` when nothing like `bare` is there. */
  readonly endOfBare: (at: number, bare: Bare, isPowerShell?: boolean) => number;
  /** Whether a quote comes before a position on its line. */
  readonly isInString: (at: number) => boolean;
  /** The depths of JSON at which a position is inside a string of its line, one in each bit. */
  readonly stringsAt: (at: number) => number;
  /** How many strings of JSON a position is in, where the text proves it. */
  readonly layersAt: (at: number) => number;
  /** Where the deepest one that a value is in ends, because no value goes on after it. */
  readonly limitOf: (start: number) => number;
  /** The same for any position, even when it is the quote that ends one of them. */
  readonly endAround: (at: number) => number;
  /** Whether what comes right before a position closes one of them. */
  readonly closesLayer: (at: number) => boolean;
  /** Whether the name of a field starts at a position, in JSON that is inside other JSON. */
  readonly isName: (at: number) => boolean;
  /** Whether a position is not in the middle of what one of them writes for a character. */
  readonly isWhole: (at: number) => boolean;
  /** Whether a value has fewer characters than a secret, by what the strings around it mean. */
  readonly isShort: (start: number, end: number) => boolean;
}
/**
 * A pattern, or a word that starts as told. A word has no limit, so only a reader that goes once
 * over the text can tell where it ends.
 */
type Bare = RegExp | { readonly starts: RegExp; readonly needsDigit: boolean };

/** The first group of a pattern, when it has one, is context that stays. */
const byPattern = (
  name: string,
  pattern: RegExp,
  needed: SecretFinder["needed"],
): SecretFinder => ({
  needed,
  *find(text) {
    for (const match of text.matchAll(pattern)) {
      const end = match.index + match[0].length;
      yield { name, start: match.index + (match[1]?.length ?? 0), end };
    }
  },
});

/**
 * Tells where `pattern` next matches at or after a position, or the length of the text. While the
 * positions grow, all the calls together read the text once.
 */
function forward(
  text: string,
  pattern: RegExp,
  /** Where the search goes on, when what was found is not what it looks like. */
  skip = (at: number): number => at,
): (from: number) => number {
  let found = -1;
  // Nothing matches between this position and the one that was found.
  let searched = 0;
  return (from) => {
    if (found < from || from < searched) {
      for (let at = from; ;) {
        pattern.lastIndex = at;
        found = pattern.exec(text)?.index ?? text.length;
        at = found === text.length ? found : skip(found);
        if (at === found) break;
      }
      searched = from;
    }
    return found;
  };
}

/** Like `forward`, for positions that come in any order. The text is read once, when needed. */
function finderOf(text: string, pattern: RegExp): (from: number) => number {
  let found: Uint32Array | undefined;
  return (from) => {
    if (found === undefined) {
      found = new Uint32Array(text.length + 1).fill(text.length);
      let start = 0;
      for (const { index } of text.matchAll(pattern)) {
        found.fill(index, start, index + 1);
        start = index + 1;
      }
    }
    return found[from] ?? text.length;
  };
}

const COOKIE_VALUE = /(?:=\\{0,7}"[^"\r\n]*"|(?!\\{1,7}["'`])[^\r\n"'`])+/y;

/** The whole header goes, because any of its cookies can hold the session. */
const cookieHeaders: SecretFinder = {
  needed: /cookie/i,
  *find(text, quotes) {
    const header = /(?:(?<!\w)|(?<=\\[nrt]))(?:Set-)?Cookie\\{0,7}["']?[ \t]*:[ \t]*\\{0,7}["']?/gi;
    const nextPair = forward(text, /=["']?[^\s$<[{;"'`]/g);
    const nextStop = forward(text, /[\r\n"'`]/g);
    while (header.exec(text) !== null) {
      const start = header.lastIndex;
      // The quote after `=` can be the one that ends the text around the header.
      if (nextPair(start) >= Math.min(nextStop(start), quotes.limitOf(start) - 1)) continue;
      COOKIE_VALUE.lastIndex = start;
      COOKIE_VALUE.test(text);
      header.lastIndex = Math.min(COOKIE_VALUE.lastIndex, quotes.limitOf(start));
      yield { name: "cookie_header", start, end: header.lastIndex };
    }
  },
};

const SESSION_KEY = /(?:^|\W)(?:t3_session(?:_[A-Za-z0-9]{1,16}){0,2}|connect\.sid|session_id)$/;
const ENVIRONMENT_KEYWORD =
  /SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|SENHA|API_KEY|PRIVATE_KEY|ACCESS_KEY/;
const SECRET_KEY =
  /(?:secret|token|password|passwd|passphrase|senha|(?:api|private|access|secret)[_-]?key)$/i;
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

const AFTER_NAME = /\s*:/y;
/** The end of a line, or a tab, as it is written inside so many strings. */
const LINE_ENDS = [/(?!)/y, /\\[nrt]/y, /\\{2}[nrt]/y, /\\{4}[nrt]/y];
/** Blanks as they are written inside so many strings. */
const ESCAPED_BLANKS = [
  /(?!)/y,
  /(?:\\(?:[nrt]|u00(?:09|0[ad]|20)))+/iy,
  /(?:\\{2}[nrt]|\\{1,2}u00(?:09|0[ad]|20))+/iy,
  /(?:\\{4}[nrt]|\\{1,4}u00(?:09|0[ad]|20))+/iy,
];
const isLineEndInString = (text: string, quotes: Quotes, at: number): boolean =>
  startsAt(text, LINE_ENDS[quotes.layersAt(at)] ?? /(?!)/y, at);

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

/** What one reading of a value found. Each number is -1 when there is no such quote. */
interface Ending {
  /** A quote with nothing that keeps it inside the value. */
  readonly isClosed: boolean;
  /** Where the value closes or, when nothing closes it, the last quote inside it. */
  readonly at: number;
  /** The last quote on the way that seems to open another value. */
  readonly opening: number;
  /** The last quote inside it before any that seems to open another value. */
  readonly before: number;
}

const BEFORE_OPENING = /[\s:=([{,]/;
/** What does not come after the quote that closes a value: neither a space nor a separator. */
const STARTS_VALUE = /[^\s,;:.)}\]"'`|&+<>/\\]/;
/** A name or an option right before a quote tells that it opens a value, whatever comes next. */
const NAME_BEFORE =
  /(?:(?:pass(?:word|wd|phrase)|senha|secret|token|key)\\{0,7}["'`]?(?:[ \t]{0,8}(?::=|[:=])[ \t]{0,8}|[ \t]{1,8})|(?<![^\s])[-/][a-z][a-z-]{0,20}[ \t]{1,8})$/i;
/** What is the same at any depth and only goes by. */
const ORDINARY = /[^\\"'`\r\n]+/y;
/** How the shell writes `'` between these quotes, by itself or in a string. */
const SHELL_QUOTE = /'\\{1,8}''/y;
/** The same in JSON, where another name or the end of the object comes next. */
const NEXT_FIELD = /\\{0,7}["'`][ \t]*(?:,[ \t]*\\{0,7}["'`]|[}\]](?:[\s,}\]"\\]|$))/y;
const PIPED_QUOTE = /\\{0,7}["'`][ \t]{0,8}\|/y;
/** A last quote that something keeps inside the value, although the value seems to end there. */
const LAST_QUOTE = /\\{0,7}["'`][ \t]*(?:[,;:)}\]\r\n]|$)/y;

/**
 * Tells where quoted values end. A quote inside a value is written as `\"`, `""`, `'\''`, or
 * `` `" ``. When a value was cut, the next quote opens another one: it comes after a space or a
 * sign, and before a word.
 */
function quoteReader(
  text: string,
  stringsAt: Quotes["stringsAt"],
  limitOf: Quotes["limitOf"],
): QuoteReader {
  // Reading goes on in the same way after the same quote, wherever it began. So what one reading
  // finds answers the ones that reach any of its quotes, and none of them reads a part again.
  // The limits differ, but not inside the same string.
  const inStrings = new Map<number, Array<Map<number, Ending>>>();

  const readTo = (
    reach: Reach,
    start: number,
    quote: string,
    layers: number,
    holder: string,
  ): Ending => {
    const held = "\"'`".indexOf(quote) * 2 + (holder === quote ? 1 : 0);
    const limit = limitOf(start);
    let known = inStrings.get(limit);
    if (known === undefined) inStrings.set(limit, (known = []));
    const endings = (known[held * 8 + layers * 2 + (reach === "line" ? 1 : 0)] ??= new Map());
    const read = (at: number) =>
      at < limit ? characterAt(text, at, layers, holder, reach) : { char: "", next: limit };
    let ending = endings.get(start);
    if (ending !== undefined) return ending;
    const passed = [start];
    let last = -1;
    let opening = -1;
    let before = -1;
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
        const stop = Math.min(at, limit);
        const isHeld =
          holder === quote && stop < text.length && !"\r\n".includes(text.charAt(stop));
        ending = { isClosed: isHeld, at: isHeld ? stop : -1, opening: -1, before: -1 };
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
        // The letter of an escape stands for a tab or for the end of a line.
        const isSpace = second.next > next + 1 && /[nrt]/.test(second.char);
        const isOpening =
          second.char !== "" &&
          !isSpace &&
          !startsAt(text, PIPED_QUOTE, at) &&
          !startsAt(text, NEXT_FIELD, at) &&
          BEFORE_OPENING.test(previous) &&
          (STARTS_VALUE.test(second.char) ||
            NAME_BEFORE.test(text.slice(Math.max(start, at - 40), at)));
        if (!isOpening) {
          ending = { isClosed: true, at, opening: -1, before: -1 };
          break;
        }
        if (opening < 0) before = last;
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
    if (opening < 0)
      before = ending?.before === undefined || ending.before < 0 ? last : ending.before;
    const isClosed = ending?.isClosed ?? false;
    const found: Ending = {
      isClosed,
      at: isClosed ? (ending?.at ?? -1) : Math.max(last, ending?.at ?? -1),
      opening: Math.max(opening, ending?.opening ?? -1),
      before,
    };
    for (const at of passed) {
      const isAhead =
        found.at >= at && (found.opening < 0 || found.opening >= at) && found.before >= at;
      const rest = {
        isClosed,
        at: found.at >= at ? found.at : -1,
        opening: found.opening >= at ? found.opening : -1,
        before: before >= at ? before : -1,
      };
      endings.set(at, isAhead ? found : rest);
    }
    return found;
  };

  const nextSlash = forward(text, /\\/g);
  // A backslash is one at the first depth, two at the second, and four at the third. Beyond the
  // longest run that the text has, every depth reads the same.
  const depths = /\\{4}/.test(text) ? [1, 2, 3] : /\\{2}/.test(text) ? [1, 2] : [1];
  const nextLineEnd = forward(text, /[\r\n]/g);
  /** At each depth, the quote that ends the text around the value, when JSON goes on after it. */
  const nextFieldEnds = ["", "\\\\", "\\\\{3}"].map((slashes, depth) => {
    const blanks = `(?:${["\\s", "[ \\t]|\\\\[nrt]", "[ \\t]|\\\\{2}[nrt]"][depth]})*`;
    // A string can be all that the one around it has.
    const around = ["", '"\\s*(?:[,:}\\]]|$)|', '\\\\"(?:[ \\t]|\\\\[nrt])*(?:[,:}\\]"]|$)|'][
      depth
    ];
    const next = `${slashes}"|[[{]|(?:-?\\d[\\d.eE+-]{0,30}|true|false|null)${blanks}[,}\\]]`;
    return forward(
      text,
      new RegExp(
        `(?<!\\\\)${slashes}"${blanks}(?:,${blanks}(?:${next})|[}\\]](?:[\\s,}\\]"\\\\]|$)|${around}$)`,
        "gm",
      ),
    );
  });
  /** Where a value ends when nothing tells it, so that what comes after the text around it stays. */
  const endInDoubt = (start: number, quote: string, layers: number): number => {
    const limit = limitOf(start);
    if (limit < Infinity) return limit;
    let end = nextLineEnd(start);
    // JSON does not escape the other quotes, so the text around these can be at any depth.
    for (const [depth, nextEnd] of nextFieldEnds.entries())
      if ((quote === '"' ? depth === layers - 1 : true) && (stringsAt(start) >> depth) % 2 === 1)
        end = Math.min(end, nextEnd(start));
    return end;
  };

  /** The end of a value, and how sure it is. In doubt, the rest of the line is part of it. */
  const endInLayers = (start: number, quote: string, layers: number, holder: string) => {
    const line = readTo("line", start, quote, layers, holder);
    if (line.isClosed && line.opening < 0) return { end: line.at, sureness: 3 };
    const paragraph = readTo("paragraph", start, quote, layers, holder);
    if (paragraph.isClosed && paragraph.opening < 0) return { end: paragraph.at, sureness: 2 };
    if (line.opening >= 0 && line.before >= 0 && startsAt(text, NEXT_FIELD, line.before))
      return { end: line.before, sureness: 1 };
    return line.at >= 0 && line.opening < 0 && startsAt(text, LAST_QUOTE, line.at)
      ? { end: line.at, sureness: 1 }
      : { end: endInDoubt(start, quote, layers), sureness: 0 };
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
    const slash = nextSlash(start);
    if (slash === text.length || slash > asWritten.end + 1) return asWritten.end;
    const readings = depths.map((depth) => endInLayers(start, quote, depth, '"'));
    const sureness = Math.max(asWritten.sureness, ...readings.map((reading) => reading.sureness));
    const surest = [asWritten, ...readings].filter((reading) => reading.sureness === sureness);
    return Math.max(...surest.map((reading) => reading.end));
  };
}

/** What shows the text after it to a person. An escape in that text is a part of it. */
const PROMPT = /(?:-p|-Prompt|Read-Host|(?:input|prompt)\()[ \t]*$/i;
/**
 * Where the text after each closing quote starts, on lines where the quotes come in pairs. The
 * first of a pair comes after a space or a sign, and the second one before one.
 */
function closingQuotes(text: string, endAround: Quotes["endAround"]): ReadonlySet<number> {
  const closing = new Set<number>();
  // Whether the first quote of a pair opens a text, by the way it is written. No pair starts in a
  // string of JSON and ends in another one.
  const inStrings = new Map<number, Map<string, boolean>>();
  let lineStart = 0;
  /** The last quote that opens a text. */
  let last = 0;
  let isOpen = false;
  const isPrompt = () => isOpen && PROMPT.test(text.slice(Math.max(0, last - 20), last));
  for (const match of text.matchAll(/\\+(?:["'`]|n)?|["'`\r\n]/g)) {
    const [found] = match;
    const end = match.index + found.length;
    if (/[\r\n]/.test(found)) {
      inStrings.clear();
      isOpen = false;
      lineStart = end;
      continue;
    }
    // One that only has backslashes tells nothing.
    if (found.endsWith("\\")) continue;
    const limit = endAround(match.index);
    let open = inStrings.get(limit);
    if (open === undefined) inStrings.set(limit, (open = new Map<string, boolean>()));
    if (found.endsWith("n")) {
      if (isPrompt()) continue;
      // The end of a line in a string is not the end of the quotes around it, which have fewer
      // backslashes than it has.
      for (const quote of open.keys())
        if (!quote.endsWith('"') || quote.length >= found.length) open.delete(quote);
      lineStart = end;
    } else {
      const opensText = open.get(found);
      if (opensText === undefined) {
        const before = match.index === lineStart ? "" : text.charAt(match.index - 1);
        last = match.index;
        isOpen = true;
        open.set(found, /^[\s(=:,[{+]?$/.test(before));
      } else {
        open.delete(found);
        isOpen = false;
        if (opensText && /^[\s),;.\]]?$/.test(text.charAt(end))) closing.add(end);
      }
    }
  }
  return closing;
}

/** What each curved quote closes. */
const CURVED: Readonly<Record<string, string>> = {
  "“": "„",
  "”": "“„",
  "‘": "‚",
  "’": "‘’‚‛",
  "‛": "‛",
  "»": "«",
  "›": "‹",
};

/**
 * Where each curved quote closes. They come in pairs, and a value can have pairs inside it. One
 * that closes a pair maps to itself, because no value starts there.
 */
function curvedPairs(text: string, endAround: Quotes["endAround"]): ReadonlyMap<number, number> {
  const pairs = new Map<number, number>();
  // As above, no pair starts in a string of JSON and ends in another one.
  const inStrings = new Map<number, Array<{ readonly at: number; readonly quote: string }>>();
  // An apostrophe has a letter on both sides. An empty line ends every value.
  const curved = /[“”„‘‚‛«»‹›]|(?<![\p{L}\p{N}](?=’\p{L}))’|\r?\n[ \t]*\r?\n/gu;
  for (const { 0: quote, index: at } of text.matchAll(curved)) {
    if (/\n/.test(quote)) {
      inStrings.clear();
      continue;
    }
    const limit = endAround(at);
    let open = inStrings.get(limit) ?? [];
    const opens =
      /[“‘]/.test(quote) && /^(?:^|[\s([{:=])[“‘][\p{L}\p{N}[]/u.test(text.slice(at - 1, at + 2));
    const last = opens ? -1 : open.findLastIndex((other) => CURVED[quote]?.includes(other.quote));
    const start = open[last]?.at;
    if (start !== undefined) {
      pairs.set(start, at).set(at, at);
      // One that can also be an apostrophe tells nothing of the ones after it.
      open = /[’‛]/.test(open[last]?.quote ?? "") ? open.toSpliced(last, 1) : open.slice(0, last);
    } else if (/[“„‘‚‛«‹]/.test(quote) || /^[^\p{L}\p{N}]?’/u.test(text.slice(at - 1, at + 1)))
      open = [...open.slice(-8), { at, quote }];
    inStrings.set(limit, open);
  }
  return pairs;
}

/**
 * In PowerShell a quote inside a value is doubled or comes after a grave accent, and a backslash is
 * a character as any other. A value can have any line.
 */
function powerShellReader(text: string): QuoteReader {
  const known = new Map<string, Map<number, number>>();
  const nextQuotes: Readonly<Record<string, (from: number) => number>> = {
    '"': forward(text, /"/g),
    "'": forward(text, /'/g),
  };
  return (start, quote, slashes) => {
    const nextQuote = nextQuotes[quote];
    if (nextQuote === undefined) return -1;
    const written = "\\".repeat(slashes) + quote;
    const ends = known.get(written) ?? new Map<number, number>();
    known.set(written, ends);
    const passed = [];
    let end: number | undefined;
    for (let at = start; end === undefined;) {
      end = ends.get(at);
      if (end !== undefined) break;
      passed.push(at);
      const found = nextQuote(at);
      const opening = found - slashes;
      if (opening < at || !text.startsWith(written, opening)) {
        end = -1;
      } else if (quote === '"' && isAfterGrave(text, at, opening)) {
        at = found + 1;
      } else if (text.startsWith(written, found + 1)) {
        at = found + 1 + written.length;
      } else {
        end = opening;
      }
    }
    for (const at of passed) ends.set(at, end);
    return end;
  };
}

/**
 * PowerShell also takes a quote of an editor as a straight one, and any quote of the same kind ends
 * what another one opens. So this end is only right where nothing but PowerShell can be.
 */
function mixedReader(text: string): QuoteReader {
  const ways = ['"“”„', "'‘’‚‛"].map((kind) => ({
    kind,
    next: forward(text, new RegExp(`[${kind}]`, "g")),
    second: new RegExp(`\\\\{0,7}[${kind}]`, "y"),
    ends: new Map<string, Map<number, number>>(),
  }));
  return (start, quote, slashes) => {
    const way = ways.find(({ kind }) => kind.includes(quote));
    if (way === undefined) return -1;
    // Nothing tells how deep a quote of an editor is, so any straight one can end its value.
    const written = /["']/.test(quote) ? "\\".repeat(slashes) + quote : "";
    const ends = way.ends.get(written) ?? new Map<number, number>();
    way.ends.set(written, ends);
    const passed: Array<number> = [];
    let at = start;
    let end = ends.get(at);
    while (end === undefined) {
      passed.push(at);
      const found = way.next(at);
      const isStraight = /["']/.test(text.charAt(found));
      let closing = found;
      while (isStraight && closing > at && text.charAt(closing - 1) === "\\") closing -= 1;
      const isElsewhere = isStraight && written !== "" && found - closing !== slashes;
      if (found === text.length || isElsewhere) end = -1;
      else if (way.kind.includes('"') && isAfterGrave(text, at, closing)) at = found + 1;
      else if (startsAt(text, way.second, found + 1)) at = way.second.lastIndex;
      else end = closing;
      end ??= ends.get(at);
    }
    for (const position of passed) ends.set(position, end);
    return end;
  };
}

/** Whether a grave accent, which none before it escapes, is right before a position. */
function isAfterGrave(text: string, from: number, at: number): boolean {
  let graves = 0;
  while (at - graves > from && text.charAt(at - graves - 1) === "`") graves += 1;
  return graves % 2 === 1;
}

function quotesOf(text: string): Quotes {
  const isInString = stringReader(text);
  const stringsAt = depthReader(text);
  const { layersAt, limitOf, endAround, closesLayer, isName, isWhole } = layerReader(text);
  const endOfStraight = quoteReader(text, stringsAt, limitOf);
  const nextLineEnd = forward(text, /[\r\n]/g);
  let closing: ReadonlySet<number> | undefined;
  let pairs: ReadonlyMap<number, number> | undefined;
  const endOfCurved = (start: number, quote: string) => {
    const at = text.lastIndexOf(quote, start - 1);
    const limit = limitOf(start);
    const end = (pairs ??= curvedPairs(text, endAround)).get(at) ?? limit;
    // One that closes a pair can only open a value when the value is right after it.
    const isOpening =
      end === at && /\S/.test(text.charAt(start)) && !/[),;.\]]/.test(text.charAt(start));
    return isOpening || end >= limit ? Math.min(nextLineEnd(start), limit) : end;
  };
  /** Nothing closes a value when only a quote after the text around it does. */
  const within =
    (read: QuoteReader): QuoteReader =>
    (start, quote, slashes) => {
      const end = read(start, quote, slashes);
      return end > limitOf(start) ? -1 : end;
    };
  // In JSON a value can end with a backslash at the end of the string that has it. The count stops at
  // the length of a secret, so a long value costs the same.
  const isShort = (start: number, wordEnd: number): boolean => {
    const layers = layersAt(start);
    const limit = Math.min(limitOf(start), wordEnd + SHORTEST_VALUE * 2 ** layers);
    let end = wordEnd;
    while (end < limit && text.charAt(end) === "\\") end += 1;
    if (end < limit) end = wordEnd;
    // What JSON writes for a blank before the value is not a part of it, unless a quote opens it.
    const isQuoted = /["'`“”„‘’‚‛«»‹]/.test(text.charAt(start - 1));
    const blanks = isQuoted ? undefined : ESCAPED_BLANKS[layers];
    const first = blanks !== undefined && startsAt(text, blanks, start) ? blanks.lastIndex : start;
    let length = 0;
    for (let at = first; at < end && length < SHORTEST_VALUE; at += 1) if (isWhole(at)) length += 1;
    return length < SHORTEST_VALUE;
  };
  return {
    isInString,
    stringsAt,
    layersAt,
    limitOf,
    endAround,
    endOf: (start, quote, slashes) =>
      /["'`]/.test(quote) ? endOfStraight(start, quote, slashes) : endOfCurved(start, quote),
    endInPowerShell: within(powerShellReader(text)),
    endOfMixed: within(mixedReader(text)),
    blockAt: blockReader(text),
    closesLayer,
    isName,
    isWhole,
    isShort,
    closesText: (start) =>
      closesLayer(start) || (closing ??= closingQuotes(text, endAround)).has(start),
    endOfBare: bareReader(text, isInString, isShort),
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

/** What JSON has before a string, when it is inside other strings. */
const BEFORE_STRING = /(?:[[{,]|"(?:\s|\\{1,7}[nrt])*:)(?:\s|\\{1,7}[nrt])*\\{0,7}$/;
/**
 * Values given to a name that announces a secret, as in `password: value` or `API_KEY=value`. A
 * value that starts with `$`, `<`, `[`, or `{` is a placeholder and survives, and so does code that
 * reads the secret from somewhere else.
 */
const assignments: SecretFinder = {
  needed: /[:=]/,
  *find(text, quotes) {
    const assignment =
      /(?<![\w$.-])([\w$.-]+)(\\{0,7}["'`]?([ \t]*)(:=|[?+]?=|:)[ \t]*(?:(\\{0,7})(["'`]))?)/g;
    const nextEnd = forward(text, /[\s"'`;]/g);
    const nextSpace = forward(text, /\s/g);
    const nextQuotes: Readonly<Record<string, (from: number) => number>> = {
      '"': forward(text, /"/g),
      "'": forward(text, /'/g),
      "`": forward(text, /`/g),
    };
    // The same run of backslashes can come after many names, so it is read only once.
    const escapes = new Map<number, number>();
    const withoutEscape = (at: number): number => {
      let start = escapes.get(at) ?? at;
      while (text.charAt(start - 1) === "\\") start -= 1;
      escapes.set(at, start);
      return start;
    };
    // The values come in order, so what is before them is read only once.
    const nextStraight = forward(text, /"/g);
    let straight = -1;
    const lastQuote = (at: number): number => {
      for (let next = nextStraight(straight + 1); next < at; next = nextStraight(next + 1))
        straight = next;
      return straight;
    };
    const nextDigit = forward(text, /\d/g);
    const nextSymbol = forward(text, /[-+/!@#%^&*~]/g);
    const nextRandom = forward(text, /[A-Z0-9%+/-]/g);

    const secretAt = (match: RegExpExecArray, start: number): Omit<SecretSpan, "start"> | null => {
      const [, key = "", operator = "", space, sign, slashes = "", quote] = match;
      const first = text.charAt(start);
      if (isPlaceholder(text, start, slashes.length)) return null;
      if (quote !== undefined && quotes.closesText(start)) return null;
      const wordEnd = nextEnd(start);
      const limit = quotes.limitOf(start);
      const after = wordEnd < limit ? text.charAt(wordEnd) : "";
      const word = /["'`]/.test(after) ? withoutEscape(wordEnd) : Math.min(wordEnd, limit);
      // The value can end with a backslash. The ones that the quote after it needs do not count.
      const endOfValue = (): number => {
        const last = Math.min(wordEnd, limit);
        const run = last - withoutEscape(last);
        if (run === 0) return last;
        const layers = quotes.layersAt(start);
        // What is left of the last escape still counts as one, unless a quote needs it whole.
        if (layers > 0) return last - 2 ** layers + 1;
        if (after === quote)
          return last - run + Math.ceil((run - slashes.length) / (slashes.length + 1));
        if (!/["'`]/.test(after) || !quotes.isInString(start)) return last;
        // Nothing proves how many strings this one is in, but the quotes that are open tell it.
        let depth = 1;
        while ((quotes.stringsAt(start) >> depth) % 2 === 1) depth += 1;
        // The last of them can be a quote of the text, and not one that JSON needs.
        const opening = lastQuote(start);
        const isText = !BEFORE_STRING.test(text.slice(Math.max(0, opening - 24), opening));
        if (depth > 1 && isText) depth -= 1;
        return last - run + Math.floor(run / 2 ** depth);
      };
      const announces = SECRET_KEY.test(key) || ENVIRONMENT_KEYWORD.test(key);
      const quoted =
        quote === undefined || !announces ? undefined : quotes.endOf(start, quote, slashes.length);
      // A backslash before the quote can also be the last character of a value without spaces.
      const next = nextQuotes[quote ?? ""]?.(start) ?? Infinity;
      const blank = nextSpace(start);
      const isPath = quoted !== undefined && blank < quoted && next < blank;
      const closing = isPath ? withoutEscape(next) : quoted;
      // A quoted value without spaces is data up to its quote. One with spaces is a phrase.
      const isWhole = closing !== undefined && blank >= closing;
      const end = isWhole ? Math.max(word, closing) : word;
      const long = end > start && !quotes.isShort(start, endOfValue());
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

      const isEscape = text.charAt(match.index - 1) === "\\" && /^[nrt]/.test(key);
      const variable = isEscape ? key.slice(1) : key;
      const name = variable.slice(
        Math.max(variable.lastIndexOf("."), variable.lastIndexOf("-"), variable.lastIndexOf("$")) +
          1,
      );
      const isVariable = ENVIRONMENT_KEYWORD.test(name) && !SETTING.test(name);
      if (sign !== ":" && /^[A-Z0-9_]+$/.test(name) && isVariable) {
        // An environment file puts no space before the sign, and there `a.b` is a plain value.
        const code =
          readsEnvironment ||
          ((!!space || declared) && startsAt(text, MEMBER_READ, start)) ||
          (declared && (isCall || startsAt(text, VARIABLE_READ, start)));
        if (long && (quote !== undefined || !code)) return { name: "environment_secret", end };
      }
      // `password += next` is code.
      if (sign === "+=" || sign === "?=") return null;

      if (!SECRET_KEY.test(key)) {
        // `TOKEN_ENV: APP_2_BEARER` tells the name of another variable.
        const isOther =
          /_ENV(?:_VAR|_NAME)?$/.test(name) &&
          startsAt(text, OTHER_NAME, start) &&
          (startsAt(text, AFTER_OTHER_NAME, OTHER_NAME.lastIndex) ||
            isLineEndInString(text, quotes, OTHER_NAME.lastIndex));
        if (!NAME_IN_CAPITALS.test(name) || isOther) return null;
      }
      if (isWhole && !quotes.isShort(start, closing))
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
  },
};

const OPENING = /(\\{0,7})(["'`“”„‘’‚‛«»‹])/y;

/**
 * A value whose place announces it, up to the quote that closes it or, without quotes, as far as
 * `bare` goes. The quote can also be in the groups of `before`, when it opens earlier.
 */
const argument = (
  name: string,
  needed: RegExp,
  before: RegExp,
  bare: Bare,
  shortest = 1,
  isInOneText = false,
): SecretFinder => ({
  needed,
  *find(text, quotes) {
    const announced = new RegExp(before);
    const nextTab = forward(text, new RegExp(ESCAPED_TAB, "g"));
    const nextSpace = forward(text, /\s/g);
    let hidden = 0;
    for (let match = announced.exec(text); match !== null; match = announced.exec(text)) {
      const limit = isInOneText ? quotes.limitOf(match.index) : Infinity;
      if (limit < announced.lastIndex) {
        announced.lastIndex = limit;
        continue;
      }
      const value = valueAfter(text, quotes, match, bare);
      if (value === null) continue;
      const { start, end } = value;
      if (end - start < shortest) continue;
      // In an object, what comes after the comma is the name of the next field.
      if (quotes.isName(start)) continue;
      if (AFTER_COMMA.test(match[0]) && startsAt(text, END_OF_NAME, end)) continue;
      // The word goes as a whole, but after a blank in it there can be another option.
      if (value.isBare)
        announced.lastIndex =
          bare instanceof RegExp ? end : Math.min(end, nextTab(start), nextSpace(start));
      if (value.isBare && end <= hidden) continue;
      hidden = end;
      if (value.isBare && !(bare instanceof RegExp))
        yield* wordSpans(name, text, quotes, start, end, bare === WORD);
      else yield { name, start, end };
    }
  },
});

/** What comes between two items of a list, such as an option and its value. */
const AFTER_COMMA = /["'][^"']*,[^"']*$/;
const END_OF_NAME = /\\{0,7}["'](?:\s|\\{1,7}(?:[nrt]|u00(?:09|0[ad]|20)))*:/iy;

function valueAfter(text: string, quotes: Quotes, match: RegExpExecArray, bare: Bare) {
  let start = match.index + match[0].length;
  let [, slashes = "", quote] = match;
  OPENING.lastIndex = start;
  const opening = quote === undefined ? OPENING.exec(text) : null;
  if (opening !== null) {
    [, slashes = "", quote] = opening;
    start = OPENING.lastIndex;
    if (quotes.closesText(start)) return null;
  }
  if (isPlaceholder(text, start, slashes.length)) return null;
  // The quote opened before the name, so there can be only blanks after it.
  const isOpen = opening === null && quote !== undefined;
  const isBare = quote === undefined;
  const end =
    quote === undefined
      ? quotes.endOfBare(start, bare)
      : quotes.endOf(start, quote, slashes.length);
  if (isOpen && startsAt(text, BLANKS, start) && BLANKS.lastIndex >= end) return null;
  return end > start ? { start, end, isBare } : null;
}
const BLANKS = /[ \t]*/y;
const WORD: Bare = { starts: /\S/y, needsDigit: false };

/** In a string, a tab and the quote after it, with as many backslashes as the string needs. */
const TAB_AND_QUOTE = /(?<!\\)(?:\\t(?:\\"|')|\\{2}t(?:\\{3}"|')|\\{4}t(?:\\{7}"|'))/g;

/**
 * What ends a command can also be a part of a password that lacks its quotes. So what comes after
 * it in the same word is hidden too, but the sign stays, to tell where the next command starts. The
 * same goes for a quote that can open the next argument, because the text around it needs it.
 */
function* wordSpans(
  name: string,
  text: string,
  quotes: Quotes,
  start: number,
  end: number,
  hasSigns = true,
): Iterable<SecretSpan> {
  const word = text.slice(start, end);
  if (!word.includes("\\t") && !(hasSigns && /[;|&]/.test(word))) {
    yield { name, start, end };
    return;
  }
  const isInString = quotes.isInString(start);
  let from = 0;
  for (const { 0: tab, index } of isInString ? word.matchAll(TAB_AND_QUOTE) : []) {
    yield* parts(from, index);
    from = index + tab.length;
  }
  yield* parts(from, word.length);

  function* parts(first: number, last: number): Iterable<SecretSpan> {
    const pattern = hasSigns ? /(?:[\\^`][;|&]|[^;|&])+/g : /[^]+/g;
    for (const { 0: part, index } of word.slice(first, last).matchAll(pattern))
      yield { name, start: start + first + index, end: start + first + index + part.length };
  }
}

/** Only what PowerShell takes as a part of a word, and not what ends a text between two of them. */
const ESCAPED_PART = /`(?:[&;|<>(){}$#@,]| (?=\S)|\\{0,7}["'`](?=\w)|[^\s\w](?=\w))/y;
const ESCAPED_SIGN = /`[&;|<>$#@](?=\w)/y;
/** What other shells take as a part of a word. */
const ESCAPED_SPACE = / (?=\S)(?!<#|#\s)/y;

/** Whether a quote comes before a position on its line. */
function stringReader(text: string): Quotes["isInString"] {
  let strings: Uint8Array | undefined;
  return (at) => {
    if (strings === undefined) {
      strings = new Uint8Array(text.length + 1);
      for (const { 0: line, index } of text.matchAll(/"[^\r\n]*/g))
        strings.fill(1, index + 1, index + line.length + 1);
    }
    return strings[at] === 1;
  };
}

function depthReader(text: string): Quotes["stringsAt"] {
  let depths: Uint8Array | undefined;
  return (at) => {
    if (depths === undefined) {
      depths = new Uint8Array(text.length + 1);
      let open = 0;
      let from = 0;
      for (const { 0: found, index } of text.matchAll(/\\+"?|["\r\n]/g)) {
        const end = index + found.length;
        depths.fill(open, from, end);
        from = end;
        // Two backslashes are one that the string has, and not a part of the quote after them.
        const depth = [0, 1, 0, 2, 0, 1, 0, 3][(found.length - 1) % 8] ?? 0;
        if (found.endsWith('"')) open ^= 1 << depth;
        else if (!found.startsWith("\\")) open = 0;
      }
      depths.fill(open, from);
    }
    return depths[at] ?? 0;
  };
}

const JSON_WORD = /\\+"?|["{}[\],:\r\n]|[^\s"{}[\],:\\]+/g;
const JSON_SCALAR = /^(?:-?\d[\d.eE+-]*|true|false|null)$/;

/** The quote that closes a string of JSON, or the end of its line. */
function endOfString(text: string, from: number): number {
  const stop = /\\+|["\r\n]|$/g;
  stop.lastIndex = from;
  for (;;) {
    const found = stop.exec(text);
    if (!found?.[0].startsWith("\\")) return found?.index ?? text.length;
    if (found[0].length % 2 === 1 && text.charAt(stop.lastIndex) === '"') stop.lastIndex += 1;
  }
}

/**
 * How many strings of JSON a position is in, but only where the text proves it: each of them can be
 * read, and is where JSON has a string, or is a whole line. Quotes alone prove nothing, because a
 * person writes them too.
 */
function layerReader(
  text: string,
): Pick<Quotes, "layersAt" | "limitOf" | "endAround" | "closesLayer" | "isName" | "isWhole"> {
  let known:
    | {
        readonly layers: Uint8Array;
        readonly ends: Uint32Array;
        readonly closing: Uint8Array;
        readonly names: Uint8Array;
        readonly parts: Uint8Array;
      }
    | undefined;
  /** What a text of JSON has, or nothing when it is not one. */
  const parse = (json: string): unknown => {
    try {
      return JSON.parse(json);
    } catch {
      return undefined;
    }
  };
  /** The value of a string of JSON. Most of them are written as they are, so few need the parser. */
  const valueOf = (written: string): string | undefined => {
    if (!/[\\\u0000-\u001f]/.test(written)) return written;
    const value = parse(`"${written}"`);
    return typeof value === "string" ? value : undefined;
  };
  // Where the text has each character of a value, at each depth. The values are read one by one.
  const placesAt: Array<Uint32Array> = [];
  /**
   * Marks a string, and the ones in it when it holds JSON. Its first character is the one `from` in
   * the value around it, and `places` tells where the text has each of these.
   */
  const fill = (
    found: NonNullable<typeof known>,
    written: string,
    from: number,
    places: Uint32Array | undefined,
    layer: number,
    parsed?: string,
  ): void => {
    const placeOf = (at: number): number => places?.[from + at] ?? from + at;
    const last = placeOf(written.length);
    found.layers.fill(layer, placeOf(0), last);
    found.ends.fill(last, placeOf(0), last);
    const slash = written.indexOf("\\");
    // Without an escape, it has no quote that could open another string.
    if (slash < 0) return;
    const value = parsed ?? valueOf(written) ?? "";
    const isRead =
      layer < LINE_ENDS.length - 1 && /^\s*["[{]/.test(value) && parse(value) !== undefined;
    const inValue = isRead ? (placesAt[layer] ??= new Uint32Array(text.length + 1)) : undefined;
    let index = 0;
    for (let at = 0, next = slash; at <= written.length;) {
      const stop = next < 0 ? written.length + 1 : next;
      if (inValue !== undefined)
        for (; at < stop; at += 1, index += 1) inValue[index] = placeOf(at);
      if (next < 0) break;
      const end = next + (written.charAt(next + 1) === "u" ? 6 : 2);
      const last = placeOf(end);
      const first = placeOf(next);
      if (inValue !== undefined) inValue[index] = first;
      for (let part = first + 1; part < last; part += 1) found.parts[part] = 1;
      index += 1;
      at = end;
      next = written.indexOf("\\", end);
    }
    if (inValue === undefined) return;
    for (let quote = value.indexOf('"'); quote >= 0;) {
      const end = endOfString(value, quote + 1);
      fill(found, value.slice(quote + 1, end), quote + 1, inValue, layer + 1);
      found.closing[inValue[end + 1] ?? 0] = 1;
      if (startsAt(value, AFTER_NAME, end + 1)) found.names[inValue[quote + 1] ?? 0] = 1;
      quote = value.indexOf('"', end + 1);
    }
  };
  const nextWord = forward(text, /\S/g);
  const nextMark = forward(text, /[^ \t]/g);
  const nextStart = forward(text, /[[{,\r\n]/g);
  const read = (): NonNullable<typeof known> => {
    const found = {
      layers: new Uint8Array(text.length + 1),
      ends: new Uint32Array(text.length + 1),
      closing: new Uint8Array(text.length + 1),
      names: new Uint8Array(text.length + 1),
      parts: new Uint8Array(text.length + 1),
    };
    const words = new RegExp(JSON_WORD);
    const open: Array<string> = [];
    // A sign, the name or the value of a field, or nothing when JSON does not have there what came.
    let last = "";
    let isFirst = true;
    for (let match = words.exec(text); match !== null; match = words.exec(text)) {
      const { 0: word, index } = match;
      if (/[\r\n]/.test(word)) {
        isFirst = true;
        continue;
      }
      const around = open.at(-1) ?? "";
      const takesValue = (around === "[" && /[[,]/.test(last)) || (around === "{" && last === ":");
      // A part of a text may lack the start of the object.
      const takesName =
        around === "{" ? /[{,]/.test(last) : around === "" && (isFirst || last === ",");
      const before = last;
      last = "";
      if (word === '"' && (takesValue || takesName || isFirst)) {
        const end = endOfString(text, index + 1);
        words.lastIndex = end;
        if (text.charAt(end) === '"') {
          words.lastIndex = end + 1;
          const after = text.charAt(nextWord(end + 1));
          // In a file with a value on each line, a line can be only a string. In PowerShell a string
          // goes on after a quote that a grave accent escapes.
          const isLine =
            isFirst &&
            /^[\r\n]?$/.test(text.charAt(nextMark(end + 1))) &&
            !isAfterGrave(text, index, end);
          if (takesName && after === ":") last = "name";
          else if (isLine || (takesValue && /^[,}\]]?$/.test(after))) last = "value";
          const written = text.slice(index + 1, end);
          const value = last === "" ? undefined : valueOf(written);
          if (value !== undefined) {
            fill(found, written, index + 1, undefined, 1, value);
            found.closing[end + 1] = 1;
          } else last = "";
          if (last === "name" && around === "") open.push("{");
          if (last === "value" && !takesValue) open.length = 0;
        } else if (takesValue && before !== "[") {
          // A text that was cut may lack the end of its last field.
          const cut = text.slice(index + 1, end).replace(/\\(?:u[\da-f]{0,3})?$/i, "");
          const value = valueOf(cut);
          if (value !== undefined) fill(found, cut, index + 1, undefined, 1, value);
        }
      } else if (word === "{" || word === "[") {
        if (!takesValue) open.length = 0;
        open.push(word);
        last = word;
      } else if (word === "}" || word === "]") {
        const opening = word === "}" ? "{" : "[";
        if (around === opening && (before === "value" || before === opening)) {
          open.pop();
          last = "value";
        }
      } else if (word === ",") {
        if (around === "" || before === "value") last = word;
      } else if (word === ":") {
        if (before === "name") last = word;
      } else if (takesValue && JSON_SCALAR.test(word)) last = "value";
      if (last === "") {
        open.length = 0;
        words.lastIndex = nextStart(words.lastIndex);
      }
      isFirst = false;
    }
    return found;
  };
  return {
    layersAt: (at) => (known ??= read()).layers[at] ?? 0,
    limitOf: (start) => {
      const { ends } = (known ??= read());
      // A quote that opens a value can be the last character of the text around it.
      return ends[start - 1] === start ? start : ends[start] || Infinity;
    },
    endAround: (at) => (known ??= read()).ends[at] || Infinity,
    closesLayer: (at) => (known ??= read()).closing[at] === 1,
    isName: (at) => (known ??= read()).names[at] === 1,
    isWhole: (at) => (known ??= read()).parts[at] !== 1,
  };
}

/** A quote inside a word is part of it, and the one that ends the text around it is not. */
function bareReader(
  text: string,
  isInString: Quotes["isInString"],
  isShort: Quotes["isShort"],
): Quotes["endOfBare"] {
  let closing: ReadonlySet<number> | undefined;
  const closesCode = (at: number): boolean => {
    closing ??= new Set(
      Array.from(
        text.matchAll(/(?<![\w`])`(?!\\{1,7}[nr])(?:[^`\r\n]|`[&;|<>$#@](?=\w))*`/g),
        ({ 0: code, index }) => index + code.length - 1,
      ),
    );
    return closing.has(at);
  };
  /** In a string of JSON a backslash is two, so there one that escapes looks like one that does not. */
  const isEscaped = (at: number): boolean => {
    let slashes = 0;
    while (text.charAt(at - slashes - 1) === "\\") slashes += 1;
    return slashes % 2 === 1 || (slashes > 0 && isInString(at));
  };
  const skipSpace = (at: number): number =>
    startsAt(text, ESCAPED_SPACE, at) && isEscaped(at) ? at + 1 : skipEscape(at);
  const skipEscape = (at: number): number => {
    if (text.charAt(at) !== "`") return at;
    const escaped = closesCode(at) ? ESCAPED_SIGN : ESCAPED_PART;
    return startsAt(text, escaped, at) ? escaped.lastIndex : at;
  };
  const end = /\s|\\{0,7}["'`](?!\w)/g;
  const nextEnd = forward(text, end, skipSpace);
  const nextEndInPowerShell = forward(text, end, skipEscape);
  const nextDigit = forward(text, /\d/g);
  return (at, bare, isPowerShell = false) => {
    if (bare instanceof RegExp) return startsAt(text, bare, at) ? bare.lastIndex : at;
    if (!startsAt(text, bare.starts, at)) return at;
    const end = isPowerShell ? nextEndInPowerShell(at) : nextEnd(at);
    const isMissing = bare.needsDigit && (isShort(at, end) || nextDigit(at) >= end);
    return isMissing ? at : end;
  };
}

/** Only as many lines as the header announces, because any text can come next. */
const puttyKey: SecretFinder = {
  needed: ["Private-Lines: "],
  *find(text) {
    const line = /[A-Za-z0-9+/=]{4,}(?:\r?\n|$)/y;
    for (const match of text.matchAll(/\bPrivate-Lines: (\d{1,4})\r?\n/g)) {
      const start = match.index + match[0].length;
      let end = start;
      line.lastIndex = start;
      for (let left = Number(match[1]); left > 0 && line.test(text); left -= 1)
        end = line.lastIndex;
      if (end > start) yield { name: "putty_private_key", start, end };
    }
  },
};

/** A text that asks a person for a password, such as the label of a field. */
const INSTRUCTION =
  /^\s*(?:informe|digite|insira|escolha|crie|confirme|repita|type|enter|choose|create|confirm|repeat)[ \t].*?(?<![a-zà-ÿ])(?:senha|frase|pass(?:word|phrase))(?![a-zà-ÿ])/i;

const NAMED = "(?:pass(?:word|wd|phrase)|senha)";
/** What else an option or a variable of the environment can hold, as in `ENVIRONMENT_KEYWORD`. */
const KEY_NAME = "(?:secret|token|(?:api|private|access|secret)[_-]?key)";
/** What a variable tells about a secret without having it, as in `TOKEN_COUNT`. */
const SETTINGS = "count|limit|type|length|size|ttl|expiry|expires|expires_in|budget|usage|total";
const SETTING = new RegExp(`_(?:${SETTINGS})$`, "i");
/** What the secret is for, as in `SENHA_DO_BANCO`. */
const purpose = (settings: string): string =>
  `(?:_(?!(?:[\\w-]{0,40}_)?(?:${settings})(?![\\w-]))[\\w-]{0,40})?`;
const VARIABLE = `[\\w-]{0,40}?(?:${NAMED}|${KEY_NAME})${purpose(SETTINGS)}`;
/** The same in capitals only, because in small letters it is also common in code. */
const CAPITALS = `[A-Z0-9_]{0,40}?(?:${ENVIRONMENT_KEYWORD.source})${purpose(SETTINGS.toUpperCase())}`;
const NAME_IN_CAPITALS = new RegExp(`^${CAPITALS}$`);
const OTHER_NAME = /[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+/y;
const AFTER_OTHER_NAME = /[\s,;)}\]]|\\{0,7}["'`]|$/y;
/** The name of a text that tells about a secret, as in `INVALID_TOKEN` and `TOKEN_LABEL`. */
const MESSAGE =
  `[A-Z0-9_]{0,40}?(?:(?<![A-Z0-9])(?:INVALID|MISSING|EXPIRED)_(?:${ENVIRONMENT_KEYWORD.source})` +
  `|(?:${ENVIRONMENT_KEYWORD.source})_(?:[A-Z0-9_]{0,40}_)?(?:INVALID[AO]?|MISSING|EXPIRED|ERROR|MESSAGE|LABEL|TITLE|TEXT|HINT|HELP))(?![A-Z0-9_])`;
/** Looking for this first is much faster than any pattern that has it in the middle. */
const SOME_NAME = new RegExp(NAMED, "i");
const SOME_SECRET = new RegExp(`${NAMED}|${KEY_NAME}`, "i");
const SPACES = "[ \\t\\u00a0]";
const BLANK = `(?:${SPACES}|\\\\{1,7}t)`;
const NEW_LINE = "(?:\\r?\\n|(?:\\\\{1,7}r)?\\\\{1,7}n)";
/** In a string, the letter of an escape is no part of the word that comes after it. */
const WORD_START = "(?:(?<!\\w)|(?<=\\\\[nrt]))";
const GAP = "(?:\\s|\\\\{1,7}[nrt])";
/** The quotes that PowerShell takes around the name of a command, which can be curved. */
const NAME_QUOTE = "\\\\{0,7}[\"'“”„‘’‚‛]";
const QUOTE_OF_NAME = "\\\\{0,7}[\"'`“”„‘’‚‛]?";
/** A function that gives a value to a variable, or one to use when it has none. */
const SETTER =
  "(?:EnvironmentVariable|(?:get|put|set|stub)_?env|env(?:iron)?\\.[gs]et|setdefault|set_var|setProperty|define)";
/** What a typed language has between a name and its value. A comma can only be inside brackets. */
const TYPE = `(?:[\\w.|&?]|${SPACES}|'static|[<\\[][\\w.|&?, ]{0,40}[>\\]]){1,60}=(?!=)`;
/** `do cofre`, `(produção)`, `Wi-Fi`. */
const WORDS = `(?:${SPACES}{1,3}[\\wÀ-ÿ()][\\wÀ-ÿ()-]{0,19}){1,4}`;
/** What comes between a name and its value, and the quote that opens it. */
const given = (equals: string): string =>
  // `senha: "`, `**Senha:** "`, `senha do cofre: "`, `senha: string = "`, `senha = ("`.
  `(?:${WORDS}|${QUOTE_OF_NAME}(?:[\\]}]|\\[\\w{0,8}\\])?)[*_]{0,2}${BLANK}{0,8}` +
  `(?:[:?+]=|${equals}>?|[:：](?:${TYPE})?)[*_]{0,2}${BLANK}{0,8}` +
  `(?:${NEW_LINE}${SPACES}{0,16}(?:-${SPACES})?)?(?:[!&][\\w!-]{1,40}${SPACES}{1,8}){0,2}(?:[([*_]${GAP}{0,16}|[rbfu$](?=\\\\{0,7}["'])|@(?=\\\\{0,7}["'](?!${SPACES}{0,8}${NEW_LINE}))){0,3}`;
const OPENING_OF_VALUE = "(\\\\{0,7})([\"'`“”„‘’‚‛«»‹])";
/** The ways to give a quoted value to a name. */
const ANNOUNCED = new RegExp(
  // `senha === "` also tells the password.
  `(?:${NAMED}${given("={1,3}")}` +
    // `SetEnvironmentVariable("SENHA", "`.
    `|(?:(?<=\\w\\(${GAP}{0,16}\\\\{0,7}["'][\\w-]{0,40})${NAMED}` +
    `|(?<=${SETTER}\\(${GAP}{0,16}\\\\{0,7}["'])${VARIABLE})\\\\{0,7}["']${GAP}{0,16},${GAP}{0,16})` +
    OPENING_OF_VALUE,
  "gi",
);
/** The same for a variable of the environment. The name of a message is not the one of a secret. */
const VARIABLE_IN_CAPITALS = `${WORD_START}(?!${MESSAGE})${CAPITALS}`;
const ANNOUNCED_VARIABLE = new RegExp(
  VARIABLE_IN_CAPITALS + given("=(?!=)") + OPENING_OF_VALUE,
  "g",
);
/** The opening of a list, right before the quote of its first item. */
const FIRST_ITEM = new RegExp(`[[(]${GAP}{0,16}\\\\{0,7}["'\`]$`);
/** The next item of a list, which only has a blank before it in the shell. */
const NEXT_ITEM = new RegExp(`\\\\{0,7}["'\`](?:${GAP}{0,16},)?${GAP}{0,40}\\\\{0,7}["'\`]`, "y");
/** A plain assignment, which `assignments` also reads. */
const PLAIN = new RegExp(
  `^${NAMED}\\\\{0,7}["']?[ \\t]{0,8}(?::=|[:=])[ \\t]{0,8}\\\\{0,7}["'\`]$`,
  "i",
);

/**
 * Only the quotes tell where a phrase ends. A name in capitals is a variable of the environment.
 * Under any other name, an instruction that asks for a password is a label.
 */
const quotedValues = (needed: RegExp, pattern: RegExp): SecretFinder => ({
  needed,
  *find(text, quotes) {
    const announced = new RegExp(pattern);
    const isVariable = pattern === ANNOUNCED_VARIABLE;
    const nextSpace = forward(text, /\s/g);
    for (let match = announced.exec(text); match !== null; match = announced.exec(text)) {
      const [before, slashes = "", quote = ""] = match;
      const start = announced.lastIndex;
      if (isPlaceholder(text, start, slashes.length)) continue;
      if (quotes.closesText(start)) continue;
      const end = quotes.endOf(start, quote, slashes.length);
      if (quotes.isShort(start, end)) continue;
      // `TOKEN_MODES = ["one", "two"]` tells the values that a setting can have.
      if (isVariable && FIRST_ITEM.test(before) && !/\d/.test(text.slice(start, end)))
        if (startsAt(text, NEXT_ITEM, end)) continue;
      // `assignments` tells code from data when the value is one word.
      if (nextSpace(start) >= end && PLAIN.test(before)) continue;
      const value = text.slice(start, end);
      if (!/\S/.test(value)) continue;
      // With a quote in it, the value may have ended before the word that makes it an instruction.
      const isLabel = !value.includes(quote) && INSTRUCTION.test(value);
      if (isLabel && /^[A-Z]?[a-z]/.test(before)) continue;
      yield { name: "quoted_passphrase", start, end };
    }
  },
});

/** One character as a text means it, inside `layers` of JSON. It is empty where one of these ends. */
function decoded(
  text: string,
  at: number,
  layers: number,
): { readonly char: string; readonly next: number } {
  if (layers === 0) return { char: text.charAt(at), next: at + 1 };
  const first = decoded(text, at, layers - 1);
  if (first.char === '"') return { char: "", next: at };
  if (first.char !== "\\") return first;
  const second = decoded(text, first.next, layers - 1);
  const char = second.char === "n" ? "\n" : second.char === "r" ? "\r" : second.char;
  return { char, next: second.next };
}

const LINE_PART = /[^\\"\r\n]+/y;
interface Line {
  readonly start: number;
  readonly end: number;
  readonly layers: number;
}

/** The lines after `start`, whose ends are as escaped as the one before them, `lineEnd`. */
function* linesFrom(text: string, start: number, lineEnd: string): Generator<Line, void> {
  const slashes = lineEnd.replace(/^.*r/, "").length - 1;
  const layers = lineEnd.endsWith("\n") ? 0 : 1 + Math.floor(Math.log2(slashes));
  let from = start;
  let end: number | undefined;
  for (let at = start; ;) {
    if (startsAt(text, LINE_PART, at)) {
      at = LINE_PART.lastIndex;
      end = undefined;
    }
    const isLineEnd = /[\r\n]/.test(text.charAt(at));
    const { char, next } = decoded(text, at, layers);
    if (char === "" || (layers > 0 && isLineEnd)) return yield { start: from, end: at, layers };
    if (char === "\n") {
      yield { start: from, end: end ?? at, layers };
      from = next;
    }
    end = char === "\r" ? at : undefined;
    at = next;
  }
}

const SINGLE_QUOTE = /['‘’‚‛]/;
const POWERSHELL_BLOCK = new RegExp(`@\\\\{0,7}(["'“”„‘’‚‛])[ \\t]{0,8}(${NEW_LINE})`, "y");
/** Few blocks fit in so many characters. */
const BLOCK_PART = 64;
/** A block of PowerShell ends only at a quote and an at sign that start a line. */
function blockReader(text: string): (at: number) => Block | null {
  // A block inside what another one covers has the same end, so its lines are not read again. Each
  // one is under every part of the text that it covers, so it is found in any order of reading.
  const known = new Map<string, Array<Block>>();
  return (at) => {
    POWERSHELL_BLOCK.lastIndex = at;
    const [, quote = "", lineEnd] = POWERSHELL_BLOCK.exec(text) ?? [];
    if (lineEnd === undefined) return null;
    const start = POWERSHELL_BLOCK.lastIndex;
    const partOf = (position: number) => Math.floor(position / BLOCK_PART);
    const isSingle = SINGLE_QUOTE.test(quote);
    const way = `${isSingle}${lineEnd.replaceAll("\r", "")}`;
    const covering = known
      .get(`${way}${partOf(start)}`)
      ?.find((block) => block.start <= start && start <= block.next);
    if (covering !== undefined) return { ...covering, start, end: Math.max(start, covering.end) };
    let end = start;
    let next: number | undefined;
    for (const line of linesFrom(text, start, lineEnd)) {
      const first = decoded(text, line.start, line.layers);
      const isQuote = isSingle ? SINGLE_QUOTE.test(first.char) : /["“”„]/.test(first.char);
      if (isQuote && text.charAt(first.next) === "@") {
        next = first.next + 1;
        break;
      }
      end = line.end;
    }
    const block = { start, end, next: next ?? end };
    for (let part = partOf(start); part <= partOf(block.next); part += 1) {
      const blocks = known.get(`${way}${part}`) ?? [];
      known.set(`${way}${part}`, blocks);
      blocks.push(block);
    }
    return block;
  };
}

const powerShellBlocks: SecretFinder = {
  needed: SOME_SECRET,
  *find(text, quotes) {
    if (!text.includes("@")) return;
    const header = new RegExp(`${VARIABLE}[ \\t]{0,8}=[ \\t]{0,8}(?=@\\\\{0,7}["'“”„‘’‚‛])`, "gi");
    while (header.exec(text) !== null) {
      const block = quotes.blockAt(header.lastIndex);
      if (block === null) continue;
      const { start, end } = block;
      header.lastIndex = end;
      if (end > start && !/[$<[{]/.test(text.charAt(start)))
        yield { name: "quoted_passphrase", start, end };
    }
  },
};

/** A block of YAML has the empty lines and the ones that are as far in as its first one. */
const yamlBlocks: SecretFinder = {
  needed: SOME_SECRET,
  *find(text, quotes) {
    if (!/[|>]/.test(text)) return;
    const header = new RegExp(
      `(?<![\\w$.-])${VARIABLE}${QUOTE_OF_NAME}:[ \\t]{1,8}(?:[!&][\\w!-]{1,40}[ \\t]{1,8}){0,2}` +
        `[|>][-+]?(\\d?)[-+]?[ \\t]{0,8}(?:#[^\\r\\n\\\\]{0,200})?(${NEW_LINE})`,
      "gi",
    );
    for (let match = header.exec(text); match !== null; match = header.exec(text)) {
      const limit = quotes.limitOf(match.index);
      const isInOneText = limit >= header.lastIndex;
      // The comment can have the quote that ends the text around it. The name can have its own.
      if (!isInOneText && match.index + match[0].search(/[|>]/) < limit) {
        header.lastIndex = limit;
        continue;
      }
      const [, digit = "", lineEnd = ""] = match;
      const before = text.slice(Math.max(0, match.index - 80), match.index);
      // What comes before a string of JSON is not a part of the first line in it.
      const isFirst = isInOneText && limit !== quotes.endAround(match.index - 1);
      const indentation = isFirst ? null : /([ \t-]*)(?:\\{0,7}["'])?$/.exec(before);
      const column = indentation?.[1]?.length ?? 0;
      let indent = digit === "" ? undefined : column + Number(digit);
      let start: number | undefined;
      let end = header.lastIndex;
      for (const line of linesFrom(text, end, lineEnd)) {
        const spaces = text.slice(line.start, line.end).search(/[^ \t]/);
        if (spaces < 0) continue;
        if (spaces <= column || spaces < (indent ?? 0)) break;
        indent ??= spaces;
        start ??= line.start + spaces;
        end = line.end;
      }
      header.lastIndex = end;
      if (start === undefined || /[$<[{]/.test(text.charAt(start))) continue;
      yield { name: "quoted_passphrase", start, end };
    }
  },
};

/** What separates the arguments of a command, which some characters take to a new line. */
const NEXT_LINE =
  "(?:[\\\\^`]\\r?\\n|[\\^`](?:\\\\{1,4}r)?\\\\{1,4}n|(?<!\\\\)(?:\\\\{3}|\\\\{6}|\\\\{12})(?:r\\\\{1,4})?n)";
/**
 * In a string, a tab is a backslash and a letter. Only the argument after it, or a word right before
 * it, tells it from a value or a path that has them.
 */
const ESCAPED_TAB = "\\\\{1,7}t(?=\\\\{0,7}[\"'`“”„‘’‚‛«»‹]|[-(@]|/[a-z](?![\\w/])|[Ee][Nn][Vv]:)";
const BLOCK_COMMENT = "<#(?:(?!#>)[^]){0,200}#>";
const SEPARATION = `${SPACES}|(?<!${SPACES})\\\\{1,7}t|(?<=${SPACES})${ESCAPED_TAB}|${NEXT_LINE}`;
const CONTINUED = `(?:${SEPARATION}|${BLOCK_COMMENT})`;
/** The arguments before the one that matters. */
const ARGUMENTS = `${BLANK}(?:[^\\r\\n]|(?<=[\\\\^\`])\\r?\\n){0,300}?(?<=[ \\t\\u00a0\\n]|\\\\[nt])`;
const BETWEEN = new RegExp(`(?:${SEPARATION})`, "y");

/**
 * Tells where the blanks and the comments that start at a position end. There can be any number of
 * them, so each one is read only once, wherever the reading starts. `blank` matches only one.
 */
function gapReader(text: string, blank: RegExp, hasLines: boolean): (from: number) => number {
  // Where the gap of each position ends, or 0 when nothing asked for it yet.
  let known: Uint32Array | undefined;
  const lineEnds = finderOf(text, new RegExp(NEW_LINE, "g"));
  const blockEnds = finderOf(text, /#>/g);
  return (from) => {
    known ??= new Uint32Array(text.length + 1);
    const passed: Array<number> = [];
    let at = from;
    for (;;) {
      const end = known[at] ?? 0;
      if (end > 0) {
        at = end;
        break;
      }
      passed.push(at);
      if (startsAt(text, blank, at)) at = blank.lastIndex;
      else if (hasLines && text.charAt(at) === "#") at = lineEnds(at);
      else if (text.startsWith("<#", at) && blockEnds(at + 2) < text.length)
        at = blockEnds(at + 2) + 2;
      else break;
    }
    for (const position of passed) known[position] = at;
    return at;
  };
}
/** `-Force`, `-Value:`, `/M`. */
const OPTION =
  /--?[a-z][a-z-]*(?::|(?![^\s"'`;|)\\])|(?=\\{1,7}[nrt]))|\/[a-z](?:(?![^\s"'`;|)\\])|(?=\\{1,7}[nrt]))/iy;
const CLOSING_QUOTE = /\\{0,7}["'`“”„‘’‚‛»›]/y;
const DOUBLE_QUOTE = /\\{0,7}"/y;
const CLOSING = /\\{0,7}["'`“”„‘’‚‛»›]\)?/y;
const PARENTHESIS = new RegExp(`(?:\\(${GAP}{0,40}){1,8}(?=@?${OPENING.source})`, "y");
/** What PowerShell reads from somewhere else, as in `(Read-Host "Senha")`. */
const EXPRESSION = /\((?:[^()]|\([^()]{0,200}\)){0,200}\)/y;
const CLOSING_PARENTHESES = new RegExp(`(?:${GAP}{0,40}\\)){1,8}`, "y");
const SEPARATOR = /[;|&]/y;
/** The same inside a word, where it can be escaped. */
const SIGN = /(?<![\\^`])[;|&]/g;
/** What only counts after the value, because a password can also start like this. */
const COMMENT = /<?#/y;
const REDIRECTION = /[\d*]?>{1,2}[ \t]{0,8}[^\s"'`;|]*/y;

/** The options that take something else, which is no secret. */
const OTHER_OPTION =
  /^-(?:ea|\w+Action|\w+Variable|Key|SecureKey|(?:Literal)?Path|Name|ItemType|Type|Filter|Include|Exclude|Encoding)$/i;
/** What takes nothing, and PowerShell also reads the start of a name as all of it. */
const SWITCHES = ["-asplaintext", "-force"];
const isSwitch = (option: string): boolean =>
  option !== "" && SWITCHES.some((name) => name.startsWith(option.toLowerCase()));
const PLAIN_TEXT = /^-a/i;
/** What tells that a value of PowerShell ended, and not only a part of it. */
const NEXT_ARGUMENT = new RegExp(
  `\\\\{0,7}["'“”„‘’‚‛](?:(?:${GAP}{0,8}\\)){0,8}${CONTINUED}{1,40}(?:-[a-z]|<?#|[\\d*]?>)|${BLANK}{0,8}(?:([;|)}])|(\\\\{0,7})"|${NEW_LINE}|$))`,
  "iy",
);
const PATH_OPTION = /^-(?:\w*Path|Filter|Include|Exclude)$/i;
const VALUE_OPTION = /^-(?:s|str\w*|v|val\w*)$/i;

/**
 * In doubt, as when a quote after a backslash comes before a semicolon, the longest value counts,
 * but `closing` is where the next argument can start.
 */
function endOfArgument(
  text: string,
  quotes: Quotes,
  start: number,
  quote: string,
  slashes: number,
): { readonly end: number; readonly closing: number } {
  const end = quotes.endInPowerShell(start, quote, slashes);
  NEXT_ARGUMENT.lastIndex = Math.max(end, 0);
  const next = end < 0 ? null : NEXT_ARGUMENT.exec(text);
  // The quotes of the text around the command have fewer backslashes than its own.
  const isInside = quote === '"' && next?.[2] !== undefined && next[2].length >= slashes;
  if (next === null || isInside) {
    const longest = quotes.endOf(start, quote, slashes);
    // A quote of an editor can end what a straight one opens.
    const mixed = quotes.endOfMixed(start, quote, slashes);
    const closing = mixed > start && startsAt(text, NEXT_ARGUMENT, mixed) ? mixed : longest;
    // A grave accent there takes the command to the next line, and `"` can only end the text around.
    const isClosed =
      startsAt(text, CLOSING, longest) &&
      text.charAt(longest) !== "`" &&
      (quote === '"' || !startsAt(text, DOUBLE_QUOTE, longest));
    return { end: isClosed ? Math.max(longest, closing) : closing, closing };
  }
  const isInDoubt = next[1] !== undefined && text.charAt(end - 1) === "\\";
  const longest = isInDoubt ? Math.max(end, quotes.endOf(start, quote, slashes)) : end;
  return { end: longest, closing: longest };
}

interface Argument extends SecretSpan {
  readonly isBare?: true;
}

interface Command {
  readonly name: string;
  readonly pattern: RegExp;
  readonly bare: Bare;
  /** The values only count when one of the arguments is it. */
  readonly target?: RegExp;
}

/** Tells the values given to a command that starts before `from`, or null when it has no target. */
function commandReader(
  text: string,
  quotes: Quotes,
  { name, pattern, bare, target }: Command,
): (from: number) => ReadonlyArray<Argument> | null {
  const isPowerShell = /-item|SecureString/i.test(pattern.source);
  const isSecureString = isPowerShell && target === undefined;
  const another = new RegExp(pattern, "iy");
  const nextTarget = forward(text, new RegExp(target ?? NO_BARE_VALUE, "gi"));
  const nextTab = forward(text, new RegExp(ESCAPED_TAB, "g"));
  const nextLetterOfTab = forward(text, /\\{1,7}t/g);
  const nextSpace = forward(text, /\s/g);
  const nextSign = forward(text, SIGN);
  const gap = gapReader(text, BETWEEN, false);
  const nextEnd = forward(text, /[\s"'`;|]/g);
  /** Only a path can have a backslash and a `t` that are no tab. */
  const endOfOperand = (at: number, option: string): number =>
    Math.min(nextEnd(at), PATH_OPTION.test(option) ? nextTab(at) : nextLetterOfTab(at));
  return (from) => {
    const values: Array<Argument> = [];
    let isTarget = target === undefined;
    let option = "";
    let hasValue = false;
    let isInParentheses = false;
    let at = gap(from);
    if (at === from) return null;
    /** A word that is only the value when another argument tells that it is not encrypted. */
    let word: Argument | undefined;
    let isPlainText = false;
    // No command has so many arguments, and the bound keeps a line of commands from being read again.
    const limit = quotes.limitOf(from);
    for (let count = 0; count < 40 && at < limit && !startsAt(text, another, at); count += 1) {
      if (startsAt(text, PARENTHESIS, at)) {
        at = PARENTHESIS.lastIndex;
        isInParentheses = true;
        continue;
      }
      if ((isPowerShell || count > 0) && startsAt(text, SEPARATOR, at)) break;
      if (isPowerShell && hasValue && startsAt(text, COMMENT, at)) break;
      const block = quotes.blockAt(at);
      OPENING.lastIndex = at;
      const [, slashes = "", quote] = OPENING.exec(text) ?? [];
      // A backslash before the quote that ends the text around the command is a word.
      if (quote !== undefined && quotes.closesLayer(OPENING.lastIndex)) break;
      // After the value, this can be that quote too.
      const isLast = hasValue && quote !== undefined;
      if (isLast && (quotes.closesText(OPENING.lastIndex) || startsAt(text, NEXT_FIELD, at))) break;
      if (startsAt(text, OPTION, at)) {
        option = text.slice(at, OPTION.lastIndex).replace(/:$/, "");
        at = OPTION.lastIndex;
        if (isSecureString && PLAIN_TEXT.test(option)) isPlainText = true;
        if (text.charAt(at - 1) === ":") continue;
        if (isSecureString && isSwitch(option)) option = "";
      } else if (isPowerShell && startsAt(text, EXPRESSION, at)) {
        at = EXPRESSION.lastIndex;
        option = "";
      } else if (isPowerShell && hasValue && startsAt(text, REDIRECTION, at)) {
        at = REDIRECTION.lastIndex;
      } else if (
        target !== undefined &&
        !isTarget &&
        !VALUE_OPTION.test(option) &&
        startsAt(text, target, at)
      ) {
        at = target.lastIndex;
        isTarget = true;
        option = "";
      } else {
        let value: Argument | undefined;
        let isOperand = false;
        if (text.startsWith(MARK, at)) {
          at += MARK.length;
        } else if (block !== null) {
          value = { name, start: block.start, end: block.end };
          at = block.next;
        } else if (quote !== undefined) {
          const start = OPENING.lastIndex;
          const bounds = isPowerShell
            ? endOfArgument(text, quotes, start, quote, slashes.length)
            : undefined;
          const end = bounds?.end ?? quotes.endOf(start, quote, slashes.length);
          const closing = bounds?.closing ?? end;
          value = { name, start, end };
          const isClosed = startsAt(text, CLOSING, closing);
          at = isClosed ? CLOSING.lastIndex : Math.max(start, closing);
          // A value whose end is in doubt can have the target in it.
          const isSure =
            isClosed &&
            (!/["'`]/.test(quote) || end === quotes.endInPowerShell(start, quote, slashes.length));
          isTarget ||= !isSure && nextTarget(start) < at;
        } else {
          const isOperandOnly = OTHER_OPTION.test(option) || isPlaceholder(text, at, 0);
          const known = VALUE_OPTION.test(option) ? WORD : bare;
          const end = isOperandOnly
            ? endOfOperand(at, option)
            : quotes.endOfBare(at, known, isPowerShell);
          if (end > at) {
            value = { name, start: at, end, isBare: true };
            // With an escaped blank in it, the next arguments can seem a part of the value.
            isTarget ||= Math.min(nextLetterOfTab(at), nextSpace(at)) < end && nextTarget(at) < end;
            at = end;
          } else if (isPowerShell && option !== "" && endOfOperand(at, option) > at) {
            // An option that is not known, with a word that does not look like a password.
            at = endOfOperand(at, option);
            option = "";
            isOperand = true;
          } else if (isSecureString && word === undefined && option === "") {
            const wordEnd = quotes.endOfBare(at, WORD, true);
            if (quotes.isShort(at, wordEnd)) break;
            word = { name, start: at, end: wordEnd, isBare: true };
            // The word goes as a whole, but after a tab in it there can be an option.
            at = Math.min(wordEnd, nextTab(at));
            hasValue = true;
            isOperand = true;
          } else break;
        }
        const isOther =
          isOperand || OTHER_OPTION.test(option) || (isSecureString && isSwitch(option));
        const isValue = !isPowerShell || option === "" || VALUE_OPTION.test(option);
        option = "";
        if (!isOther) {
          hasValue = true;
          if (
            value !== undefined &&
            value.end > value.start &&
            !isPlaceholder(text, value.start, slashes.length)
          )
            values.push(value);
          // The rest of a value that lacks its quotes is hidden too, but not the next command.
          if (isTarget && value?.isBare && nextSign(value.start) < value.end) break;
          if (
            target === undefined &&
            isValue &&
            (value === undefined || quote !== undefined || values.length > 0)
          )
            break;
        }
      }
      if (isInParentheses && startsAt(text, CLOSING_PARENTHESES, at)) {
        at = CLOSING_PARENTHESES.lastIndex;
        isInParentheses = false;
      }
      const next = gap(at);
      if (next === at) break;
      at = next;
    }
    if (word !== undefined && isPlainText) values.push(word);
    return isTarget ? values : null;
  };
}

/** The values given to a command, whatever the order of its options. */
const commandValues = (needed: RegExp, command: Command): SecretFinder => ({
  needed,
  *find(text, quotes) {
    const { name } = command;
    const head = new RegExp(command.pattern);
    const valuesAt = commandReader(text, quotes, command);
    let hidden = 0;
    while (head.exec(text) !== null) {
      for (const { isBare, ...value } of valuesAt(head.lastIndex) ?? []) {
        if (isBare !== true) yield value;
        // The commands glued together by escaped blanks are all in the word of the first one.
        else if (value.end > hidden)
          yield* wordSpans(name, text, quotes, value.start, (hidden = value.end));
      }
    }
  },
});

/**
 * What belongs to a word outside its quotes: an apostrophe has a letter after it, and what ends a
 * command is part of a word only after a backslash or `^`.
 */
const WORD_PART =
  /(?:[<>]&?|[^\s\\^"'`;|&]|\^[;|&]?|\\(?![\\"'`nrt])[;|&]?|(?<=\w)\\{0,7}["'`](?=\w))+/y;
const OPTION_NAME = /--?[\w-]*/y;
/** Where another command, or a comment, starts. */
const NEXT_COMMAND = /[;|&#]/y;

/** The end of one argument of a command, with the quoted parts that it has before `limit`. */
function endOfWord(text: string, quotes: Quotes, from: number, limit: number): number {
  // `-d"value"`
  const first = startsAt(text, OPTION_NAME, from) ? OPTION_NAME.lastIndex : from;
  for (let at = first; ;) {
    if (at >= limit) return at;
    OPENING.lastIndex = at;
    const [, slashes = "", quote] = OPENING.exec(text) ?? [];
    const start = OPENING.lastIndex;
    const opens = at === first || /[=:,(@"'`]/.test(text.charAt(at - 1));
    // One before a blank or a sign can also be the one that ends the text around the command.
    const isInside = !quotes.closesText(start) || !/[\s,;:)}\]]/.test(text.charAt(start));
    if (quote !== undefined && opens && isInside) {
      const end = quotes.endOf(start, quote, slashes.length);
      at = startsAt(text, CLOSING, end) ? CLOSING.lastIndex : start;
    } else if (startsAt(text, WORD_PART, at)) {
      at = WORD_PART.lastIndex;
    } else return at;
  }
}

/**
 * The values given to some options of a command. Its arguments are read one by one, because one of
 * them can have in its quotes what looks like such an option.
 */
const optionValues = (
  name: string,
  needed: RegExp,
  command: string,
  option: string,
): SecretFinder => ({
  needed,
  *find(text, quotes) {
    const head = new RegExp(
      `${WORD_START}${command}(?:\\.exe)?(?:${NAME_QUOTE})?(?=${CONTINUED})`,
      "gi",
    );
    const announced = new RegExp(option, "iy");
    const gap = gapReader(text, BETWEEN, false);
    const nextSign = forward(text, SIGN);
    const nextTab = forward(text, new RegExp(ESCAPED_TAB, "g"));
    const nextSpace = forward(text, /\s/g);
    let hidden = 0;
    while (head.exec(text) !== null) {
      let at = head.lastIndex;
      const limit = quotes.limitOf(at);
      for (let next = gap(at); next > at; next = gap(at)) {
        at = next;
        if (startsAt(text, NEXT_COMMAND, at)) break;
        announced.lastIndex = at;
        const match = announced.exec(text);
        const isInOneText = announced.lastIndex <= limit;
        const value = match === null || !isInOneText ? null : valueAfter(text, quotes, match, WORD);
        if (value !== null) {
          if (!value.isBare) yield { name, start: value.start, end: value.end };
          // As above.
          else if (value.end > hidden) yield* wordSpans(name, text, quotes, value.start, value.end);
          if (value.isBare) hidden = Math.max(hidden, value.end);
          at = startsAt(text, CLOSING, value.end) ? CLOSING.lastIndex : value.end;
          if (value.isBare) {
            const sign = nextSign(value.start);
            const blank = Math.min(nextTab(value.start), nextSpace(value.start));
            // The options after what ends a command are of another one.
            if (sign < Math.min(blank, value.end)) {
              at = sign;
              break;
            }
            // The word went as a whole, but there can be another option after a blank in it.
            if (blank < value.end) {
              at = blank;
              continue;
            }
          }
        }
        at = endOfWord(text, quotes, at, limit);
      }
      head.lastIndex = Math.max(head.lastIndex, at);
    }
  },
});

/** What comes before and after a pipe, which can also have the lines around it. */
const BEFORE_PIPE = new RegExp(`(?:${BLANK}|\\)|\`?${NEW_LINE})`, "y");
const AFTER_PIPE = new RegExp(`(?:${BLANK}|\`?${NEW_LINE})`, "y");
/** `"ConvertTo-SecureString"`, `Microsoft.PowerShell.Security\ConvertTo-SecureString`. */
const PIPED_COMMAND = new RegExp(
  `(?:${NAME_QUOTE})?(?:[\\w.]{1,60}\\\\{1,7})?` +
    `(?:ConvertTo-SecureString|((?:set|new)-item|set-content)(?:${NAME_QUOTE})?)`,
  "iy",
);
/** The values that end at one of the quotes in `piped`. */
function* pipedSpans(
  text: string,
  quotes: Quotes,
  piped: ReadonlySet<number>,
  isDoubtful = false,
): Iterable<SecretSpan> {
  if (piped.size === 0) return;
  const opening = /@?(?:(?<!\w)|(?<=\\[nrt]))(\\{0,7})(["'“”„‘’‚‛])/g;
  for (let match = opening.exec(text); match !== null; match = opening.exec(text)) {
    const [, slashes = "", quote = ""] = match;
    const block = quotes.blockAt(match.index);
    const start = block?.start ?? opening.lastIndex;
    if (isPlaceholder(text, start, slashes.length) || quotes.closesLayer(start)) continue;
    if (block !== null) {
      if (piped.has(block.next)) yield { name: "command_password", start, end: block.end };
      continue;
    }
    // A second quote right after the first one is only doubled in PowerShell.
    const isDoubled = text.startsWith(quote, start);
    for (const read of [quotes.endInPowerShell, quotes.endOf, quotes.endOfMixed]) {
      if (isDoubled && read === quotes.endOf) continue;
      const end = read(start, quote, slashes.length);
      if (end <= start || !startsAt(text, CLOSING_QUOTE, end)) continue;
      // `"“value\" | …"` in JSON, where the value starts after the second quote.
      if (/"[“”„]/.test(text.slice(start - 1, start + 1)) && text.charAt(end - 1) === "\\")
        continue;
      const piping = CLOSING_QUOTE.lastIndex;
      if (!piped.has(piping)) continue;
      // Between two straight ones, the readings above tell more.
      const isStraight = /["']/.test(quote) && /["']$/.test(text.slice(end, piping));
      if (read === quotes.endOfMixed && isStraight) continue;
      yield { name: "command_password", start, end };
      // This one can also start at a quote that ends another value, before the one that counts.
      if (read !== quotes.endOfMixed && !isDoubtful) opening.lastIndex = piping;
      break;
    }
  }
}

/** A value that goes to the command from before it, as in `"value" | ConvertTo-SecureString`. */
const pipedValues: SecretFinder = {
  needed: /ConvertTo-SecureString|env:/i,
  *find(text, quotes) {
    if (!text.includes("|")) return;
    const piped = new Set<number>();
    const valuesAt = commandReader(text, quotes, SET_ITEM);
    const beforePipe = gapReader(text, BEFORE_PIPE, false);
    // A quote and a `#` can also be a part of the value, so these only count without a sure one.
    const doubtful = new Set<number>();
    const beforeComment = gapReader(text, BEFORE_PIPE, true);
    const afterPipe = gapReader(text, AFTER_PIPE, true);
    for (const { 0: closing, index } of text.matchAll(/\\{0,7}["'`“”„‘’‚‛»›]@?/g)) {
      const end = index + closing.length;
      const isSure = text.charAt(beforePipe(end)) === "|";
      const pipe = isSure ? beforePipe(end) : beforeComment(end);
      if (text.charAt(pipe) !== "|") continue;
      const first = afterPipe(pipe + 1);
      // `& "ConvertTo-SecureString"`
      PIPED_COMMAND.lastIndex = /[&.]/.test(text.charAt(first)) ? afterPipe(first + 1) : first;
      const command = PIPED_COMMAND.exec(text);
      if (command === null || command.index > quotes.endAround(index)) continue;
      const isSecret = command[1] === undefined || valuesAt(PIPED_COMMAND.lastIndex) !== null;
      if (isSecret) (isSure ? piped : doubtful).add(end);
    }
    const sure = [...pipedSpans(text, quotes, piped)];
    yield* sure;
    let next = 0;
    for (const span of pipedSpans(text, quotes, doubtful, true)) {
      while ((sure[next]?.end ?? text.length) <= span.start) next += 1;
      if ((sure[next]?.start ?? text.length) >= span.end) yield span;
    }
  },
};

const ENVIRONMENT_WORD: Bare = {
  starts: /(?![%(]|[;|&]{1,2}(?:\s|$))\S/y,
  needsDigit: false,
};
const NO_BARE_VALUE = /(?!)/y;
const LIKE_A_PASSWORD: Bare = { starts: /\S/y, needsDigit: true };

const SET_ITEM: Command = {
  name: "environment_secret",
  pattern:
    /(?:(?<!\w)|(?<=\\[nrt]))(?:(?:set|new)-item|set-content)(?:\\{0,7}["'“”„‘’‚‛])?(?=[\s\\^`])/gi,
  bare: ENVIRONMENT_WORD,
  target: new RegExp(`${QUOTE_OF_NAME}env:[\\\\/]{0,16}${VARIABLE}${QUOTE_OF_NAME}(?!\\w)`, "iy"),
};
const VERACRYPT = /veracrypt/i;
const VOLUME_PASSWORD = `(?:/p|/password|-p|--password)(?:(?:=|${CONTINUED}){1,12}|(?=\\\\{0,7}["']))`;
const CURL_OPTION = `(?:-[a-z]{0,6}u|--(?:proxy-)?user)(?:=|${CONTINUED}){0,12}`;
/** A variable can tell the user. The colon of one such as `$env:NAME` is a part of its name. */
const SCOPE = "\\{?(?:env|global|local|private|script|using):";
const USER_VARIABLE = `\\$${SCOPE}|\\$(?!${SCOPE})`;
const CURL_USER =
  `(?:\\\\{0,7}["'](?:[^\\s:"'$]|${USER_VARIABLE}){1,128}["']|(\\\\{0,7})(["'\`“”„‘’‚‛«»‹])(?![\\s,;)}\\]])` +
  // Another quote is a part of the user, and so is the same one when it is escaped.
  `(?:[^:"'\`“”„‘’‚‛«»\\\\$\\r\\n]|${USER_VARIABLE}|(?!\\\\{0,7}\\2)["'\`“”„‘’‚‛«»\\\\]|(?=\\2)'\\\\{1,8}''(?=\\w)|\\\\{1,7}\\2(?=\\w)){0,128}` +
  `|(?:[^\\s:"'$]|${USER_VARIABLE}|(?<=\\w)'(?=\\w)){0,128}):`;
/** Without these quotes, because this one is tried at each option after the command. */
const SIMPLE_USER =
  `(?:["'][^\\s:"'$<[{]{1,128}["']|(\\\\{0,7})(["'\`“”„‘’‚‛«»‹])(?![\\s,;)}\\]])[^:"'$<[{\\r\\n]{0,128}` +
  `|[^\\s:"'$<[{]{0,128}):`;

// T6, BY-10. Each repetition is bounded or stops at a character that starts the next match, so these
// also read the text once. A value that starts with `$`, `<`, `[`, or `{` is a placeholder.
const COMMANDS: ReadonlyArray<SecretFinder> = [
  powerShellBlocks,
  commandValues(/SecureString/i, {
    name: "command_password",
    pattern: /(?:(?<!\w)|(?<=\\[nrt]))ConvertTo-SecureString(?:\\{0,7}["'“”„‘’‚‛])?(?=[\s\\^`])/gi,
    bare: LIKE_A_PASSWORD,
  }),
  pipedValues,
  commandValues(new RegExp(`setx|setenv|set${CONTINUED}{1,8}-`, "i"), {
    name: "environment_secret",
    bare: ENVIRONMENT_WORD,
    pattern: new RegExp(
      `${WORD_START}(?:setx(?:\\.exe)?(?:${NAME_QUOTE})?${CONTINUED}{1,8}(?:[/-][a-z]${CONTINUED}{1,8}(?:[^\\s/"'\`]{1,60}${CONTINUED}{1,8})??){0,4}` +
        `|setenv${CONTINUED}{1,8}|set${CONTINUED}{1,8}(?:-{1,2}[a-z]{1,10}${CONTINUED}{1,8}){1,3})` +
        `${QUOTE_OF_NAME}${VARIABLE}${QUOTE_OF_NAME}(?=[\\s\\\\^\`])`,
      "gi",
    ),
  }),
  commandValues(/-item|-content/i, SET_ITEM),
  // An option can also have a word of its own after it, so a value with no quotes needs a digit.
  argument(
    "command_password",
    SOME_NAME,
    new RegExp(
      `(?:(?<![\\w-])|(?<=\\\\[nrt]))--?[\\w-]{0,40}?${NAMED}` +
        // `"--password", "`, `'--password' '`.
        `(?:${CONTINUED}{1,8}|=(?=\\\\{0,7}["'“”„‘’‚‛])|\\\\{0,7}["']${BLANK}{0,8}(?:,${GAP}{0,40}|(?<=${BLANK}))(?=\\\\{0,7}["'](?!-)))`,
      "gi",
    ),
    LIKE_A_PASSWORD,
  ),
  // With a comma after it, the name of such an option often comes before a text that explains it.
  argument(
    "command_password",
    new RegExp(KEY_NAME, "i"),
    new RegExp(
      `(?:(?<![\\w-])|(?<=\\\\[nrt]))--?[\\w-]{0,40}?${KEY_NAME}(?:${CONTINUED}{1,8}|=(?=\\\\{0,7}["'“”„‘’‚‛]))`,
      "gi",
    ),
    LIKE_A_PASSWORD,
  ),
  // `$env:API_KEY = "`, `${env:API_KEY} = "`, `os.environ["API_KEY"] = "`, `env.API_KEY || "`.
  argument(
    "environment_secret",
    /env/i,
    new RegExp(
      `(?:env[:.]${VARIABLE}\\}?|env(?:iron)?\\[${GAP}{0,16}\\\\{0,7}["']${VARIABLE}\\\\{0,7}["']${GAP}{0,16}\\])${BLANK}{0,8}(?:[:?+]?=(?!=)|(?:\\|\\||\\?\\?)=?)${BLANK}{0,8}`,
      "gi",
    ),
    NO_BARE_VALUE,
    SHORTEST_VALUE,
  ),
  // `"name": "SENHA", "value": "`. Another name, such as `requirePassword`, can be a setting.
  argument(
    "environment_secret",
    /value/,
    new RegExp(
      `(?<=["'\`\\s:])(?:${CAPITALS}` +
        `|[Ss]enha|[Pp]assword|[Pp]assphrase|[Aa]pi[_-]?[Kk]ey)${QUOTE_OF_NAME}${BLANK}{0,8}(?:,${GAP}{0,40}|${GAP}{1,40})` +
        `${QUOTE_OF_NAME}value${QUOTE_OF_NAME}${BLANK}{0,8}[:=]${BLANK}{0,8}`,
      "g",
    ),
    /(?:(?!\\{1,7}["'`])[^\r\n"'`,}]){8,}/y,
  ),
  // In the shell of Windows the value goes up to the end of the line or of the quotes around it.
  argument(
    "environment_secret",
    /set/i,
    new RegExp(
      `${WORD_START}set${BLANK}{1,8}(?:(\\\\{0,7})(["'\`]))?${VARIABLE}${BLANK}{0,8}=${BLANK}{0,8}`,
      "gi",
    ),
    /(?!%)(?:(?!\\{0,7}["'`](?!\w))[^\r\n&|]){8,}/y,
  ),
  // `"SENHA=`, as in `docker run -e "SENHA=`.
  argument(
    "environment_secret",
    /=/,
    new RegExp(`(?<![\\w\\\\])(\\\\{0,7})(["'\`])[\\w-]{0,40}?${NAMED}=(?!\\\\{0,7}["'\`])`, "gi"),
    NO_BARE_VALUE,
  ),
  // In small letters, `"token=` is also common in code.
  argument(
    "environment_secret",
    /=/,
    new RegExp(`(?<![\\w\\\\])(\\\\{0,7})(["'\`])${CAPITALS}=(?!\\\\{0,7}["'\`])`, "g"),
    NO_BARE_VALUE,
  ),
  // `-pass pass:` and `/pass:`.
  argument("command_password", /pass:/, /(?<=[ \t][/-]?)pass:/g, LIKE_A_PASSWORD),
  // `-passout "pass:`.
  argument(
    "command_password",
    /pass:/,
    new RegExp(`-pass(?:in|out)?${CONTINUED}{1,8}(\\\\{0,7})(["'])pass:`, "g"),
    NO_BARE_VALUE,
  ),
  // The first one that looks like the option also counts, in case the arguments cannot be told.
  argument(
    "volume_password",
    VERACRYPT,
    new RegExp(
      `${WORD_START}veracrypt(?:\\.exe)?(?:${NAME_QUOTE})?${ARGUMENTS}${VOLUME_PASSWORD}`,
      "gi",
    ),
    WORD,
    1,
    true,
  ),
  optionValues("volume_password", VERACRYPT, "veracrypt", VOLUME_PASSWORD),
  argument(
    "command_password",
    /curl/i,
    new RegExp(
      `${WORD_START}curl(?:\\.exe)?(?:${NAME_QUOTE})?${ARGUMENTS}${CURL_OPTION}${SIMPLE_USER}`,
      "gi",
    ),
    WORD,
    1,
    true,
  ),
  optionValues("command_password", /curl/i, "curl", CURL_OPTION + CURL_USER),
];

const AFTER_WORDS = `${WORDS}[*_]{0,2}${SPACES}{0,8}[:：][*_]{0,2}${SPACES}{0,8}`;
const EMPHASIS = `(?:[*_]{1,2}${SPACES}{0,8}[:：][*_]{0,2}|${SPACES}{0,8}(?::[*_]{1,2}|：))${SPACES}{0,8}`;
/** A word without quotes after a name, in the ways of `given` that `assignments` does not read. */
const announcedWord = (names: string, flags: string): SecretFinder =>
  argument(
    "assigned_secret",
    // Without `i`, the names are the ones in capitals.
    flags === "g" ? ENVIRONMENT_KEYWORD : SOME_SECRET,
    new RegExp(`(?:${names})(?!\\\\{0,7}["'\`“”„‘’‚‛«»‹])`, flags),
    LIKE_A_PASSWORD,
  );
/** `2026-12-28`, `28/12/2026,`, `2026-12-28T19:00:00Z`. */
const DATE =
  /^\d{1,4}([/.-])\d{1,2}\1\d{1,4}(?:T\d{2}:\d{2}[\d:.]{0,14}(?:Z|[+-]\d{2}:?\d{2})?)?[,;.)]{0,3}/;
/** After more words than the name, what is only a date or an address is not the secret. */
const announcedWordAfterMore = (names: string, flags: string): SecretFinder => {
  const words = announcedWord(names + AFTER_WORDS, flags);
  return {
    ...words,
    *find(text, quotes) {
      for (const span of words.find(text, quotes)) {
        const start = text.slice(span.start, Math.min(span.end, span.start + 60));
        const date = DATE.exec(start)?.[0];
        const end = span.start + (date?.length ?? 0);
        const isDate =
          date !== undefined && (end === span.end || isLineEndInString(text, quotes, end));
        if (!isDate && !/^https?:\/\/[\w[]/i.test(start)) yield span;
      }
    },
  };
};

const T6_FINDERS: ReadonlyArray<SecretFinder> = [
  // `**Senha:** `, `**API_KEY_PROD:** `.
  announcedWord(`(?:${NAMED}|${KEY_NAME})${EMPHASIS}`, "gi"),
  announcedWord(`${WORD_START}${CAPITALS}${EMPHASIS}`, "g"),
  // `senha do cofre: `, `API_KEY do projeto: `.
  announcedWordAfterMore(NAMED, "gi"),
  announcedWordAfterMore(WORD_START + CAPITALS, "g"),
  yamlBlocks,
  quotedValues(new RegExp(`${NAMED}|${SETTER}`, "i"), ANNOUNCED),
  quotedValues(ENVIRONMENT_KEYWORD, ANNOUNCED_VARIABLE),
  ...COMMANDS,
  // The semicolon after the value tells that its spaces are part of it.
  argument(
    "connection_password",
    /pwd=/i,
    /;[ \t]{0,8}pwd=/gi,
    /[^;\r\n"'`]{4,}(?=;)|(?:(?!\\{1,7}["'`])[^;\s"'`]){4,}/y,
  ),
  argument(
    "connection_password",
    /password=/i,
    /(?:^|;)[ \t]{0,8}password=/gim,
    /[^;\s"'`()]+[ \t][^;\r\n"'`()]{3,}(?=;)/y,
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
    /glpat-[\w-]{20,}(?:\.[\w-]+)*|(?:(?<![A-Za-z0-9])|(?<=\\[nrt]))hf_[A-Za-z0-9]{30,}|do[opr]_v1_[0-9a-f]{64}|gsk_[A-Za-z0-9]{30,}|(?:(?<![A-Za-z0-9])|(?<=\\[nrt]))xai-[A-Za-z0-9]{40,}|sbp_[0-9a-f]{40}|(?:(?<!\w)|(?<=\\[nrt]))ya29\.[\w-]{20,}|(?:(?<![\w/])|(?<=\\[nrt]))1\/\/0[\w-]{30,}|GOCSPX-[\w-]{20,}|ASIA[0-9A-Z]{16}(?![0-9A-Za-z])|(?:(?<!\w)|(?<=\\[nrt]))SG\.[\w-]{16,}\.[\w-]{32,}|(?<=(?<!\d)\d{8,10}):AA[\w-]{32,33}(?![\w-])/g,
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
    ["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "sk-", "secret_", "ntn_", "AKIA"],
  ),
  byPattern("hermes_grant", /hag_[A-Za-z0-9_-]{16,}/g, ["hag_"]),
  // A key that was cut before its END line is removed up to the end of the text.
  byPattern(
    "pem_private_key",
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    ["PRIVATE KEY"],
  ),
  // The lookahead settles on one start for each run of characters, so no run is read again.
  byPattern(
    "json_web_token",
    /(?<![\w-])(?=([\w-]*?)(?:(?<![A-Za-z])eyJ|eyJ(?=hbGci|0eXAi|raWQi))[\w-]{8})\1eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g,
    ["eyJ"],
  ),
  byPattern("slack_token", /xox[abposr]-[A-Za-z0-9-]{10,}/g, ["xox"]),
  byPattern("google_api_key", /AIza[A-Za-z0-9_-]{35}/g, ["AIza"]),
  byPattern("stripe_key", /(?:sk|rk)_(?:live|test)_(?=[A-Za-z]*\d)[A-Za-z0-9]{16,}/g, [
    "_live_",
    "_test_",
  ]),
  byPattern("npm_token", /npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])/g, ["npm_"]),
  // Only the last character of the scheme: scanning all of it is quadratic on long text.
  byPattern(
    "url_credentials",
    /([a-z0-9+.-]:\/\/[^\s/:@"'<>]+:)(?!\$|<|\[)[^\s/@"'<>]{3,}(?=@)/gi,
    ["://"],
  ),
  byPattern(
    "authorization_header",
    /(Authorization\\{0,7}["']?[ \t]*[:=][ \t]*\\{0,7}["']?(?:Basic|Bearer|Token)[ \t]+)[A-Za-z0-9._~+/=-]{8,}/gi,
    /authorization/i,
  ),
  byPattern("bearer_token", /(Bearer\s+)[A-Za-z0-9._~+/=-]{20,}/g, ["Bearer"]),
  ...T6_FINDERS,
  cookieHeaders,
  assignments,
];

const isNeeded = ({ needed }: SecretFinder, text: string): boolean =>
  needed instanceof RegExp ? needed.test(text) : needed.some((part) => text.includes(part));

/** What one of `finders` needs, in one pattern that also accepts any mix of upper and lower case. */
const anyNeeded = (finders: ReadonlyArray<SecretFinder>): RegExp => {
  const sources = finders.flatMap(({ needed }) =>
    needed instanceof RegExp
      ? [needed.source]
      : needed.map((part) => part.replaceAll(/[\\^$.*+?()[\]{}|/]/g, "\\$&")),
  );
  return new RegExp([...new Set(sources)].join("|"), "i");
};
const ANY_NEEDED = anyNeeded(FINDERS);

/** What an editor of texts puts in the place of a hyphen. PowerShell takes them all. */
const DASH = /[–—―](?=[a-z])/gi;

const COMMAND_FINDERS = new Set(COMMANDS);

/**
 * What one finder hides never hides the name or the command that another one looks for, because
 * each one reads all of the text. A hyphen has the same length, so the positions are the same.
 */
function* spansIn(text: string, finders: ReadonlyArray<SecretFinder>): Iterable<SecretSpan> {
  const quotes = quotesOf(text);
  const typed = text.replaceAll(DASH, "-");
  const typedQuotes = typed === text ? quotes : quotesOf(typed);
  for (const finder of finders) {
    const isCommand = COMMAND_FINDERS.has(finder);
    const reading = isCommand ? typed : text;
    if (!isNeeded(finder, reading)) continue;
    for (const { name, start, end } of finder.find(reading, isCommand ? typedQuotes : quotes)) {
      let [from, to] = [start, end];
      while (!quotes.isWhole(from)) from -= 1;
      while (!quotes.isWhole(to)) to += 1;
      yield { name, start: from, end: to };
    }
  }
}

export interface RedactionCounter {
  count: number;
}

/** Detects known patterns: it lowers the risk but does not prove that no secret remains. */
export function redact(text: string, counter?: RedactionCounter): string {
  const source = String(text);
  if (!ANY_NEEDED.test(source)) return source;
  const spans = [...spansIn(source, FINDERS)];
  if (spans.length === 0) return source;
  spans.sort((one, other) => one.start - other.start || other.end - one.end);
  let result = "";
  let from = 0;
  let whole = -1;
  const nextLineEnd = forward(source, /[\r\n]|\\n/g);
  for (const { start, end: last } of spans) {
    // What begins inside a value that surely ends at its quote ends with it.
    const end = start <= whole ? Math.min(last, whole) : last;
    if (end <= start) continue;
    const isSure =
      startsAt(source, NEXT_FIELD, end) ||
      (nextLineEnd(start) >= end && startsAt(source, CLOSING, end));
    if (start >= whole && isSure) whole = end;
    // What announces a secret can also be a part of the one before it.
    if (start >= from) {
      result += source.slice(from, start) + MARK;
      if (counter) counter.count += 1;
    }
    from = Math.max(from, end);
  }
  result += source.slice(from);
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
  byPattern("pem_private_key_fragment", /-----END [A-Z ]*PRIVATE KEY-----/g, ["PRIVATE KEY"]),
];
// Characters that show nothing on screen and can split a secret so that no pattern matches it.
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

/** Names of the patterns that still match, never what they matched. */
export function findResidualSecrets(text: string): ReadonlyArray<string> {
  const names = new Set<string>();
  // Without the invisible characters two words can join, so the text is also read as it is.
  for (const reading of new Set([text.replace(INVISIBLE, ""), text])) {
    // The last detector needs the same as one of the finders.
    if (!ANY_NEEDED.test(reading)) continue;
    for (const { name } of spansIn(reading, DETECTORS)) names.add(name);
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
