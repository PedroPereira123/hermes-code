import { T, useGT, useMessages, Var } from "gt-react";
import { ShieldAlertIcon } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/components/ui/table";

import { writeTextToClipboard } from "../hooks/useCopyToClipboard";
import {
  HermesCheckboxField,
  HermesDate,
  HermesFact,
  HermesForm,
  HermesSection,
  HermesSelectField,
  HermesTextField,
  type HermesWorkspace,
} from "./HermesFormControls";
import { Muted, type ProjectRead, ReadPending, useProjectRead } from "./HermesGovernanceTabs";
import { HermesMemorySources } from "./HermesMemorySources";
import {
  BRIEFING_CATEGORY_LABELS,
  BRIEFING_PROFILE_LABELS,
  BRIEFING_REFUSALS,
  ERROR_EXPLANATIONS,
  ERROR_HEADINGS,
  optionsFrom,
} from "./hermesLabels";
import {
  classifyHermesError,
  type HermesInput,
  type HermesOutput,
  type HermesUiError,
} from "./hermesRpc";
import { nodeOptions } from "./HermesRoadmapTab";

type Preview = HermesOutput<"contextPreview">;
type Sent = HermesOutput<"contextSend">["record"];
type Target = HermesInput<"contextSend">["target"];
type Selection = Omit<HermesInput<"contextPreview">, "projectId">;
type Category = Selection["allowedCategories"][number];

/** The limit of one message to an agent. The server refuses more. */
const MAX_CHARS = 120_000;
const PROFILES: ReadonlyArray<Selection["profile"]> = ["briefing", "execution", "audit", "full"];
const CATEGORIES: ReadonlyArray<Category> = [
  "overview",
  "progress",
  "requirements",
  "decisions",
  "evidence",
  "content",
  "history",
];

/** What the form shows. Nothing is allowed into a briefing until the person says so. */
interface Draft {
  readonly profile: Selection["profile"];
  /** An activity, or empty for the whole project. */
  readonly nodeId: string;
  readonly categories: ReadonlyArray<Category>;
  readonly maxChars: string;
  readonly targetKind: Target["kind"];
  readonly threadId: string;
}

const EMPTY_DRAFT: Draft = {
  profile: "briefing",
  nodeId: "",
  categories: [],
  maxChars: "20000",
  targetKind: "governed_export",
  threadId: "",
};

/** A preview together with everything that it was asked for. Consent is given to its key alone. */
interface ReadyPreview {
  readonly key: string;
  /** The project state on screen when it was asked for. */
  readonly basis: string;
  readonly selection: Selection;
  readonly target: Target;
  readonly answer: Preview;
}

function RiskNotices() {
  return (
    <>
      <Alert variant="warning" size="compact" data-testid="hermes-briefing-redaction-notice">
        <ShieldAlertIcon aria-hidden />
        <AlertTitle>
          <T>Removal of secrets is not a guarantee</T>
        </AlertTitle>
        <AlertDescription>
          <T>
            Known credential patterns are hidden. This does not guarantee the absence of secrets:
            review the package before sharing it.
          </T>
        </AlertDescription>
      </Alert>
      <Alert variant="warning" size="compact" data-testid="hermes-briefing-residual-risk">
        <ShieldAlertIcon aria-hidden />
        <AlertTitle>
          <T>Other channels are not controlled</T>
        </AlertTitle>
        <AlertDescription>
          <T>
            This control covers only the text sent from here. Manual paste, composer attachments,
            the terminal, MCP, and other channels do not go through this review and remain a
            residual risk.
          </T>
        </AlertDescription>
      </Alert>
    </>
  );
}

function PreviewFailure({ error }: { readonly error: HermesUiError }) {
  const m = useMessages();
  const refusal = error.kind === "validation" ? error.refusal : undefined;
  return (
    <Alert variant="error" data-testid="hermes-briefing-refused" data-kind={error.kind}>
      <AlertTitle>{m(ERROR_HEADINGS[error.kind])}</AlertTitle>
      <AlertDescription>
        {m(refusal === undefined ? ERROR_EXPLANATIONS[error.kind] : BRIEFING_REFUSALS[refusal])}
      </AlertDescription>
    </Alert>
  );
}

/** The exact text. It may hold anyone's markup, so it is only ever a text node. */
const BriefingText = ({ label, text }: { readonly label: string; readonly text: string }) => (
  <pre
    dir="auto"
    role="region"
    aria-label={label}
    tabIndex={0}
    className="max-h-96 min-w-0 overflow-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-xs wrap-anywhere whitespace-pre-wrap"
  >
    {text}
  </pre>
);

