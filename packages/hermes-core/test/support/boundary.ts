const BANNED_PACKAGES =
  /^(?:react|react-[^/]+|effect|@effect\/[^/]+|better-sqlite3|@t3tools\/(?:provider|secret)-[^/]+)(?:\/|$)/;
const BANNED_BUILTINS =
  /^(?:node:.+|(?:assert|async_hooks|buffer|child_process|cluster|crypto|dgram|diagnostics_channel|dns|events|fs|http|http2|https|inspector|module|net|os|path|perf_hooks|process|querystring|readline|sqlite|stream|string_decoder|timers|tls|tty|url|util|v8|vm|worker_threads|zlib)(?:\/.*)?)$/;
const BANNED_PATHS = /(?:^|\/)apps\/server(?:\/|$)/;

const SPECIFIER = /(?<![.\w"'`])(?:from|import|require)\s*\(?\s*(["'`])([^"'`]+)\1/g;

const AMBIENT_EFFECTS = [
  /\bnew Date\(\s*\)/,
  /\bDate\.now\b/,
  /\bMath\.random\b/,
  /\bperformance\.now\b/,
  /\bcrypto\./,
  /\b(?:globalThis|process|window|document|localStorage)\./,
  /\b(?:fetch|setTimeout|setInterval|setImmediate|queueMicrotask)\s*\(/,
  /\bconsole\./,
];

const isBanned = (specifier: string): boolean =>
  BANNED_PACKAGES.test(specifier) ||
  BANNED_BUILTINS.test(specifier) ||
  BANNED_PATHS.test(specifier.replaceAll("\\", "/"));

export const importsOf = (source: string): Array<string> =>
  [...source.matchAll(SPECIFIER)].map((match) => match[2] ?? "");

export const prohibitedImports = (source: string): Array<string> =>
  importsOf(source).filter(isBanned);

/** Clocks, randomness, timers, and globals that the core must receive through its ports. */
export const ambientEffects = (source: string): Array<string> =>
  AMBIENT_EFFECTS.flatMap((pattern) => pattern.exec(source)?.[0] ?? []);
