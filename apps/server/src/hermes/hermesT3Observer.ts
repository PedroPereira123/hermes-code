import type {
  ChildRunObservation,
  HandoffObservation,
  LinkObservation,
  T3Observations,
} from "@t3tools/hermes-core/reconciliation";
import type { T3Link } from "@t3tools/hermes-core/types";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** T3 could not answer. It names the error only, because a message may repeat what was read. */
export class HermesT3ReadError extends Schema.TaggedError<HermesT3ReadError>()(
  "HermesT3ReadError",
  { tag: Schema.String },
) {}

/** What T3 knows about the command that carried a briefing. */
export type BriefingReceipt = "accepted" | "not_found" | "unavailable";

/** The only way Hermes looks at T3. It reads, and it never fails: it says what it could not see. */
export interface ObserveT3 {
  readonly observe: (links: ReadonlyArray<T3Link>) => Effect.Effect<T3Observations>;
  readonly briefingReceipt: (dispatchKey: string) => Effect.Effect<BriefingReceipt>;
}

/** No link has an answer here, so each one becomes unavailable and none becomes an orphan. */
export const NOTHING_SEEN: T3Observations = { links: [], childRuns: [], handoffs: [] };

interface ThreadFacts {
  readonly deleted: boolean;
  readonly status: string;
  /** Set once the thread went to another one, possibly on another machine. */
  readonly departedTo?: { readonly handoffId: string; readonly threadId: string } | undefined;
}

interface RunFacts {
  readonly id: string;
  readonly status: string;
  readonly requestedAt: string;
  /** Set when the run took over the context of another provider. */
  readonly handoffId: string | null;
}

/**
 * What the caller that knows T3 has to answer. Hermes names no orchestration module, and none of
 * these answers has a place for a message.
 */
interface T3Reader {
  readonly environmentId: Effect.Effect<string, HermesT3ReadError>;
  /** `null` when T3 has no such thread. */
  readonly thread: (threadId: string) => Effect.Effect<ThreadFacts | null, HermesT3ReadError>;
  readonly runs: (threadId: string) => Effect.Effect<ReadonlyArray<RunFacts>, HermesT3ReadError>;
  readonly childThreadIds: (
    threadId: string,
  ) => Effect.Effect<ReadonlyArray<string>, HermesT3ReadError>;
  readonly pathExists: (path: string) => Effect.Effect<boolean, HermesT3ReadError>;
  /** `null` when T3 never decided on this command. */
  readonly receipt: (
    commandId: string,
  ) => Effect.Effect<"accepted" | "rejected" | null, HermesT3ReadError>;
}

type Answer = Omit<LinkObservation, "linkId">;
const UNREACHABLE: Answer = { presence: "unreachable" };
const ABSENT: Answer = { presence: "absent" };

const LOCAL_PATH = /^(?:[A-Za-z]:[\\/]|\/(?!\/))/;
const DRIVE = /^[A-Za-z]:[\\/]/;
/** T3 rejects the same briefing only a few times, so this ends a loop that nothing else would. */
const MAX_ATTEMPTS = 100;