function TextList({
  heading,
  entries,
}: {
  readonly heading: ReactNode;
  readonly entries: ReadonlyArray<{ readonly key: string; readonly text: string }>;
}) {
  if (entries.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col gap-1 text-sm">
      <h3 className="font-medium">{heading}</h3>
      <ul className="list-disc ps-5">
        {entries.map(({ key, text }) => (
          <li key={key} dir="auto" className="wrap-anywhere">
            {text}
          </li>
        ))}
      </ul>
    </div>
  );
}

function PreviewDetails({ answer }: { readonly answer: Preview }) {
  const gt = useGT();
  const m = useMessages();
  return (
    <>
      <dl className="flex flex-col gap-1">
        <HermesFact label={<T>Presented SHA-256</T>}>{answer.presentedSha256}</HermesFact>
        <HermesFact label={<T>Characters</T>}>
          {answer.presentedChars}/{answer.maxChars}
        </HermesFact>
        <HermesFact label={<T>Secrets removed</T>}>{answer.redactionCount}</HermesFact>
      </dl>
      <div data-testid="hermes-briefing-omissions" className="flex min-w-0 flex-col gap-3">
        <TextList
          heading={<T>Categories left out</T>}
          entries={answer.omittedCategories.map((category) => ({
            key: category,
            text: m(BRIEFING_CATEGORY_LABELS[category]),
          }))}
        />
        <TextList
          heading={<T>Items left out</T>}
          entries={answer.omittedItems.map(({ id, title, reason }) => ({
            key: JSON.stringify([id, title, reason]),
            text: `${title}: ${reason}`,
          }))}
        />
        <TextList
          heading={<T>Warnings</T>}
          entries={answer.warnings.map((text) => ({ key: text, text }))}
        />
      </div>
      <BriefingText label={gt`Briefing text`} text={answer.presentedMarkdown} />
    </>
  );
}

function SentBriefing({ record, text }: { readonly record: Sent; readonly text: string }) {
  const gt = useGT();
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");
  const copyText = async () => {
    const copied = await writeTextToClipboard(text).catch(() => false);
    setCopy(copied ? "copied" : "failed");
  };
  return (
    <div
      role="status"
      data-testid="hermes-briefing-sent"
      className="flex min-w-0 flex-col gap-3 rounded-lg border border-border p-3 text-sm"
    >
      {record.target.kind === "t3_thread" ? (
        <p className="wrap-anywhere">
          <T>
            Briefing handed to thread <Var>{record.target.threadId}</Var>.
          </T>
        </p>
      ) : (
        <>
          <p>
            <T>Briefing authorized for export. Copy exactly this text.</T>
          </p>
          <BriefingText label={gt`Authorized text`} text={text} />
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="outline" onClick={() => void copyText()}>
              <T>Copy briefing</T>
            </Button>
            {copy === "copied" ? <T>Copied</T> : null}
            {copy === "failed" ? <T>Copying failed. Select the text above instead.</T> : null}
          </div>
        </>
      )}
      <dl className="flex flex-col gap-1">
        <HermesFact label={<T>Sent SHA-256</T>}>{record.sentSha256}</HermesFact>
      </dl>
      <p>
        <T>Receipt not verified</T>
      </p>
    </div>
  );
}

const Digest = ({ value }: { readonly value: string }) => (
  <TableCell className="min-w-44 align-top break-all whitespace-normal">
    <code>{value}</code>
  </TableCell>
);

const readManifests: ProjectRead<HermesOutput<"contextManifests">> = (rpc, projectId) =>
  rpc.contextManifests({ projectId });

