import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class HermesThreadDispatchError extends Schema.TaggedError<HermesThreadDispatchError>()(
  "HermesThreadDispatchError",
  {
    tag: Schema.String,
    detail: Schema.optionalKey(Schema.String),
  },
) {}

const isThreadDispatchError = Schema.is(HermesThreadDispatchError);

/** One briefing on its way to a thread. */
export interface ThreadBriefing {
  readonly threadId: string;
  /** The same for every retry of one send, so T3 can tell a retry from a second message. */
  readonly dispatchKey: string;
  readonly text: string;
}

export type DispatchToThread = (
  briefing: ThreadBriefing,
) => Effect.Effect<void, HermesThreadDispatchError>;

/**
 * The command T3 takes for one user message. Hermes names no orchestration module: the caller that
 * connects the two hands over a dispatch that accepts this shape.
 */
const messageOf = (briefing: ThreadBriefing, attempt: number) =>
  ({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`hermes-briefing:${briefing.dispatchKey}:${attempt}`),
    messageId: MessageId.make(`hermes-briefing:${briefing.dispatchKey}`),
    threadId: ThreadId.make(briefing.threadId),
    text: briefing.text,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
  }) as const;

/** T3 rejects the same briefing only a few times, so this ends a loop that nothing else would. */
export const BRIEFING_MAX_DISPATCH_ATTEMPTS = 100;

const PREVIOUSLY_REJECTED = "OrchestratorCommandPreviouslyRejectedError";

/**
 * Sends a briefing as an ordinary user message. T3 answers a repeated command from its receipt, so
 * a retry never sends the text twice. A rejected command keeps its receipt for good, though, and a
 * retry then moves on to the next identifier, in an order that every later retry follows too.
 */
export const makeThreadDispatch = <E extends { readonly _tag: string }>(
  dispatch: (command: ReturnType<typeof messageOf>) => Effect.Effect<unknown, E>,
): DispatchToThread => {
  const send = (
    briefing: ThreadBriefing,
    attempt: number,
  ): Effect.Effect<void, HermesThreadDispatchError> =>
    // Whoever looks for the receipt stops here too, so it never misses a message that was sent.
    attempt > BRIEFING_MAX_DISPATCH_ATTEMPTS
      ? Effect.fail(new HermesThreadDispatchError({ tag: "MaxDispatchAttemptsExceeded" }))
      : dispatch(messageOf(briefing, attempt)).pipe(
          Effect.asVoid,
          Effect.catchIf(
            (error) => error._tag === PREVIOUSLY_REJECTED,
            () => send(briefing, attempt + 1),
          ),
          Effect.mapError((error) =>
            isThreadDispatchError(error)
              ? error
              : new HermesThreadDispatchError({ tag: error._tag }),
          ),
        );
  return (briefing) => send(briefing, 1);
};