/** Every link that this server holds the answer about, and `unreachable` for all the others. */
export const makeObserveT3 = (reader: T3Reader): ObserveT3 => {
  const threadAnswer = (facts: ThreadFacts | null): Answer =>
    facts === null ? ABSENT : { presence: "present", deleted: facts.deleted, status: facts.status };

  const runAnswer = Effect.fn("HermesT3Observer.runAnswer")(function* (
    threadId: string,
    runId: string,
  ) {
    const thread = yield* reader.thread(threadId);
    if (thread === null || thread.deleted) return ABSENT;
    const run = (yield* reader.runs(threadId)).find(({ id }) => id === runId);
    return run === undefined ? ABSENT : { presence: "present" as const, status: run.status };
  });

  /** A child run is known by its own identifier, or by the thread that T3 opened for it. */
  const childAnswer = Effect.fn("HermesT3Observer.childAnswer")(function* (
    parentThreadId: string,
    externalId: string,
  ) {
    const children = yield* reader.childThreadIds(parentThreadId);
    if (children.includes(externalId)) return threadAnswer(yield* reader.thread(externalId));
    for (const threadId of children) {
      const answer = yield* runAnswer(threadId, externalId);
      if (answer.presence === "present") return answer;
    }
    return ABSENT;
  });

  const worktreeAnswer = Effect.fn("HermesT3Observer.worktreeAnswer")(function* (path: string) {
    // A network path would make this server sign in to a machine that the client chose.
    if (!LOCAL_PATH.test(path)) return UNREACHABLE;
    if (yield* reader.pathExists(path)) return { presence: "present" as const, status: "exists" };
    // A drive that is not there says nothing about the folders on it.
    const drive = DRIVE.exec(path)?.[0];
    return drive !== undefined && !(yield* reader.pathExists(drive)) ? UNREACHABLE : ABSENT;
  });

  const answerFor = (link: T3Link): Effect.Effect<Answer, HermesT3ReadError> => {
    const { targetKind, externalId, parentThreadId, worktreePath } = link;
    if (targetKind === "worktree") return worktreeAnswer(worktreePath ?? externalId);
    if (targetKind === "thread") return Effect.map(reader.thread(externalId), threadAnswer);
    // T3 finds a run only through its thread, so without one nobody can say that it is gone.
    if (parentThreadId === undefined) return Effect.succeed(UNREACHABLE);
    return targetKind === "run"
      ? runAnswer(parentThreadId, externalId)
      : childAnswer(parentThreadId, externalId);
  };

  const childRunsOf = Effect.fn("HermesT3Observer.childRunsOf")(function* (
    environment: string,
    parentThreadId: string,
  ) {
    const found: Array<ChildRunObservation> = [];
    for (const threadId of yield* reader.childThreadIds(parentThreadId)) {
      const child = yield* reader.thread(threadId);
      if (child === null || child.deleted) continue;
      for (const { id: runId, status } of yield* reader.runs(threadId)) {
        found.push({ environment, threadId, runId, parentThreadId, status });
      }
    }
    return found;
  });

  const handoffsOf = Effect.fn("HermesT3Observer.handoffsOf")(function* (
    environment: string,
    fromThreadId: string,
  ) {
    const thread = yield* reader.thread(fromThreadId);
    if (thread === null || thread.deleted) return [];
    const found: Array<HandoffObservation> = [];
    if (thread.departedTo !== undefined) {
      const { handoffId, threadId } = thread.departedTo;
      found.push({ environment, handoffId, fromThreadId, toThreadId: threadId });
    }
    for (const { handoffId, requestedAt } of yield* reader.runs(fromThreadId)) {
      if (handoffId === null) continue;
      // The conversation stays where it is, and another provider goes on with it.
      found.push({
        environment,
        handoffId,
        fromThreadId,
        toThreadId: fromThreadId,
        at: requestedAt,
      });
    }
    return found;
  });

  const observe = Effect.fn("HermesT3Observer.observe")(function* (links: ReadonlyArray<T3Link>) {
    const environment = yield* reader.environmentId;
    const here = links.filter((link) => link.environment === environment);
    const answers = yield* Effect.forEach(here, (link) =>
      answerFor(link).pipe(
        Effect.catchCause(() => Effect.succeed(UNREACHABLE)),
        Effect.map((answer): LinkObservation => ({ ...answer, linkId: link.id })),
      ),
    );
    const threads = here.flatMap(({ targetKind, externalId, parentThreadId }) => {
      if (targetKind === "thread") return [externalId];
      return targetKind === "run" && parentThreadId !== undefined ? [parentThreadId] : [];
    });
    // What cannot be read now is found by the next reconciliation, so it is not reported as gone.
    const childRuns = yield* Effect.forEach([...new Set(threads)], (threadId) =>
      childRunsOf(environment, threadId).pipe(Effect.catchCause(() => Effect.succeed([]))),
    );
    const handoffs = yield* Effect.forEach([...new Set(threads)], (threadId) =>
      handoffsOf(environment, threadId).pipe(Effect.catchCause(() => Effect.succeed([]))),
    );
    return { links: answers, childRuns: childRuns.flat(), handoffs: handoffs.flat() };
  });

  /** A rejected command keeps its receipt, and the send went on with the next one, as here. */
  const receiptOf = (
    dispatchKey: string,
    attempt: number,
  ): Effect.Effect<BriefingReceipt, HermesT3ReadError> =>
    attempt > MAX_ATTEMPTS
      ? Effect.succeed("unavailable")
      : Effect.flatMap(reader.receipt(`hermes-briefing:${dispatchKey}:${attempt}`), (status) => {
          if (status === "rejected") return receiptOf(dispatchKey, attempt + 1);
          return Effect.succeed(status ?? "not_found");
        });

  return {
    observe: (links) => observe(links).pipe(Effect.catchCause(() => Effect.succeed(NOTHING_SEEN))),
    briefingReceipt: (dispatchKey) =>
      receiptOf(dispatchKey, 1).pipe(
        Effect.catchCause(() => Effect.succeed<BriefingReceipt>("unavailable")),
      ),
  };
};