function ManifestTable({ workspace }: { readonly workspace: HermesWorkspace }) {
  const gt = useGT();
  const { rpc, roadmap } = workspace;
  const { loaded, retry } = useProjectRead(rpc, roadmap.projectId, readManifests);
  if (loaded.status !== "ready") return <ReadPending loaded={loaded} onRetry={retry} />;
  const { manifests } = loaded.value;
  if (manifests.length === 0) {
    return (
      <Muted>
        <T>No briefings sent.</T>
      </Muted>
    );
  }
  return (
    <Table aria-label={gt`Sent briefings`}>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">
            <T>Date</T>
          </TableHead>
          <TableHead scope="col">
            <T context="where a briefing was sent">Target</T>
          </TableHead>
          <TableHead scope="col">
            <T>Constructed SHA-256</T>
          </TableHead>
          <TableHead scope="col">
            <T>Presented SHA-256</T>
          </TableHead>
          <TableHead scope="col">
            <T>Authorized SHA-256</T>
          </TableHead>
          <TableHead scope="col">
            <T>Sent SHA-256</T>
          </TableHead>
          <TableHead scope="col">
            <T context="whether a briefing is known to have arrived">Receipt</T>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {manifests.map(({ record }) => (
          <TableRow key={record.id}>
            <TableCell className="align-top">
              <HermesDate value={record.at} />
            </TableCell>
            <TableCell className="min-w-32 align-top wrap-anywhere whitespace-normal">
              {record.target.kind === "t3_thread" ? (
                <T>
                  Thread <Var>{record.target.threadId}</Var>
                </T>
              ) : (
                <T>Governed export</T>
              )}
            </TableCell>
            <Digest value={record.constructedSha256} />
            <Digest value={record.presentedSha256} />
            <Digest value={record.authorizedSha256} />
            <Digest value={record.sentSha256} />
            <TableCell className="align-top">
              <T>Receipt not verified</T>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

export function HermesContextTab({ workspace }: { readonly workspace: HermesWorkspace }) {
  const gt = useGT();
  const m = useMessages();
  const { rpc, roadmap, busy, canSendBriefing = true } = workspace;
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [preview, setPreview] = useState<ReadyPreview | null>(null);
  const [consentedKey, setConsentedKey] = useState<string | null>(null);
  const [failure, setFailure] = useState<HermesUiError | null>(null);
  const [pending, setPending] = useState(false);
  const [sent, setSent] = useState<{ readonly record: Sent; readonly text: string } | null>(null);
  // Grows with every change and every request, so only the answer to the newest one is shown.
  const seqRef = useRef(0);
  // One preview is sent under one key, so a retry can never deliver the same text twice.
  const sendKeyRef = useRef<{ readonly preview: string; readonly idempotencyKey: string }>(null);

  const basis = `${roadmap.lineageId}:${roadmap.revision}`;
  const shown = preview?.basis === basis ? preview : null;
  const consented = shown !== null && consentedKey === shown.key;
  const activities = nodeOptions(roadmap);
  const nodeId = activities.some(({ value }) => value === draft.nodeId) ? draft.nodeId : "";

  /** Forgets the preview and the consent for good, so choosing the same again revives neither. */
  const discard = () => {
    seqRef.current += 1;
    setPreview(null);
    setConsentedKey(null);
    setFailure(null);
    setPending(false);
    setSent(null);
  };
  const change = (patch: Partial<Draft>) => {
    discard();
    setDraft((current) => ({ ...current, ...patch }));
  };

  const generate = async () => {
    discard();
    const seq = seqRef.current;
    const selection: Selection = {
      profile: draft.profile,
      scope: nodeId === "" ? { type: "project" } : { type: "node", ids: [nodeId] },
      allowedCategories: draft.categories,
      maxChars: Number(draft.maxChars),
    };
    const target: Target =
      draft.targetKind === "t3_thread"
        ? { kind: "t3_thread", threadId: draft.threadId.trim() }
        : { kind: "governed_export" };
    setPending(true);
    try {
      const answer = await rpc.contextPreview({ projectId: roadmap.projectId, ...selection });
      if (seqRef.current !== seq) return;
      const { projectId } = roadmap;
      const key = JSON.stringify([
        seq,
        projectId,
        basis,
        selection,
        target,
        answer.presentedSha256,
      ]);
      setPreview({ key, basis, selection, target, answer });
    } catch (error) {
      if (seqRef.current !== seq) return;
      setFailure(classifyHermesError(error));
    }
    setPending(false);
  };

  const send = async (approved: ReadyPreview) => {
    if (consentedKey !== approved.key) return;
    const { presentedSha256, presentedMarkdown } = approved.answer;
    const written = await workspace.write("context-send", (base) => {
      if (sendKeyRef.current?.preview !== approved.key) {
        sendKeyRef.current = { preview: approved.key, idempotencyKey: base.idempotencyKey };
      }
      return rpc.contextSend({
        ...base,
        ...approved.selection,
        idempotencyKey: sendKeyRef.current.idempotencyKey,
        target: approved.target,
        consent: true,
        consentSha256: presentedSha256,
      });
    });
    if (written === null) return;
    discard();
    setSent({ record: written.record, text: presentedMarkdown });
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <RiskNotices />
      <HermesSection heading={<T>Prepare a briefing</T>}>
        <HermesForm
          label={gt`Prepare a briefing`}
          submit={<T>Generate preview</T>}
          busy={busy || pending}
          onSend={async () => {
            await generate();
            return false;
          }}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <HermesSelectField
              label={gt({ context: "kind of briefing" })`Profile`}
              name="profile"
              options={optionsFrom(BRIEFING_PROFILE_LABELS, m)}
              value={draft.profile}
              onValueChange={(value) => {
                const profile = PROFILES.find((known) => known === value);
                if (profile !== undefined) change({ profile });
              }}
            />
            <HermesSelectField
              label={gt({ context: "what a briefing covers" })`Scope`}
              name="scope"
              options={[{ value: "", text: gt`Whole project` }, ...activities]}
              value={nodeId}
              onValueChange={(value) => change({ nodeId: value })}
            />
            <HermesTextField
              label={gt`Maximum characters`}
              name="maxChars"
              type="number"
              required
              min="1"
              max={String(MAX_CHARS)}
              step="1"
              value={draft.maxChars}
              onValueChange={(maxChars) => change({ maxChars })}
            />
          </div>
          <fieldset className="flex min-w-0 flex-col gap-2">
            <legend className="mb-1.5 font-medium text-sm">
              <T>Allowed categories</T>
            </legend>
            <Muted>
              <T>Only the categories you select enter the briefing.</T>
            </Muted>
            {CATEGORIES.map((category) => (
              <HermesCheckboxField
                key={category}
                label={m(BRIEFING_CATEGORY_LABELS[category])}
                name={category}
                checked={draft.categories.includes(category)}
                onCheckedChange={(checked) =>
                  change({
                    categories: CATEGORIES.filter((known) =>
                      known === category ? checked : draft.categories.includes(known),
                    ),
                  })
                }
              />
            ))}
          </fieldset>
          <div className="grid gap-3 sm:grid-cols-2">
            <HermesSelectField
              label={gt({ context: "where a briefing is sent" })`Target`}
              name="target"
              options={[
                { value: "governed_export", text: gt`Governed export` },
                { value: "t3_thread", text: gt`T3 thread` },
              ]}
              value={draft.targetKind}
              onValueChange={(value) =>
                change({ targetKind: value === "t3_thread" ? "t3_thread" : "governed_export" })
              }
            />
            {draft.targetKind === "t3_thread" ? (
              <HermesTextField
                label={gt`Thread ID`}
                name="threadId"
                required
                value={draft.threadId}
                onValueChange={(threadId) => change({ threadId })}
              />
            ) : null}
          </div>
        </HermesForm>
        {pending ? <Spinner size="md" tone="muted" /> : null}
        {failure === null ? null : <PreviewFailure error={failure} />}
      </HermesSection>
      <HermesSection heading={<T>Review and send</T>}>
        {shown === null ? (
          <Muted>
            <T>Generate a preview to see exactly what would be sent.</T>
          </Muted>
        ) : (
          <div data-testid="hermes-briefing-preview" className="flex min-w-0 flex-col gap-3">
            <PreviewDetails answer={shown.answer} />
            <HermesCheckboxField
              label={
                shown.target.kind === "t3_thread"
                  ? gt`I read this preview and authorize sending exactly this text to thread ${{ thread: shown.target.threadId }}.`
                  : gt`I read this preview and authorize the export of exactly this text.`
              }
              name="consent"
              checked={consented}
              onCheckedChange={(checked) => setConsentedKey(checked ? shown.key : null)}
            />
          </div>
        )}
        {canSendBriefing ? null : (
          <Alert variant="warning" size="compact" data-testid="hermes-briefing-readonly">
            <ShieldAlertIcon aria-hidden />
            <AlertTitle>
              <T>This session is read-only</T>
            </AlertTitle>
            <AlertDescription>
              <T>
                You can generate a preview, but this session does not have permission to send
                briefings.
              </T>
            </AlertDescription>
          </Alert>
        )}
        <div>
          <Button
            size="sm"
            disabled={busy || !consented || !canSendBriefing}
            onClick={() => {
              if (shown !== null) void send(shown);
            }}
          >
            <T>Send briefing</T>
          </Button>
        </div>
        {sent === null ? null : <SentBriefing key={sent.record.id} {...sent} />}
      </HermesSection>
      <HermesSection heading={<T>Sent briefings</T>}>
        <ManifestTable key={basis} workspace={workspace} />
      </HermesSection>
      <HermesMemorySources workspace={workspace} />
    </div>
  );
}
