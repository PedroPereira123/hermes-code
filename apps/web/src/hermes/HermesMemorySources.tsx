import { HermesValidationError } from "@t3tools/contracts/hermesDomain";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";

import { Alert, AlertDescription } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";

import { formLines, formText } from "./hermesForm";
import {
  HermesConfirm,
  HermesDate,
  HermesFact,
  HermesForm,
  HermesSection,
  HermesTextField,
  type HermesWorkspace,
} from "./HermesFormControls";
import { Muted, type ProjectRead, ReadPending, useProjectRead } from "./HermesGovernanceTabs";
import {
  labelFor,
  SOURCE_AVAILABILITY_LABELS,
  SOURCE_REASON_LABELS,
  SOURCE_STATE_LABELS,
} from "./hermesLabels";
import { classifyHermesError, type HermesOutput } from "./hermesRpc";

type Listing = HermesOutput<"memorySourcesList">;
type Source = Listing["sources"][number]["record"];
type Read = Listing["observations"][number]["record"];
type Item = Read["items"][number];

/** The limits of the server. A scope outside them never leaves the form. */
const MAX_PATHS = 20;
const MAX_PATH_CHARS = 400;

const readMemorySources: ProjectRead<Listing> = (rpc, projectId) =>
  rpc.memorySourcesList({ projectId });

/** An earlier read asked for on top of the latest one, which the list already holds. */
type Earlier =
  | { readonly status: "loading" }
  | { readonly status: "gone" }
  | { readonly status: "failed" }
  | { readonly status: "ready"; readonly read: Read };

const isValidation = Schema.is(HermesValidationError);

/** Keeps the code of a refusal, which the banner of the page does not tell apart. */
const noteRefusal = <A,>(call: Promise<A>, note: (reason: string | undefined) => void) =>
  call.catch((error: unknown) => {
    note(isValidation(error) ? error.reason : undefined);
    throw error;
  });

function Refusal({ reason }: { readonly reason: string | undefined }) {
  if (reason !== "unsafe_source" && reason !== "source_revoked") return null;
  return (
    <Alert variant="error" size="compact">
      <AlertDescription>
        {reason === "unsafe_source" ? (
          <T>
            Hermes does not accept this name or path. A label cannot contain brackets, backticks,
            angle brackets, “://” or “www.”, and a vault or path cannot start with a dot.
          </T>
        ) : (
          <T>This source was revoked. Authorize it again to use it.</T>
        )}
      </AlertDescription>
    </Alert>
  );
}

/** A reason code of the server, in plain words. The code alone when this panel does not know it. */
function Reason({ reason }: { readonly reason: string | undefined }) {
  const m = useMessages();
  if (reason === undefined) return null;
  return (
    <HermesFact label={<T>Reason</T>}>
      {labelFor(SOURCE_REASON_LABELS, reason.split(":", 1)[0] ?? reason, m)}
    </HermesFact>
  );
}

/** One referenced path. What an omitted one still carries is from the last time it was read. */
function ReferenceItem({ record }: { readonly record: Item }) {
  const omitted = record.state === "omitted";
  return (
    <li
      data-testid={`hermes-item-${record.path}`}
      className="flex min-w-0 flex-col gap-1 rounded-lg border border-border p-2"
    >
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <code dir="auto" className="min-w-0 wrap-anywhere">
          {record.path}
        </code>
        <Badge size="sm" variant={omitted ? "warning" : "outline"}>
          {omitted ? (
            <T context="state of a referenced file">Left out</T>
          ) : (
            <T context="state of a referenced file">Observed</T>
          )}
        </Badge>
      </div>
      <dl className="flex flex-col gap-1">
        {omitted ? <Reason reason={record.reason} /> : null}
        <HermesFact label={<T>Names this item stands for</T>}>
          {record.count !== undefined && record.count > 1 ? record.count : null}
        </HermesFact>
        <HermesFact label={omitted ? <T>Last known SHA-256</T> : <T>SHA-256</T>}>
          {record.sha256?.slice(0, 12)}
        </HermesFact>
        <HermesFact label={omitted ? <T>Last seen</T> : <T>Observed on</T>}>
          {record.observedAt === undefined ? null : <HermesDate value={record.observedAt} />}
        </HermesFact>
      </dl>
    </li>
  );
}

