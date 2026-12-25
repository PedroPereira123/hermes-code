export const MIN_MINUTES = 1;
export const MAX_BACKOFF_MS = 3600e3;

export interface SyncFailure {
  code?: string;
  retryAfter?: number | null;
}

const failureOf = (error: unknown): SyncFailure =>
  typeof error === "object" && error !== null ? error : {};

// Most severe first: the worst failure decides the next step.
const SEVERITY = ["auth", "unauthenticated", "permission", "not_found", "rate_limit"];

function severity(error: unknown): number {
  const position = SEVERITY.indexOf(failureOf(error).code ?? "");
  return position < 0 ? SEVERITY.length : position;
}

export interface ProjectFailure {
  p: string;
  error: unknown;
}

/** Syncs every project even when one fails, then throws the worst error with all of them. */
export async function syncAll(
  projects: ReadonlyArray<string>,
  run: (projectId: string) => Promise<unknown>,
): Promise<void> {
  const failures: Array<ProjectFailure> = [];
  for (const p of projects) {
    try {
      await run(p);
    } catch (error) {
      failures.push({ p, error });
    }
  }
  const [worst] = failures.toSorted((a, b) => severity(a.error) - severity(b.error));
  if (worst) throw Object.assign(failureOf(worst.error), { failures });
}

export type AutoSyncStatus = "off" | "waiting" | "running" | "backoff" | "stopped" | "offline";

export interface AutoSyncOptions<Timer> {
  run: () => Promise<unknown>;
  setTimer: (callback: () => Promise<void>, delayMs: number) => Timer;
  clearTimer: (timer: Timer) => void;
  isOnline?: () => boolean;
  onChange?: (status: AutoSyncStatus) => void;
}

export interface AutoSync {
  readonly enabled: boolean;
  readonly status: AutoSyncStatus;
  configure(options: { enabled: boolean; minutes?: number }): void;
  pause(): void;
  runNow(): Promise<void>;
}

// Without a credential or access, retrying would only spend the API limit.
const TERMINAL = ["auth", "permission", "not_found", "unauthenticated"];

/** Off by default. */
export function createAutoSync<Timer>(options: AutoSyncOptions<Timer>): AutoSync {
  const { run, setTimer, clearTimer, isOnline = () => true, onChange } = options;
  let timer: { readonly handle: Timer } | null = null;
  let current: Promise<void> | null = null;
  let enabled = false;
  let interval = 5 * 60000;
  let delay = interval;
  let status: AutoSyncStatus = "off";

  const set = (value: AutoSyncStatus) => {
    status = value;
    onChange?.(value);
  };
  const cancel = () => {
    if (timer !== null) clearTimer(timer.handle);
    timer = null;
  };
  const schedule = () => {
    cancel();
    if (enabled) timer = { handle: setTimer(tick, delay) };
  };

  async function execute(): Promise<void> {
    set("running");
    try {
      await run();
      delay = interval;
      set(enabled ? "waiting" : "off");
    } catch (error) {
      const { code = "", retryAfter } = failureOf(error);
      if (TERMINAL.includes(code)) {
        enabled = false;
        cancel();
        set("stopped");
      } else {
        delay = Math.min(MAX_BACKOFF_MS, Math.max(delay * 2, (retryAfter || 0) * 1000));
        set(enabled ? "backoff" : "off");
      }
      throw error;
    } finally {
      current = null;
    }
  }

  // One run at a time: a call made during another receives the same promise.
  function runNow(): Promise<void> {
    current ??= execute();
    return current;
  }

  async function tick(): Promise<void> {
    timer = null;
    if (!enabled) return;
    if (!isOnline()) {
      set("offline");
      schedule();
      return;
    }
    try {
      await runNow();
    } catch {
      // `execute` already turned the failure into a status and a delay.
    }
    schedule();
  }

  return {
    get enabled() {
      return enabled;
    },
    get status() {
      return status;
    },
    configure({ enabled: next, minutes = 5 }) {
      enabled = next;
      interval = Math.max(MIN_MINUTES, Number(minutes) || 5) * 60000;
      delay = interval;
      set(enabled ? "waiting" : "off");
      schedule();
    },
    pause() {
      enabled = false;
      cancel();
      set("off");
    },
    runNow,
  };
}
