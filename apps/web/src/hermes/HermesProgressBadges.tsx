import { T, useGT, useMessages, Var } from "gt-react";

import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";

import { shownCompletion, shownPercent } from "./hermesForm";
import { FORMAL_STATE_LABELS } from "./hermesLabels";
import type { HermesOutput } from "./hermesRpc";

type Progress = HermesOutput<"roadmapGet">["progress"];

/**
 * Shows the server's figures side by side: work executed, work completed by weight, and the formal
 * state. None is derived from another here, because 100% of the first two is not the third.
 */
export function HermesProgressBadges({
  progress,
  compact = false,
}: {
  readonly progress: Progress;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const formallyComplete = progress.complete && progress.formalState === "complete";
  const execution = shownPercent(progress.execution);
  const completion = shownCompletion(progress);
  const looksComplete = (execution === 100 || completion === 100) && !progress.complete;

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
        <div className="flex items-center gap-2">
          <span className="text-muted-foreground">
            <T>Execution</T>
          </span>
          <div
            role="progressbar"
            aria-label={gt`Execution`}
            aria-valuenow={execution}
            aria-valuemin={0}
            aria-valuemax={100}
            className="h-1.5 w-24 overflow-hidden rounded-full bg-muted"
          >
            <div className="h-full rounded-full bg-info" style={{ width: `${execution}%` }} />
          </div>
          <span data-testid="hermes-execution-value" className="font-medium tabular-nums">
            {execution}%
          </span>
        </div>
        <div className="flex items-center gap-2 border-border border-l pl-4">
          <span className="text-muted-foreground">
            <T>Weighted completion</T>
          </span>
          <span data-testid="hermes-completion-value" className="font-medium tabular-nums">
            {completion}%
          </span>
        </div>
        <Badge
          data-testid="hermes-formal-state"
          variant={
            formallyComplete
              ? "success"
              : progress.formalState === "rejected"
                ? "error"
                : progress.formalState === "awaiting_approval"
                  ? "warning"
                  : "outline"
          }
        >
          {progress.formalState === "complete" && !progress.complete ? (
            <T>Formal completion not confirmed</T>
          ) : (
            m(FORMAL_STATE_LABELS[progress.formalState])
          )}
        </Badge>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-muted-foreground text-xs">
        <span>
          <T>
            Lowest-level activities complete: <Var>{progress.done}</Var> of{" "}
            <Var>{progress.count}</Var>
          </T>
        </span>
        {progress.blocked > 0 ? (
          <Badge variant="error" size="sm">
            {gt`Blocked: ${{ count: progress.blocked }}`}
          </Badge>
        ) : null}
        {progress.cancelled > 0 ? (
          <Badge variant="outline" size="sm">
            {gt`Cancelled: ${{ count: progress.cancelled }}`}
          </Badge>
        ) : null}
        {progress.unknown > 0 ? (
          <Badge variant="warning" size="sm">
            {gt`Unknown progress: ${{ count: progress.unknown }}`}
          </Badge>
        ) : null}
      </div>
      {looksComplete ? (
        <Alert
          role="note"
          variant="warning"
          size={compact ? "compact" : "default"}
          data-testid="hermes-formal-distinction-notice"
        >
          <AlertTitle>
            <T>100% is not formal completion</T>
          </AlertTitle>
          <AlertDescription>
            <T>
              Reaching 100% of execution or of weighted completion does not mean formal completion
              while a required review, approval, or criterion is still pending.
            </T>
          </AlertDescription>
        </Alert>
      ) : null}
    </div>
  );
}