function SourceItem({
  workspace,
  record,
  latest,
}: {
  readonly workspace: HermesWorkspace;
  readonly record: Source;
  /** The latest read, when the source was ever read. */
  readonly latest: Read | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const { rpc, roadmap, busy } = workspace;
  const { label } = record;
  const authorized = record.state === "authorized";
  const [earlier, setEarlier] = useState<Earlier | null>(null);
  const [refusal, setRefusal] = useState<string>();
  // Only the answer to the newest request is shown.
  const seqRef = useRef(0);
  const statusRef = useRef<HTMLDivElement>(null);
  const earlierRef = useRef<HTMLButtonElement>(null);
  const shown = earlier === null ? latest : earlier.status === "ready" ? earlier.read : undefined;
  const previous = shown?.previous;

  const showEarlier = async (observation: string) => {
    seqRef.current += 1;
    const seq = seqRef.current;
    // The button that was pressed goes away, so the focus moves to what replaces it.
    statusRef.current?.focus();
    setEarlier({ status: "loading" });
    let next: Earlier;
    try {
      const { observations } = await rpc.memorySourcesList({
        projectId: roadmap.projectId,
        observation,
      });
      const read = observations[0]?.record;
      next = read === undefined ? { status: "gone" } : { status: "ready", read };
    } catch (error) {
      next = { status: classifyHermesError(error).kind === "not_found" ? "gone" : "failed" };
    }
    if (seqRef.current === seq) setEarlier(next);
  };
  const showLatest = () => {
    seqRef.current += 1;
    flushSync(() => setEarlier(null));
    earlierRef.current?.focus();
  };

  return (
    <li
      data-testid={`hermes-source-${record.id}`}
      className="flex min-w-0 flex-col gap-3 rounded-lg border border-border p-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 dir="auto" className="min-w-0 font-medium text-sm wrap-anywhere">
          {label}
        </h3>
        <Badge size="sm" variant="outline">
          {m(SOURCE_STATE_LABELS[record.state])}
        </Badge>
        {authorized ? (
          <Badge size="sm" variant={record.availability === "unavailable" ? "warning" : "outline"}>
            {m(SOURCE_AVAILABILITY_LABELS[record.availability])}
          </Badge>
        ) : null}
      </div>
      <dl className="flex flex-col gap-1">
        <HermesFact label={<T>Vault</T>}>{record.vault}</HermesFact>
        <HermesFact label={<T>Paths</T>}>{record.scope.join("\n")}</HermesFact>
        <HermesFact label={<T>Last check</T>}>
          {record.checkedAt === undefined ? null : <HermesDate value={record.checkedAt} />}
        </HermesFact>
        <Reason reason={record.reason} />
      </dl>
      {authorized ? (
        <>
          <div ref={statusRef} role="status" tabIndex={-1} className="empty:sr-only">
            {earlier === null ? null : earlier.status === "loading" ? (
              <Spinner size="md" tone="muted" />
            ) : earlier.status === "gone" ? (
              <Muted>
                <T>That earlier check is no longer available.</T>
              </Muted>
            ) : earlier.status === "failed" ? (
              <Muted>
                <T>These records could not be loaded.</T>
              </Muted>
            ) : (
              <dl className="flex flex-col gap-1">
                <HermesFact label={<T>Earlier check from</T>}>
                  <HermesDate value={earlier.read.checkedAt} />
                </HermesFact>
                <Reason reason={earlier.read.reason} />
              </dl>
            )}
          </div>
          {shown === undefined || shown.items.length === 0 ? null : (
            <ul aria-label={gt`Referenced files of ${{ label }}`} className="flex flex-col gap-2">
              {shown.items.map((item) => (
                <ReferenceItem key={`${item.path}:${item.reason}`} record={item} />
              ))}
            </ul>
          )}
          <Refusal reason={refusal} />
          <div className="flex flex-wrap items-start gap-2">
            {previous === undefined ? null : (
              <Button
                ref={earlierRef}
                size="sm"
                variant="outline"
                aria-label={gt`Earlier check of ${{ label }}`}
                onClick={() => void showEarlier(previous)}
              >
                <T>Earlier check</T>
              </Button>
            )}
            {earlier === null ? null : (
              <Button
                size="sm"
                variant="outline"
                aria-label={gt`Back to the latest check of ${{ label }}`}
                onClick={showLatest}
              >
                <T>Back to the latest check</T>
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              aria-label={gt`Check ${{ label }} now`}
              disabled={busy}
              onClick={() => {
                setRefusal(undefined);
                void workspace.write("memory-source-observe", (base) =>
                  noteRefusal(rpc.memorySourcesObserve({ ...base, id: record.id }), setRefusal),
                );
              }}
            >
              <T>Check now</T>
            </Button>
            <HermesConfirm
              targetKey={`${roadmap.projectId}:${roadmap.lineageId}:${roadmap.revision}:${record.id}`}
              trigger={<T>Revoke</T>}
              triggerLabel={gt`Revoke ${{ label }}`}
              question={
                <T>
                  Revoke this source? Revoking is final: you need a new authorization to use it
                  again.
                </T>
              }
              confirm={<T>Revoke source</T>}
              busy={busy}
              onConfirm={() =>
                void workspace.write("memory-source-revoke", (base) =>
                  rpc.memorySourcesRevoke({ ...base, id: record.id }),
                )
              }
            />
          </div>
        </>
      ) : (
        <Muted>
          <T>Revoking is final. To use this vault again, authorize it again.</T>
        </Muted>
      )}
    </li>
  );
}

function SourceList({ workspace }: { readonly workspace: HermesWorkspace }) {
  const gt = useGT();
  const { rpc, roadmap } = workspace;
  const { loaded, retry } = useProjectRead(rpc, roadmap.projectId, readMemorySources);
  if (loaded.status !== "ready") return <ReadPending loaded={loaded} onRetry={retry} />;
  const { sources, observations } = loaded.value;
  if (sources.length === 0) {
    return (
      <Muted>
        <T>No memory sources.</T>
      </Muted>
    );
  }
  return (
    <ul aria-label={gt`Memory sources`} className="flex flex-col gap-3">
      {sources.map(({ record }) => (
        <SourceItem
          key={record.id}
          workspace={workspace}
          record={record}
          latest={observations.find((entry) => entry.record.id === record.observation)?.record}
        />
      ))}
    </ul>
  );
}

function AuthorizeForm({ workspace }: { readonly workspace: HermesWorkspace }) {
  const gt = useGT();
  const [badPaths, setBadPaths] = useState(false);
  const [refusal, setRefusal] = useState<string>();
  const { rpc, busy } = workspace;
  return (
    <HermesForm
      label={gt`Authorize a memory source`}
      submit={<T>Authorize source</T>}
      busy={busy}
      onSend={async (form) => {
        const scope = formLines(form, "scope");
        const refused =
          scope.length === 0 ||
          scope.length > MAX_PATHS ||
          scope.some((path) => path.length > MAX_PATH_CHARS || /[\\:]/.test(path));
        setBadPaths(refused);
        setRefusal(undefined);
        if (refused) return false;
        const data = { label: formText(form, "label"), vault: formText(form, "vault"), scope };
        const written = await workspace.write("memory-source-authorize", (base) =>
          noteRefusal(rpc.memorySourcesAuthorize({ ...base, data }), setRefusal),
        );
        return written !== null;
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <HermesTextField label={gt`Label`} name="label" required maxLength={120} />
        <HermesTextField
          label={gt`Vault folder name`}
          name="vault"
          required
          maxLength={200}
          pattern={String.raw`[^\\\/:]+`}
        />
      </div>
      <Muted>
        <T>One relative path per line, from 1 to 20. The whole vault cannot be authorized.</T>
      </Muted>
      <HermesTextField label={gt`Paths to read`} name="scope" multiline required />
      {badPaths ? (
        <Alert variant="error" size="compact">
          <AlertDescription>
            <T>Enter 1 to 20 paths, one per line, with / between folder names and no colons.</T>
          </AlertDescription>
        </Alert>
      ) : null}
      <Refusal reason={refusal} />
    </HermesForm>
  );
}

/** References to files of an outside vault. Their content stays at its origin. */
export function HermesMemorySources({ workspace }: { readonly workspace: HermesWorkspace }) {
  const { lineageId, revision } = workspace.roadmap;
  return (
    <HermesSection heading={<T>Memory sources</T>}>
      <Muted>
        <T>
          Hermes keeps only a reference to each file: its path, hash, and date. The content stays at
          its origin, and Hermes never writes there.
        </T>
      </Muted>
      <SourceList key={`${lineageId}:${revision}`} workspace={workspace} />
      <AuthorizeForm workspace={workspace} />
    </HermesSection>
  );
}
