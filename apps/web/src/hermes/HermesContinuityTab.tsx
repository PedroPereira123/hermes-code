import { T, useGT, useMessages, Var } from "gt-react";
import { AlertTriangleIcon, InfoIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/components/ui/table";

import { formText } from "./hermesForm";
import {
  HermesConfirm,
  HermesDate,
  HermesFact,
  HermesForm,
  HermesSection,
  HermesSelectField,
  HermesTextField,
  type HermesWorkspace,
} from "./HermesFormControls";
import { Muted, type ProjectRead, ReadPending, useProjectRead } from "./HermesGovernanceTabs";
import {
  DISPATCH_OUTCOME_LABELS,
  INVALIDATION_CAUSE_LABELS,
  LINK_STATE_LABELS,
  optionsFrom,
  T3_LINK_ROLE_LABELS,
  T3_TARGET_KIND_LABELS,
} from "./hermesLabels";
import type { HermesInput, HermesOutput } from "./hermesRpc";
import { nodeOptions } from "./HermesRoadmapTab";

interface TabProps {
  readonly workspace: HermesWorkspace;
}

type Link = HermesOutput<"linksList">["links"][number]["record"];
type NewLink = HermesInput<"linksCreate">["data"];
type EvidenceSource = HermesInput<"linksCaptureEvidence">["source"];
type Report = HermesOutput<"linksReconcile">;

const TARGET_KINDS: ReadonlyArray<Link["targetKind"]> = ["thread", "run", "child_run", "worktree"];
const LINK_STATE_VARIANTS = { active: "success", orphan: "error", unavailable: "warning" } as const;

const readLinks: ProjectRead<HermesOutput<"linksList">> = (rpc, projectId) =>
  rpc.linksList({ projectId });
const readHandoffs: ProjectRead<HermesOutput<"handoffsList">> = (rpc, projectId) =>
  rpc.handoffsList({ projectId });
const readManifests: ProjectRead<HermesOutput<"contextManifests">> = (rpc, projectId) =>
  rpc.contextManifests({ projectId });
const readFatigue: ProjectRead<HermesOutput<"fatigueGet">> = (rpc, projectId) =>
  rpc.fatigueGet({ projectId });

const nodeTitle = ({ roadmap }: HermesWorkspace, id: string) =>
  roadmap.nodes.find(({ record }) => record.id === id)?.record.title ?? id;

/** An identifier of T3 or of a person. It may be anyone's text, so it is only ever a text node. */
const Identifier = ({ children }: { readonly children: string }) => (
  <h3 dir="auto" className="min-w-0 font-medium text-sm wrap-anywhere">
    {children}
  </h3>
);

const NeedsActivity = () => (
  <Muted>
    <T>Create an activity in the Roadmap tab first.</T>
  </Muted>
);

/** Keeps what a link or a handoff shows today, for the day when its session is gone. */
function CaptureEvidence({
  workspace,
  node,
  source,
  name,
}: TabProps & { readonly node: string; readonly source: EvidenceSource; readonly name: string }) {
  const gt = useGT();
  return (
    <Button
      size="sm"
      variant="outline"
      disabled={workspace.busy}
      aria-label={gt`Capture candidate evidence from ${{ name }}`}
      onClick={() =>
        void workspace.write("evidence-capture", (base) =>
          workspace.rpc.linksCaptureEvidence({ ...base, node, source }),
        )
      }
    >
      <T>Capture candidate evidence</T>
    </Button>
  );
}

function LinkItem({ workspace, link }: TabProps & { readonly link: Link }) {
  const gt = useGT();
  const m = useMessages();
  const { roadmap, rpc, busy } = workspace;
  return (
    <li
      data-testid={`hermes-t3-link-${link.id}`}
      className="flex min-w-0 flex-col gap-2 rounded-lg border border-border p-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Identifier>{link.externalId}</Identifier>
        <Badge variant={LINK_STATE_VARIANTS[link.state]}>{m(LINK_STATE_LABELS[link.state])}</Badge>
        <Badge variant={link.role === "primary" ? "info" : "outline"}>
          {m(T3_LINK_ROLE_LABELS[link.role])}
        </Badge>
      </div>
      <dl className="flex flex-col gap-1">
        <HermesFact label={<T>Kind</T>}>{m(T3_TARGET_KIND_LABELS[link.targetKind])}</HermesFact>
        <HermesFact label={<T>Activity</T>}>{nodeTitle(workspace, link.node)}</HermesFact>
        <HermesFact label={<T>Environment</T>}>{link.environment}</HermesFact>
        <HermesFact label={<T>Parent thread ID</T>}>{link.parentThreadId}</HermesFact>
        <HermesFact label={<T>Parent run ID</T>}>{link.parentRunId}</HermesFact>
        <HermesFact label={<T>Worktree path</T>}>{link.worktreePath}</HermesFact>
        <HermesFact label={<T>Last observed status</T>}>{link.lastObservedStatus}</HermesFact>
        <HermesFact label={<T>Last change observed</T>}>
          {link.lastObservedAt === undefined ? null : <HermesDate value={link.lastObservedAt} />}
        </HermesFact>
        <HermesFact label={<T>Provenance</T>}>{link.provenance}</HermesFact>
        <HermesFact label={<T>By</T>}>{link.by}</HermesFact>
      </dl>
      <div className="flex flex-wrap gap-2">
        <CaptureEvidence
          workspace={workspace}
          node={link.node}
          source={{ kind: "link", id: link.id }}
          name={link.externalId}
        />
        <HermesConfirm
          targetKey={`${roadmap.lineageId}:${roadmap.revision}:${link.id}`}
          trigger={<T>Delete link</T>}
          triggerLabel={gt`Delete link ${{ name: link.externalId }}`}
          question={
            <T>
              Delete the link to <Var>{link.externalId}</Var>? Only the reference goes away. The
              session and the activity stay as they are.
            </T>
          }
          confirm={<T>Delete link</T>}
          busy={busy}
          onConfirm={() =>
            void workspace.write("link-delete", (base) => rpc.linksDelete({ ...base, id: link.id }))
          }
        />
      </div>
    </li>
  );
}

function LinkList({ workspace }: TabProps) {
  const gt = useGT();
  const { rpc, roadmap } = workspace;
  const { loaded, retry } = useProjectRead(rpc, roadmap.projectId, readLinks);
  if (loaded.status !== "ready") return <ReadPending loaded={loaded} onRetry={retry} />;
  const { links } = loaded.value;
  if (links.length === 0) {
    return (
      <Muted>
        <T>No links to T3 sessions.</T>
      </Muted>
    );
  }
  return (
    <ul aria-label={gt`Links to T3 sessions`} className="flex flex-col gap-3">
      {links.map(({ record }) => (
        <LinkItem key={record.id} workspace={workspace} link={record} />
      ))}
    </ul>
  );
}

function LinkForm({ workspace }: TabProps) {
  const gt = useGT();
  const m = useMessages();
  const { roadmap, rpc, busy, environmentId = "" } = workspace;
  const [kind, setKind] = useState<Link["targetKind"]>("thread");
  const activities = nodeOptions(roadmap);
  if (activities.length === 0) return <NeedsActivity />;
  const inThread = kind === "run" || kind === "child_run";

  const create = async (form: FormData) => {
    const optional = (name: "parentRunId" | "parentThreadId" | "worktreePath") => {
      const value = formText(form, name);
      return value === "" ? {} : { [name]: value };
    };
    const data: NewLink = {
      node: formText(form, "node"),
      environment: formText(form, "environment"),
      targetKind: kind,
      externalId: formText(form, "externalId"),
      role: formText(form, "role") === "primary" ? "primary" : "additional",
      ...optional("parentThreadId"),
      ...optional("parentRunId"),
      ...optional("worktreePath"),
    };
    const created = await workspace.write("link-create", (base) =>
      rpc.linksCreate({ ...base, data }),
    );
    return created !== null;
  };

  return (
    <HermesForm
      label={gt`Link a T3 session`}
      submit={<T>Create link</T>}
      busy={busy}
      onSend={create}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <HermesSelectField label={gt`Activity`} name="node" options={activities} required />
        <HermesSelectField
          label={gt({ context: "kind of T3 session" })`Kind`}
          name="targetKind"
          options={optionsFrom(T3_TARGET_KIND_LABELS, m)}
          value={kind}
          onValueChange={(value) => {
            const chosen = TARGET_KINDS.find((known) => known === value);
            if (chosen !== undefined) setKind(chosen);
          }}
        />
        <HermesTextField label={gt`T3 identifier`} name="externalId" required />
        <HermesSelectField
          label={gt({ context: "role of a link among those of an activity" })`Role`}
          name="role"
          options={optionsFrom(T3_LINK_ROLE_LABELS, m)}
          defaultValue="additional"
        />
        <HermesTextField
          label={gt`Environment`}
          name="environment"
          defaultValue={environmentId}
          required
        />
        {inThread ? (
          <HermesTextField label={gt`Parent thread ID`} name="parentThreadId" required />
        ) : null}
        {kind === "child_run" ? (
          <HermesTextField label={gt`Parent run ID`} name="parentRunId" />
        ) : null}
        {kind === "worktree" ? (
          <HermesTextField label={gt`Worktree path`} name="worktreePath" required />
        ) : null}
      </div>
      <Muted>
        <T>
          Hermes keeps only this reference. It never copies messages, and it can look only at
          sessions of its own environment.
        </T>
      </Muted>
    </HermesForm>
  );
}

function ReportList({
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

function ReportDetails({ report }: { readonly report: Report }) {
  const m = useMessages();
  return (
    <div
      role="status"
      data-testid="hermes-reconciliation-report"
      className="flex min-w-0 flex-col gap-3 rounded-lg border border-border p-3 text-sm"
    >
      <p>
        {report.hasChanges ? (
          <T>The reconciliation recorded what changed.</T>
        ) : (
          <T>Nothing changed since the last reconciliation.</T>
        )}
      </p>
      <ReportList
        heading={<T>Links that changed</T>}
        entries={report.changedLinks.map(({ record, previousState }) => ({
          key: record.id,
          text: `${record.externalId}: ${m(LINK_STATE_LABELS[previousState])} → ${m(LINK_STATE_LABELS[record.state])}`,
        }))}
      />
      <ReportList
        heading={<T>Child runs that no link refers to</T>}
        entries={report.externalChildRuns.map(({ threadId, runId, parentThreadId, status }) => ({
          key: `${threadId}:${runId}`,
          text: [`${parentThreadId} → ${runId}`, status ?? ""].filter(Boolean).join(" · "),
        }))}
      />
      <ReportList
        heading={<T>Interrupted briefings</T>}
        entries={report.dispatches.map(({ dispatchKey, outcome }) => ({
          key: dispatchKey,
          text: `${dispatchKey}: ${m(DISPATCH_OUTCOME_LABELS[outcome])}`,
        }))}
      />
    </div>
  );
}

function HandoffList({ workspace }: TabProps) {
  const gt = useGT();
  const { rpc, roadmap } = workspace;
  const { loaded, retry } = useProjectRead(rpc, roadmap.projectId, readHandoffs);
  if (loaded.status !== "ready") return <ReadPending loaded={loaded} onRetry={retry} />;
  const { handoffs } = loaded.value;
  if (handoffs.length === 0) {
    return (
      <Muted>
        <T>No governed handoffs.</T>
      </Muted>
    );
  }
  return (
    <ul aria-label={gt`Governed handoffs`} className="flex flex-col gap-3">
      {handoffs.map(({ record }) => {
        const name = `${record.fromThreadId} → ${record.toThreadId}`;
        return (
          <li
            key={record.id}
            data-testid={`hermes-handoff-${record.id}`}
            className="flex min-w-0 flex-col gap-2 rounded-lg border border-border p-3"
          >
            <div className="flex flex-wrap items-center gap-2">
              <Identifier>{name}</Identifier>
              <Badge variant="info">
                <T context="a handoff that Hermes recorded">Governed</T>
              </Badge>
            </div>
            <dl className="flex flex-col gap-1">
              <HermesFact label={<T>Activity</T>}>{nodeTitle(workspace, record.node)}</HermesFact>
              <HermesFact label={<T>Summary</T>}>{record.summary}</HermesFact>
              <HermesFact label={<T>Environment</T>}>{record.environment}</HermesFact>
              <HermesFact label={<T>Briefing</T>}>{record.manifestId}</HermesFact>
              <HermesFact label={<T>Briefing SHA-256</T>}>{record.manifestSha256}</HermesFact>
              <HermesFact label={<T>Delivery revision</T>}>{record.deliveryRevision}</HermesFact>
              <HermesFact label={<T>Date</T>}>
                <HermesDate value={record.at} />
              </HermesFact>
              <HermesFact label={<T>By</T>}>{record.by}</HermesFact>
            </dl>
            <div>
              <CaptureEvidence
                workspace={workspace}
                node={record.node}
                source={{ kind: "handoff", id: record.id }}
                name={name}
              />
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function HandoffForm({ workspace }: TabProps) {
  const gt = useGT();
  const { rpc, roadmap, busy, environmentId = "" } = workspace;
  const { loaded, retry } = useProjectRead(rpc, roadmap.projectId, readManifests);
  const activities = nodeOptions(roadmap);
  if (activities.length === 0) return <NeedsActivity />;
  if (loaded.status !== "ready") return <ReadPending loaded={loaded} onRetry={retry} />;
  const { manifests } = loaded.value;
  if (manifests.length === 0) {
    return (
      <Muted>
        <T>Send a briefing in the Context tab first. A governed handoff is bound to one.</T>
      </Muted>
    );
  }
  return (
    <HermesForm
      label={gt`Record a governed handoff`}
      submit={<T>Record handoff</T>}
      busy={busy}
      onSend={async (form) => {
        const created = await workspace.write("handoff-create", (base) =>
          rpc.handoffsCreate({
            ...base,
            data: {
              node: formText(form, "node"),
              environment: formText(form, "environment"),
              fromThreadId: formText(form, "fromThreadId"),
              toThreadId: formText(form, "toThreadId"),
              manifestId: formText(form, "manifestId"),
              summary: formText(form, "summary"),
            },
          }),
        );
        return created !== null;
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <HermesSelectField label={gt`Activity`} name="node" options={activities} required />
        <HermesSelectField
          label={gt`Briefing sent`}
          name="manifestId"
          options={manifests.map(({ record }) => ({
            value: record.id,
            text: `${record.id} · ${record.sentSha256.slice(0, 12)}`,
          }))}
          required
        />
        <HermesTextField label={gt`From thread ID`} name="fromThreadId" required />
        <HermesTextField label={gt`To thread ID`} name="toThreadId" required />
        <HermesTextField
          label={gt`Environment`}
          name="environment"
          defaultValue={environmentId}
          required
        />
      </div>
      <HermesTextField label={gt`Handoff summary`} name="summary" multiline required />
    </HermesForm>
  );
}

/** What T3 handed over by itself, as the last reconciliation saw it. */
function UngovernedHandoffs({ report }: { readonly report: Report | null }) {
  if (report === null) {
    return (
      <Muted>
        <T>Reconcile the T3 links to look for handoffs that Hermes did not record.</T>
      </Muted>
    );
  }
  const { ungovernedHandoffs } = report;
  if (ungovernedHandoffs.length === 0) {
    return (
      <Muted>
        <T>The last reconciliation found no ungoverned handoffs.</T>
      </Muted>
    );
  }
  return (
    <Alert variant="warning" data-testid="hermes-ungoverned-handoffs">
      <AlertTriangleIcon aria-hidden />
      <AlertTitle>
        <T>Ungoverned handoffs</T>
      </AlertTitle>
      <AlertDescription>
        <p>
          <T>
            T3 handed over the context of these threads without a briefing from Hermes, so nobody
            reviewed what was handed over.
          </T>
        </p>
        <ul className="list-disc ps-5">
          {ungovernedHandoffs.map(({ handoffId, fromThreadId, toThreadId }) => (
            <li key={`${fromThreadId}:${handoffId}`} dir="auto" className="wrap-anywhere">
              {fromThreadId} → {toThreadId}
            </li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  );
}

function FatigueSection({ workspace }: TabProps) {
  const gt = useGT();
  const m = useMessages();
  const { rpc, roadmap } = workspace;
  const { loaded, retry } = useProjectRead(rpc, roadmap.projectId, readFatigue);
  if (loaded.status !== "ready") return <ReadPending loaded={loaded} onRetry={retry} />;
  const fatigue = loaded.value;
  const causes = [
    "material_edit",
    "criterion_regression",
    "group_scope_change",
    "sync_change",
    "other",
  ] as const;
  const totals: ReadonlyArray<readonly [key: string, label: ReactNode, value: number]> = [
    ["invalidations", <T key="invalidations">Approvals lost</T>, fatigue.invalidationsTotal],
    ...causes.map(
      (cause) =>
        [cause, m(INVALIDATION_CAUSE_LABELS[cause]), fatigue.invalidationsByCause[cause]] as const,
    ),
    ["cycles", <T key="cycles">Repeated approvals</T>, fatigue.reapprovalCycles],
    ["nodes", <T key="nodes">Activities approved again</T>, fatigue.nodesWithReapproval],
    ["stale", <T key="stale">Reviews that may be out of date</T>, fatigue.staleReviewWarnings],
    ["max", <T key="max">Most deliveries of one activity</T>, fatigue.maxDeliveriesOnNode],
    [
      "average",
      <T key="average">Average deliveries per accepted activity</T>,
      fatigue.avgDeliveriesPerAcceptedNode,
    ],
  ];
  return (
    <>
      <Table aria-label={gt`Re-approval metrics`} data-testid="hermes-fatigue-totals">
        <TableHeader>
          <TableRow>
            <TableHead scope="col">
              <T>Metric</T>
            </TableHead>
            <TableHead scope="col">
              <T context="figure of a metric">Value</T>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {totals.map(([key, label, value]) => (
            <TableRow key={key} data-testid={`hermes-fatigue-${key}`}>
              <TableCell className="whitespace-normal">{label}</TableCell>
              <TableCell>
                <span className="tabular-nums">{value}</span>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {fatigue.perNode.length === 0 ? (
        <Muted>
          <T>No activity lost an approval or was delivered more than once.</T>
        </Muted>
      ) : (
        <Table aria-label={gt`Re-approval metrics by activity`}>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">
                <T>Activity</T>
              </TableHead>
              <TableHead scope="col">
                <T>Approvals lost</T>
              </TableHead>
              <TableHead scope="col">
                <T>Repeated approvals</T>
              </TableHead>
              <TableHead scope="col">
                <T>Deliveries</T>
              </TableHead>
              <TableHead scope="col">
                <T>Review</T>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {fatigue.perNode.map((entry) => (
              <TableRow key={entry.node}>
                <TableCell dir="auto" className="min-w-32 wrap-anywhere whitespace-normal">
                  {entry.title}
                </TableCell>
                <TableCell>
                  <span className="tabular-nums">{entry.invalidations}</span>
                </TableCell>
                <TableCell>
                  <span className="tabular-nums">{entry.reapprovals}</span>
                </TableCell>
                <TableCell>
                  <span className="tabular-nums">{entry.deliveries}</span>
                </TableCell>
                <TableCell>
                  {entry.reviewStale ? <T>May be out of date</T> : <T>Up to date</T>}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </>
  );
}

export function HermesContinuityTab({ workspace }: TabProps) {
  const { rpc, roadmap, busy } = workspace;
  const [report, setReport] = useState<Report | null>(null);
  // A restore replaces the links, so what was found before it says nothing about them.
  const shown = report?.lineageId === roadmap.lineageId ? report : null;
  // Any write may change these lists, so a new revision or lineage reads them again.
  const version = `${roadmap.lineageId}:${roadmap.revision}`;
  const reconcile = async () => {
    const found = await workspace.write("links-reconcile", (base) => rpc.linksReconcile(base));
    if (found !== null) setReport(found);
  };
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Alert role="note" variant="info" size="compact" data-testid="hermes-candidate-notice">
        <InfoIcon aria-hidden />
        <AlertTitle>
          <T>Links only observe</T>
        </AlertTitle>
        <AlertDescription>
          <T>
            A session that ends never concludes an activity. Candidate evidence never concludes,
            reviews, or approves one either: a person still has to.
          </T>
        </AlertDescription>
      </Alert>
      <HermesSection heading={<T>Links to T3 sessions</T>}>
        <div>
          <Button size="sm" disabled={busy} onClick={() => void reconcile()}>
            <T>Reconcile T3 links</T>
          </Button>
        </div>
        {shown === null ? null : <ReportDetails report={shown} />}
        <LinkList key={version} workspace={workspace} />
        <LinkForm workspace={workspace} />
      </HermesSection>
      <HermesSection heading={<T>Governed handoffs</T>}>
        <UngovernedHandoffs report={shown} />
        <HandoffList key={version} workspace={workspace} />
        <HandoffForm workspace={workspace} />
      </HermesSection>
      <HermesSection heading={<T>Re-approval fatigue</T>}>
        <Muted>
          <T>
            How often people had to approve the same work again. These figures change no rule and no
            activity.
          </T>
        </Muted>
        <FatigueSection key={version} workspace={workspace} />
      </HermesSection>
    </div>
  );
}
