import { T, useGT, useMessages, Var } from "gt-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { Spinner } from "~/components/ui/spinner";

import {
  dateInputValue,
  editedLines,
  editedTexts,
  formChecked,
  formChoices,
  formEdited,
  formText,
  linesValue,
  shownCompletion,
  shownPercent,
} from "./hermesForm";
import {
  HermesCheckboxField,
  HermesConfirm,
  HermesDate,
  HermesFact,
  HermesForm,
  HermesSection,
  HermesSelectField,
  HermesTextField,
  type HermesWorkspace,
} from "./HermesFormControls";
import {
  APPROVAL_KIND_LABELS,
  APPROVAL_LABELS,
  DECISION_STATUS_LABELS,
  EVENT_NATURE_LABELS,
  EVIDENCE_TYPE_LABELS,
  labelFor,
  optionsFrom,
  REQUEST_STATUS_LABELS,
  VERIFICATION_LABELS,
} from "./hermesLabels";
import type { HermesClient, HermesOutput } from "./hermesRpc";
import { nodeOptions } from "./HermesRoadmapTab";

type Roadmap = HermesOutput<"roadmapGet">;
type ApprovalRequest = Roadmap["approvals"][number]["record"];
type Decision = Roadmap["decisions"][number]["record"];
type Milestone = Roadmap["milestones"][number]["record"];

interface TabProps {
  readonly workspace: HermesWorkspace;
}

const nodeName = (roadmap: Roadmap, id: string) =>
  roadmap.nodes.find(({ record }) => record.id === id)?.record.title ?? id;

export const Muted = ({ children }: { readonly children: ReactNode }) => (
  <p className="text-muted-foreground text-sm">{children}</p>
);

/** A record's title. It is anyone's text, so it is only ever a text node. */
const RecordTitle = ({ children }: { readonly children: string }) => (
  <h3 dir="auto" className="min-w-0 font-medium text-sm wrap-anywhere">
    {children}
  </h3>
);

const NeedsActivity = () => (
  <Muted>
    <T>Create an activity in the Roadmap tab first.</T>
  </Muted>
);

const VERDICTS = ["Aprovar", "Rejeitar", "Solicitar revisão"] as const;

function DecideForm({ workspace, request }: TabProps & { readonly request: ApprovalRequest }) {
  const gt = useGT();
  const { busy } = workspace;
  return (
    <HermesForm
      label={gt`Decide request ${{ title: request.title }}`}
      busy={busy}
      onSend={async (form) => {
        const verdict = VERDICTS.find((value) => value === formText(form, "verdict"));
        if (verdict === undefined) return false;
        const decided = await workspace.write("approval-decide", (base) =>
          workspace.rpc.approvalsDecide({
            ...base,
            id: request.id,
            verdict,
            reason: formText(form, "reason"),
          }),
        );
        return decided !== null;
      }}
      buttons={
        <>
          <Button
            type="submit"
            size="sm"
            name="verdict"
            value={VERDICTS[0]}
            disabled={busy}
            data-testid="hermes-approve-button"
          >
            <T>Approve</T>
          </Button>
          <Button
            type="submit"
            size="sm"
            variant="destructive-outline"
            name="verdict"
            value={VERDICTS[1]}
            disabled={busy}
          >
            <T>Reject</T>
          </Button>
          <Button
            type="submit"
            size="sm"
            variant="outline"
            name="verdict"
            value={VERDICTS[2]}
            disabled={busy}
          >
            <T>Request revision</T>
          </Button>
        </>
      }
    >
      <HermesTextField label={gt`Reason for the decision`} name="reason" multiline required />
    </HermesForm>
  );
}

function ApprovalItem({ workspace, request }: TabProps & { readonly request: ApprovalRequest }) {
  const m = useMessages();
  const { roadmap } = workspace;
  const open = request.status === "Aguardando aprovação" || request.status === "Revisão solicitada";
  const decision = roadmap.decisions.find(({ record }) => record.id === request.decision)?.record;
  return (
    <li
      data-testid={`hermes-approval-${request.id}`}
      className="flex min-w-0 flex-col gap-3 rounded-lg border border-border p-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <RecordTitle>{request.title}</RecordTitle>
        <Badge
          variant={
            request.status === "Aprovada"
              ? "success"
              : request.status === "Rejeitada"
                ? "error"
                : "warning"
          }
        >
          {m(REQUEST_STATUS_LABELS[request.status])}
        </Badge>
        {request.gate ? (
          <Badge variant="outline">
            <T context="an approval that stops work until it is decided">Gate</T>
          </Badge>
        ) : null}
      </div>
      <dl className="flex flex-col gap-1">
        <HermesFact label={<T>Kind</T>}>
          {labelFor(APPROVAL_KIND_LABELS, request.kind, m)}
        </HermesFact>
        <HermesFact label={<T>Activity</T>}>{nodeName(roadmap, request.node)}</HermesFact>
        <HermesFact label={<T>Decision</T>}>{decision?.title ?? request.decision}</HermesFact>
        <HermesFact label={<T>Justification</T>}>{request.justification}</HermesFact>
        <HermesFact label={<T>Proposal</T>}>{request.proposal}</HermesFact>
        <HermesFact label={<T>Priority</T>}>{request.priority}</HermesFact>
        <HermesFact label={<T>Impact</T>}>{request.impact}</HermesFact>
        <HermesFact label={<T>Alternatives</T>}>{linesValue(request.alternatives)}</HermesFact>
        <HermesFact label={<T>Consequences</T>}>{request.consequences}</HermesFact>
        <HermesFact label={<T>Delivery revision</T>}>{request.deliveryRevision}</HermesFact>
        <HermesFact label={<T>Delivery content hash</T>}>{request.deliveryContentHash}</HermesFact>
        <HermesFact label={<T>Evidence</T>}>{linesValue(request.evidenceIds)}</HermesFact>
        <HermesFact label={<T>Reason for the decision</T>}>{request.reason}</HermesFact>
      </dl>
      {request.history && request.history.length > 0 ? (
        <div className="flex flex-col gap-2">
          <span className="font-medium text-sm">
            <T>Decision history</T>
          </span>
          <ol className="flex flex-col gap-2">
            {request.history.map((entry) => (
              <li key={`${entry.at}:${entry.to}`}>
                <dl className="flex flex-col gap-1">
                  <HermesFact label={<HermesDate value={entry.at} />}>{entry.by}</HermesFact>
                  <HermesFact label={<T>Change</T>}>
                    {m(REQUEST_STATUS_LABELS[entry.from])} → {m(REQUEST_STATUS_LABELS[entry.to])}
                  </HermesFact>
                  <HermesFact label={<T>Reason</T>}>{entry.reason}</HermesFact>
                </dl>
              </li>
            ))}
          </ol>
        </div>
      ) : null}
      {open && request.deliveryRevision === null ? (
        <Muted>
          <T>
            The delivery changed after this request was created, so it can no longer be decided.
            Create a new approval request.
          </T>
        </Muted>
      ) : null}
      {open && request.deliveryRevision !== null ? (
        <DecideForm workspace={workspace} request={request} />
      ) : null}
    </li>
  );
}

function CreateApprovalForm({ workspace }: TabProps) {
  const gt = useGT();
  const m = useMessages();
  const { roadmap } = workspace;
  return (
    <HermesForm
      label={gt`Create approval request`}
      submit={<T>Create approval request</T>}
      busy={workspace.busy}
      onSend={async (form) => {
        const decision = formText(form, "decision");
        const data = {
          node: formText(form, "node"),
          kind: formText(form, "kind"),
          title: formText(form, "title"),
          justification: formText(form, "justification"),
          gate: formChecked(form, "gate"),
          ...(decision === "" ? {} : { decision }),
          ...editedTexts(form, { priority: "", impact: "", proposal: "", consequences: "" }),
          ...editedLines(form, { alternatives: [] }),
        };
        const created = await workspace.write("approval-create", (base) =>
          workspace.rpc.approvalsCreate({ ...base, data }),
        );
        return created !== null;
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <HermesSelectField label={gt`Activity`} name="node" options={nodeOptions(roadmap)} />
        <HermesSelectField
          label={gt`Kind`}
          name="kind"
          options={optionsFrom(APPROVAL_KIND_LABELS, m)}
        />
      </div>
      <HermesTextField label={gt`Title`} name="title" required />
      <HermesTextField label={gt`Justification`} name="justification" multiline required />
      <HermesSelectField
        label={gt`Related decision`}
        name="decision"
        options={[
          { value: "", text: gt`None` },
          ...roadmap.decisions.map(({ record }) => ({ value: record.id, text: record.title })),
        ]}
      />
      <HermesTextField label={gt`Proposal`} name="proposal" multiline />
      <div className="grid gap-3 sm:grid-cols-2">
        <HermesTextField label={gt`Priority`} name="priority" />
        <HermesTextField label={gt`Impact`} name="impact" />
      </div>
      <HermesTextField label={gt`Alternatives, one per line`} name="alternatives" multiline />
      <HermesTextField label={gt`Consequences`} name="consequences" multiline />
      <HermesCheckboxField label={gt`Work stops until this is decided`} name="gate" />
    </HermesForm>
  );
}

export function HermesApprovalsTab({ workspace }: TabProps) {
  const gt = useGT();
  const { roadmap } = workspace;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <HermesSection heading={<T>Approval requests</T>}>
        {roadmap.approvals.length === 0 ? (
          <Muted>
            <T>No approval requests.</T>
          </Muted>
        ) : (
          <ul aria-label={gt`Approval requests`} className="flex flex-col gap-3">
            {roadmap.approvals.map(({ record }) => (
              <ApprovalItem key={record.id} workspace={workspace} request={record} />
            ))}
          </ul>
        )}
      </HermesSection>
      <HermesSection heading={<T>New approval request</T>}>
        {roadmap.nodes.length === 0 ? (
          <NeedsActivity />
        ) : (
          <CreateApprovalForm workspace={workspace} />
        )}
      </HermesSection>
    </div>
  );
}

function CreateEvidenceForm({ workspace }: TabProps) {
  const gt = useGT();
  const m = useMessages();
  const { roadmap } = workspace;
  const options = nodeOptions(roadmap);
  // The criteria on offer are those of the activity chosen in the same form.
  const [chosenNode, setChosenNode] = useState(options[0]?.value ?? "");
  const criteria =
    roadmap.nodes.find(({ record }) => record.id === chosenNode)?.record.criteria ?? [];
  return (
    <HermesForm
      label={gt`Register evidence`}
      submit={<T>Register evidence</T>}
      busy={workspace.busy}
      onSend={async (form) => {
        const criterion = formText(form, "criterion");
        const data = {
          node: formText(form, "node"),
          type: formText(form, "type"),
          title: formText(form, "title"),
          author: formText(form, "author"),
          submitted: formChecked(form, "submitted"),
          ...(criterion === "" ? {} : { criterion }),
          ...editedTexts(form, { ref: "" }),
        };
        const created = await workspace.write("evidence-create", (base) =>
          workspace.rpc.evidenceCreate({ ...base, data }),
        );
        if (created === null) return false;
        setChosenNode(options[0]?.value ?? "");
        return true;
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <HermesSelectField
          label={gt`Activity`}
          name="node"
          options={options}
          onValueChange={setChosenNode}
        />
        <HermesSelectField
          label={gt`Evidence type`}
          name="type"
          options={optionsFrom(EVIDENCE_TYPE_LABELS, m)}
        />
      </div>
      <HermesTextField label={gt`Title`} name="title" required />
      <div className="grid gap-3 sm:grid-cols-2">
        <HermesTextField label={gt`Author`} name="author" required />
        <HermesTextField label={gt`Reference`} name="ref" />
      </div>
      <HermesSelectField
        key={chosenNode}
        label={gt`Criterion`}
        name="criterion"
        options={[
          { value: "", text: gt`None` },
          ...criteria.map(({ id, text }) => ({ value: id, text })),
        ]}
      />
      <HermesCheckboxField
        label={gt`Part of the submitted delivery`}
        name="submitted"
        defaultChecked
      />
    </HermesForm>
  );
}

export function HermesEvidenceTab({ workspace }: TabProps) {
  const gt = useGT();
  const m = useMessages();
  const { roadmap, busy } = workspace;
  const git = useProjectRead(workspace.rpc, roadmap.projectId, readGitEvidence);
  const terminals = useProjectRead(workspace.rpc, roadmap.projectId, readTerminalEvidence);
  const policies = useProjectRead(workspace.rpc, roadmap.projectId, readRuntimePolicies);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <HermesSection heading={<T>Git observation</T>}>
        {git.loaded.status !== "ready" ? (
          <ReadPending loaded={git.loaded} onRetry={git.retry} />
        ) : git.loaded.value.evidence.length === 0 ? (
          <Muted>
            <T>No Git observation.</T>
          </Muted>
        ) : (
          <ul aria-label={gt`Git observation`} className="flex flex-col gap-3">
            {git.loaded.value.evidence.map(({ record }) => (
              <li key={record.id} className="rounded-lg border border-border p-3">
                <HermesFact label={<T>Worktree</T>}>{record.worktreePath}</HermesFact>
                <HermesFact label={<T>HEAD</T>}>{record.headSha ?? ""}</HermesFact>
                <HermesFact label={<T>Origin</T>}>{record.sourceRef}</HermesFact>
                <HermesFact label={<T>Readable</T>}>{record.readable ? "yes" : "no"}</HermesFact>
              </li>
            ))}
          </ul>
        )}
      </HermesSection>
      <HermesSection heading={<T>Terminal observation</T>}>
        {terminals.loaded.status !== "ready" ? (
          <ReadPending loaded={terminals.loaded} onRetry={terminals.retry} />
        ) : terminals.loaded.value.evidence.length === 0 ? (
          <Muted>
            <T>No terminal observation.</T>
          </Muted>
        ) : (
          <ul aria-label={gt`Terminal observation`} className="flex flex-col gap-3">
            {terminals.loaded.value.evidence.map(({ record }) => (
              <li key={record.id} className="rounded-lg border border-border p-3">
                <HermesFact label={<T>Terminal</T>}>{record.terminalId}</HermesFact>
                <HermesFact label={<T>Status</T>}>{record.status}</HermesFact>
                <HermesFact label={<T>Worktree</T>}>{record.worktreePath}</HermesFact>
              </li>
            ))}
          </ul>
        )}
      </HermesSection>
      <HermesSection heading={<T>Runtime ceiling</T>}>
        {policies.loaded.status !== "ready" ? (
          <ReadPending loaded={policies.loaded} onRetry={policies.retry} />
        ) : policies.loaded.value.policies.length === 0 ? (
          <Muted>
            <T>No runtime observation.</T>
          </Muted>
        ) : (
          <ul aria-label={gt`Runtime ceiling`} className="flex flex-col gap-3">
            {policies.loaded.value.policies.map(({ record }) => (
              <li key={record.id} className="rounded-lg border border-border p-3">
                <HermesFact label={<T>Thread</T>}>{record.threadId}</HermesFact>
                <HermesFact label={<T>Mode</T>}>{record.observedMode}</HermesFact>
                <HermesFact label={<T>Ceiling</T>}>{record.ceiling}</HermesFact>
              </li>
            ))}
          </ul>
        )}
      </HermesSection>
      <HermesSection heading={<T>Evidence</T>}>
        {roadmap.evidence.length === 0 ? (
          <Muted>
            <T>No evidence.</T>
          </Muted>
        ) : (
          <ul aria-label={gt`Evidence`} className="flex flex-col gap-3">
            {roadmap.evidence.map(({ record }) => (
              <li
                key={record.id}
                data-testid={`hermes-evidence-${record.id}`}
                className="flex min-w-0 flex-col gap-3 rounded-lg border border-border p-3"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <RecordTitle>{record.title}</RecordTitle>
                  <Badge
                    variant={
                      record.verification === "verified"
                        ? "success"
                        : record.verification === "imported"
                          ? "info"
                          : "outline"
                    }
                  >
                    {m(VERIFICATION_LABELS[record.verification])}
                  </Badge>
                  <Badge variant="outline">
                    {record.submitted === false ? (
                      <T context="evidence outside the submitted delivery">Incidental</T>
                    ) : (
                      <T context="evidence that is part of the delivery">Submitted</T>
                    )}
                  </Badge>
                </div>
                <dl className="flex flex-col gap-1">
                  <HermesFact label={<T>Type</T>}>
                    {labelFor(EVIDENCE_TYPE_LABELS, record.type, m)}
                  </HermesFact>
                  <HermesFact label={<T>Activity</T>}>{nodeName(roadmap, record.node)}</HermesFact>
                  <HermesFact label={<T>Author</T>}>{record.author}</HermesFact>
                  <HermesFact label={<T>Origin</T>}>{record.origin}</HermesFact>
                  <HermesFact label={<T>Reference</T>}>{record.ref}</HermesFact>
                  <HermesFact label={<T>Verified by</T>}>{record.verifiedBy}</HermesFact>
                  <HermesFact label={<T>Verified at</T>}>
                    {record.verifiedAt === undefined ? null : (
                      <HermesDate value={record.verifiedAt} />
                    )}
                  </HermesFact>
                </dl>
                <div className="flex flex-wrap items-start gap-2">
                  {record.verification === "verified" ? null : (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      aria-label={gt`Verify evidence ${{ title: record.title }}`}
                      onClick={() =>
                        void workspace.write("evidence-verify", (base) =>
                          workspace.rpc.evidenceVerify({ ...base, id: record.id }),
                        )
                      }
                    >
                      <T>Verify evidence</T>
                    </Button>
                  )}
                  <HermesConfirm
                    targetKey={`${roadmap.projectId}:${roadmap.lineageId}:${roadmap.revision}:${record.id}`}
                    trigger={<T>Delete evidence</T>}
                    triggerLabel={gt`Delete evidence ${{ title: record.title }}`}
                    question={
                      <T>
                        Delete this evidence? If it is part of the delivery, the activity loses its
                        review and approval.
                      </T>
                    }
                    confirm={<T>Delete permanently</T>}
                    busy={busy}
                    onConfirm={() =>
                      void workspace.write("evidence-delete", (base) =>
                        workspace.rpc.evidenceDelete({ ...base, id: record.id }),
                      )
                    }
                  />
                </div>
              </li>
            ))}
          </ul>
        )}
      </HermesSection>
      <HermesSection heading={<T>New evidence</T>}>
        {roadmap.nodes.length === 0 ? (
          <NeedsActivity />
        ) : (
          <CreateEvidenceForm workspace={workspace} />
        )}
      </HermesSection>
    </div>
  );
}

const NEW_DECISION = {
  category: "",
  context: "",
  problem: "",
  why: "",
  consequence: "",
  alternatives: [],
  rejected: [],
  risks: [],
};

type DecisionText = Pick<Decision, keyof typeof NEW_DECISION>;

/** What the shared decision fields hold that differs from what they first showed. */
const editedDecision = (form: FormData, shown: DecisionText) => {
  const { category, context, problem, why, consequence, alternatives, rejected, risks } = shown;
  return {
    ...editedTexts(form, { category, context, problem, why, consequence }),
    ...editedLines(form, { alternatives, rejected, risks }),
  };
};

function DecisionFields({ shown }: { readonly shown: DecisionText }) {
  const gt = useGT();
  return (
    <>
      <HermesTextField label={gt`Category`} name="category" defaultValue={shown.category} />
      <HermesTextField label={gt`Context`} name="context" defaultValue={shown.context} multiline />
      <HermesTextField label={gt`Problem`} name="problem" defaultValue={shown.problem} multiline />
      <HermesTextField
        label={gt`Alternatives, one per line`}
        name="alternatives"
        defaultValue={linesValue(shown.alternatives)}
        multiline
      />
      <HermesTextField
        label={gt`Rejected alternatives, one per line`}
        name="rejected"
        defaultValue={linesValue(shown.rejected)}
        multiline
      />
      <HermesTextField label={gt`Rationale`} name="why" defaultValue={shown.why} multiline />
      <HermesTextField
        label={gt`Consequences`}
        name="consequence"
        defaultValue={shown.consequence}
        multiline
      />
      <HermesTextField
        label={gt`Risks, one per line`}
        name="risks"
        defaultValue={linesValue(shown.risks)}
        multiline
      />
    </>
  );
}

const DECISION_STATUSES = [
  "Proposta",
  "Em análise",
  "Aprovada",
  "Rejeitada",
  "Substituída",
] as const;

function EditDecisionForm({ workspace, decision }: TabProps & { readonly decision: Decision }) {
  const gt = useGT();
  const m = useMessages();
  const reason = decision.reason ?? "";
  return (
    <HermesForm
      label={gt`Edit decision ${{ title: decision.title }}`}
      submit={<T>Save decision</T>}
      busy={workspace.busy}
      onSend={async (form) => {
        const status = DECISION_STATUSES.find((value) => value === formText(form, "status"));
        const patch = {
          ...editedTexts(form, { title: decision.title, reason }),
          ...editedDecision(form, decision),
          ...(status === undefined || status === decision.status ? {} : { status }),
        };
        if (Object.keys(patch).length === 0) return false;
        const saved = await workspace.write("decision-update", (base) =>
          workspace.rpc.decisionsUpdate({ ...base, id: decision.id, patch }),
        );
        return saved !== null;
      }}
    >
      <HermesTextField label={gt`Title`} name="title" defaultValue={decision.title} required />
      <div className="grid gap-3 sm:grid-cols-2">
        <HermesSelectField
          label={gt`Decision status`}
          name="status"
          options={optionsFrom(DECISION_STATUS_LABELS, m)}
          defaultValue={decision.status}
        />
        <HermesTextField label={gt`Reason`} name="reason" defaultValue={reason} />
      </div>
      <DecisionFields shown={decision} />
    </HermesForm>
  );
}

function CreateDecisionForm({ workspace }: TabProps) {
  const gt = useGT();
  const { roadmap } = workspace;
  return (
    <HermesForm
      label={gt`Create decision`}
      submit={<T>Create decision</T>}
      busy={workspace.busy}
      onSend={async (form) => {
        const replaces = formText(form, "replaces");
        const data = {
          node: formText(form, "node"),
          title: formText(form, "title"),
          ...editedDecision(form, NEW_DECISION),
          ...(replaces === "" ? {} : { replaces }),
        };
        const created = await workspace.write("decision-create", (base) =>
          workspace.rpc.decisionsCreate({ ...base, data }),
        );
        return created !== null;
      }}
    >
      <HermesTextField label={gt`Title`} name="title" required />
      <div className="grid gap-3 sm:grid-cols-2">
        <HermesSelectField label={gt`Activity`} name="node" options={nodeOptions(roadmap)} />
        <HermesSelectField
          label={gt`Replaces decision`}
          name="replaces"
          options={[
            { value: "", text: gt`None` },
            ...roadmap.decisions.map(({ record }) => ({ value: record.id, text: record.title })),
          ]}
        />
      </div>
      <DecisionFields shown={NEW_DECISION} />
    </HermesForm>
  );
}

export function HermesDecisionsTab({ workspace }: TabProps) {
  const gt = useGT();
  const m = useMessages();
  const { roadmap } = workspace;
  const decisionTitle = (id: string | null | undefined) =>
    roadmap.decisions.find(({ record }) => record.id === id)?.record.title ?? id;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <HermesSection heading={<T>Decisions</T>}>
        {roadmap.decisions.length === 0 ? (
          <Muted>
            <T>No decisions.</T>
          </Muted>
        ) : (
          <ul aria-label={gt`Decisions`} className="flex flex-col gap-3">
            {roadmap.decisions.map(({ record, revision }) => (
              <li
                key={record.id}
                data-testid={`hermes-decision-${record.id}`}
                className="flex min-w-0 flex-col gap-3 rounded-lg border border-border p-3"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <RecordTitle>{record.title}</RecordTitle>
                  <Badge
                    variant={
                      record.status === "Aprovada"
                        ? "success"
                        : record.status === "Rejeitada"
                          ? "error"
                          : "outline"
                    }
                  >
                    {m(DECISION_STATUS_LABELS[record.status])}
                  </Badge>
                </div>
                <dl className="flex flex-col gap-1">
                  <HermesFact label={<T>Activity</T>}>{nodeName(roadmap, record.node)}</HermesFact>
                  <HermesFact label={<T>Category</T>}>{record.category}</HermesFact>
                  <HermesFact label={<T>Proposed by</T>}>{record.proposer}</HermesFact>
                  <HermesFact label={<T>Approved by</T>}>{record.approver}</HermesFact>
                  <HermesFact label={<T>Effective since</T>}>
                    {record.effective === null ? null : <HermesDate value={record.effective} />}
                  </HermesFact>
                  <HermesFact label={<T>Replaces</T>}>{decisionTitle(record.replaces)}</HermesFact>
                  <HermesFact label={<T>Replaced by</T>}>
                    {decisionTitle(record.supersededBy)}
                  </HermesFact>
                  <HermesFact label={<T>Context</T>}>{record.context}</HermesFact>
                  <HermesFact label={<T>Problem</T>}>{record.problem}</HermesFact>
                  <HermesFact label={<T>Rationale</T>}>{record.why}</HermesFact>
                  <HermesFact label={<T>Reason</T>}>{record.reason}</HermesFact>
                </dl>
                <details className="text-sm">
                  <summary className="cursor-pointer font-medium">
                    <T>Edit decision</T>
                  </summary>
                  <div className="pt-3">
                    <EditDecisionForm key={revision} workspace={workspace} decision={record} />
                  </div>
                </details>
              </li>
            ))}
          </ul>
        )}
      </HermesSection>
      <HermesSection heading={<T>New decision</T>}>
        {roadmap.nodes.length === 0 ? (
          <NeedsActivity />
        ) : (
          <CreateDecisionForm workspace={workspace} />
        )}
      </HermesSection>
    </div>
  );
}

const MILESTONE_APPROVALS = ["not_required", "awaiting", "approved", "rejected"] as const;

function MilestoneFields({
  roadmap,
  shown,
}: {
  readonly roadmap: Roadmap;
  readonly shown?: Milestone;
}) {
  const gt = useGT();
  const m = useMessages();
  const members = new Set(shown?.members);
  return (
    <>
      <HermesTextField
        label={gt`Milestone title`}
        name="title"
        defaultValue={shown?.title ?? ""}
        required
      />
      <HermesTextField
        label={gt`Description`}
        name="description"
        defaultValue={shown?.description ?? ""}
        multiline
      />
      <div className="grid gap-3 sm:grid-cols-3">
        <HermesSelectField
          label={gt`Activity`}
          name="node"
          options={[{ value: "", text: gt`None` }, ...nodeOptions(roadmap)]}
          defaultValue={shown?.node ?? ""}
        />
        <HermesTextField
          label={gt`Due date`}
          name="due"
          type="date"
          defaultValue={dateInputValue(shown?.due)}
        />
        <HermesSelectField
          label={gt`Milestone approval`}
          name="approval"
          options={optionsFrom(APPROVAL_LABELS, m)}
          defaultValue={shown?.approval ?? "not_required"}
        />
      </div>
      {roadmap.nodes.length === 0 ? null : (
        <fieldset className="flex flex-col gap-2">
          <legend className="font-medium text-sm">
            <T>Milestone activities</T>
          </legend>
          {roadmap.nodes.map(({ record }) => (
            <label key={record.id} className="flex min-w-0 items-center gap-2 text-sm">
              <input
                type="checkbox"
                name="members"
                value={record.id}
                defaultChecked={members.has(record.id)}
                className="size-4 accent-primary"
              />
              <span dir="auto" className="min-w-0 wrap-anywhere">
                {record.title}
              </span>
            </label>
          ))}
        </fieldset>
      )}
    </>
  );
}

function CreateMilestoneForm({ workspace }: TabProps) {
  const gt = useGT();
  return (
    <HermesForm
      label={gt`Create milestone`}
      submit={<T>Create milestone</T>}
      busy={workspace.busy}
      onSend={async (form) => {
        const node = formText(form, "node");
        const due = formText(form, "due");
        const approval = MILESTONE_APPROVALS.find((value) => value === formText(form, "approval"));
        const data = {
          title: formText(form, "title"),
          members: formChoices(form, "members"),
          ...editedTexts(form, { description: "" }),
          ...(node === "" ? {} : { node }),
          ...(due === "" ? {} : { due }),
          ...(approval === undefined ? {} : { approval }),
        };
        const created = await workspace.write("milestone-create", (base) =>
          workspace.rpc.milestonesCreate({ ...base, data }),
        );
        return created !== null;
      }}
    >
      <MilestoneFields roadmap={workspace.roadmap} />
    </HermesForm>
  );
}

function EditMilestoneForm({ workspace, milestone }: TabProps & { readonly milestone: Milestone }) {
  const gt = useGT();
  const members = milestone.members ?? [];
  return (
    <HermesForm
      label={gt`Edit milestone ${{ title: milestone.title }}`}
      submit={<T>Save milestone</T>}
      busy={workspace.busy}
      onSend={async (form) => {
        const node = formText(form, "node");
        const due = formText(form, "due");
        const approval = MILESTONE_APPROVALS.find((value) => value === formText(form, "approval"));
        const chosen = formChoices(form, "members");
        const sameMembers =
          chosen.length === members.length && chosen.every((id) => members.includes(id));
        const patch = {
          ...editedTexts(form, {
            title: milestone.title,
            description: milestone.description ?? "",
          }),
          ...(formEdited(form, "node", milestone.node ?? "")
            ? { node: node === "" ? null : node }
            : {}),
          ...(formEdited(form, "due", dateInputValue(milestone.due))
            ? { due: due === "" ? null : due }
            : {}),
          ...(approval === undefined || approval === milestone.approval ? {} : { approval }),
          ...(sameMembers ? {} : { members: chosen }),
        };
        if (Object.keys(patch).length === 0) return false;
        const saved = await workspace.write("milestone-update", (base) =>
          workspace.rpc.milestonesUpdate({ ...base, id: milestone.id, patch }),
        );
        return saved !== null;
      }}
    >
      <MilestoneFields roadmap={workspace.roadmap} shown={milestone} />
    </HermesForm>
  );
}

export function HermesMilestonesTab({ workspace }: TabProps) {
  const gt = useGT();
  const m = useMessages();
  const { roadmap, busy } = workspace;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <HermesSection heading={<T>Milestones</T>}>
        {roadmap.milestones.length === 0 ? (
          <Muted>
            <T>No milestones.</T>
          </Muted>
        ) : (
          <ul aria-label={gt`Milestones`} className="flex flex-col gap-3">
            {roadmap.milestones.map(({ record, revision }) => (
              <li
                key={record.id}
                data-testid={`hermes-milestone-${record.id}`}
                className="flex min-w-0 flex-col gap-3 rounded-lg border border-border p-3"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <RecordTitle>{record.title}</RecordTitle>
                  <Badge variant={record.approval === "approved" ? "success" : "outline"}>
                    {m(APPROVAL_LABELS[record.approval])}
                  </Badge>
                </div>
                <dl className="flex flex-col gap-1">
                  <HermesFact label={<T>Description</T>}>{record.description}</HermesFact>
                  <HermesFact label={<T>Due date</T>}>
                    {record.due ? <HermesDate value={record.due} /> : null}
                  </HermesFact>
                  <HermesFact label={<T>Activity</T>}>
                    {record.node === null ? null : nodeName(roadmap, record.node)}
                  </HermesFact>
                  <HermesFact label={<T>Milestone activities</T>}>
                    {linesValue(record.members?.map((id) => nodeName(roadmap, id)))}
                  </HermesFact>
                </dl>
                <details className="text-sm">
                  <summary className="cursor-pointer font-medium">
                    <T>Edit milestone</T>
                  </summary>
                  <div className="pt-3">
                    <EditMilestoneForm key={revision} workspace={workspace} milestone={record} />
                  </div>
                </details>
                <HermesConfirm
                  targetKey={`${roadmap.projectId}:${roadmap.lineageId}:${roadmap.revision}:${record.id}`}
                  trigger={<T>Delete milestone</T>}
                  triggerLabel={gt`Delete milestone ${{ title: record.title }}`}
                  question={<T>Delete this milestone? Its activities stay in the roadmap.</T>}
                  confirm={<T>Delete permanently</T>}
                  busy={busy}
                  onConfirm={() =>
                    void workspace.write("milestone-delete", (base) =>
                      workspace.rpc.milestonesDelete({ ...base, id: record.id }),
                    )
                  }
                />
              </li>
            ))}
          </ul>
        )}
      </HermesSection>
      <HermesSection heading={<T>New milestone</T>}>
        <CreateMilestoneForm workspace={workspace} />
      </HermesSection>
    </div>
  );
}

type Loaded<A> =
  | { readonly status: "loading" }
  | { readonly status: "failed" }
  | { readonly status: "ready"; readonly value: A };

export type ProjectRead<A> = (rpc: HermesClient, projectId: string) => Promise<A>;

const settle = <A,>(reading: Promise<A>): Promise<Loaded<A>> =>
  reading.then(
    (value) => ({ status: "ready", value }),
    () => ({ status: "failed" }),
  );

/** Reads something the roadmap leaves out. `run` must be a constant, not a closure. */
export function useProjectRead<A>(rpc: HermesClient, projectId: string, run: ProjectRead<A>) {
  const [loaded, setLoaded] = useState<Loaded<A>>({ status: "loading" });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Asks the server for the records of the project on screen.
  useEffect(() => {
    let current = true;
    void settle(run(rpc, projectId)).then((next) => {
      if (current) setLoaded(next);
    });
    return () => {
      current = false;
    };
  }, [rpc, projectId, run]);
  const retry = () => {
    setLoaded({ status: "loading" });
    void settle(run(rpc, projectId)).then(setLoaded);
  };
  return { loaded, setLoaded, retry };
}

/** Shown while a read is under way or after it failed. */
export function ReadPending({
  loaded,
  onRetry,
}: {
  readonly loaded: Loaded<unknown>;
  readonly onRetry: () => void;
}) {
  if (loaded.status === "loading") return <Spinner size="md" tone="muted" />;
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Muted>
        <T>These records could not be loaded.</T>
      </Muted>
      <Button size="sm" variant="outline" onClick={onRetry}>
        <T>Try again</T>
      </Button>
    </div>
  );
}

const EVENTS_PER_PAGE = 50;
const readEvents: ProjectRead<HermesOutput<"eventsList">> = (rpc, projectId) =>
  rpc.eventsList({ projectId, limit: EVENTS_PER_PAGE });
const readSnapshots: ProjectRead<HermesOutput<"snapshotsList">> = (rpc, projectId) =>
  rpc.snapshotsList({ projectId });
const readGitEvidence: ProjectRead<HermesOutput<"gitEvidenceList">> = (rpc, projectId) =>
  rpc.gitEvidenceList({ projectId });
const readTerminalEvidence: ProjectRead<HermesOutput<"terminalEvidenceList">> = (rpc, projectId) =>
  rpc.terminalEvidenceList({ projectId });
const readRuntimePolicies: ProjectRead<HermesOutput<"runtimePolicyGet">> = (rpc, projectId) =>
  rpc.runtimePolicyGet({ projectId });

function EventHistory({ workspace }: TabProps) {
  const gt = useGT();
  const m = useMessages();
  const { rpc, roadmap, busy } = workspace;
  const { projectId } = roadmap;
  const { loaded, setLoaded, retry } = useProjectRead(rpc, projectId, readEvents);
  if (loaded.status !== "ready") return <ReadPending loaded={loaded} onRetry={retry} />;
  const { events, nextCursor } = loaded.value;
  const loadMore = async (cursor: string) => {
    const page = await workspace.read(() =>
      rpc.eventsList({ projectId, cursor, limit: EVENTS_PER_PAGE }),
    );
    if (page === null) return;
    setLoaded({
      status: "ready",
      value: { events: [...events, ...page.events], nextCursor: page.nextCursor },
    });
  };
  return (
    <>
      {events.length === 0 ? (
        <Muted>
          <T>No events.</T>
        </Muted>
      ) : (
        <ol aria-label={gt`Project history`} className="flex flex-col gap-3">
          {events.map((event) => (
            <li
              key={event.id}
              className="flex min-w-0 flex-col gap-2 rounded-lg border border-border p-3"
            >
              <div className="flex flex-wrap items-center gap-2">
                <RecordTitle>{event.title}</RecordTitle>
                <Badge size="sm" variant={event.nature === "human_decision" ? "info" : "outline"}>
                  {m(EVENT_NATURE_LABELS[event.nature])}
                </Badge>
              </div>
              <dl className="flex flex-col gap-1">
                <HermesFact label={<T>Date</T>}>
                  <HermesDate value={event.date} />
                </HermesFact>
                <HermesFact label={<T>By</T>}>{event.by}</HermesFact>
                <HermesFact label={<T context="where a history event came from">Source</T>}>
                  {event.source}
                </HermesFact>
                <HermesFact label={<T>Before</T>}>{event.before}</HermesFact>
                <HermesFact label={<T>After</T>}>{event.after}</HermesFact>
                <HermesFact label={<T>Reason</T>}>{event.reason}</HermesFact>
              </dl>
            </li>
          ))}
        </ol>
      )}
      {nextCursor === null ? null : (
        <div>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void loadMore(nextCursor)}
          >
            <T>Load more events</T>
          </Button>
        </div>
      )}
    </>
  );
}

function SnapshotList({ workspace }: TabProps) {
  const gt = useGT();
  const { rpc, roadmap } = workspace;
  const { loaded, retry } = useProjectRead(rpc, roadmap.projectId, readSnapshots);
  if (loaded.status !== "ready") return <ReadPending loaded={loaded} onRetry={retry} />;
  const { snapshots } = loaded.value;
  if (snapshots.length === 0) {
    return (
      <Muted>
        <T>No snapshots.</T>
      </Muted>
    );
  }
  return (
    <ul aria-label={gt`Snapshots`} className="flex flex-col gap-3">
      {snapshots.map(({ record }) => (
        <li
          key={record.id}
          className="flex min-w-0 flex-col gap-2 rounded-lg border border-border p-3"
        >
          <RecordTitle>{record.label}</RecordTitle>
          <dl className="flex flex-col gap-1">
            <HermesFact label={<T>Date</T>}>
              <HermesDate value={record.date} />
            </HermesFact>
            <HermesFact label={<T>Execution</T>}>
              {`${shownPercent(record.metrics.execution)}%`}
            </HermesFact>
            <HermesFact label={<T>Weighted completion</T>}>
              {`${shownCompletion(record.metrics)}%`}
            </HermesFact>
            <HermesFact label={<T>Formally complete activities</T>}>
              {record.metrics.done}/{record.metrics.count}
            </HermesFact>
            <HermesFact label={<T>Blocked activities</T>}>{record.metrics.blocked}</HermesFact>
          </dl>
        </li>
      ))}
    </ul>
  );
}

function BackupsSection({ workspace }: TabProps) {
  const gt = useGT();
  const id = useId();
  const { rpc, roadmap, busy } = workspace;
  const { projectId, lineageId, revision } = roadmap;
  const [backupId, setBackupId] = useState("");
  const [created, setCreated] = useState<HermesOutput<"backupCreate"> | null>(null);
  const [checked, setChecked] = useState<{
    /** The backup that was asked about. The manifest that was found may name another one. */
    readonly target: string;
    readonly result: HermesOutput<"backupVerify">;
  } | null>(null);
  const [restored, setRestored] = useState<HermesOutput<"backupRestore"> | null>(null);
  const target = backupId.trim();
  // Only the newest check of the backup named in the field may answer for it.
  const verifySeqRef = useRef(0);

  const setBackupTarget = (next: string) => {
    verifySeqRef.current += 1;
    setChecked(null);
    setBackupId(next);
  };
  const create = async () => {
    const manifest = await workspace.write("backup-create", (base) => rpc.backupCreate(base));
    if (manifest === null) return;
    setCreated(manifest);
    setBackupTarget(manifest.backupId);
  };
  const verify = async () => {
    const seq = verifySeqRef.current + 1;
    verifySeqRef.current = seq;
    const verifiedTarget = target;
    setChecked(null);
    const result = await workspace.read(
      () => rpc.backupVerify({ projectId, backupId: verifiedTarget }),
      () => verifySeqRef.current === seq,
    );
    if (result !== null) setChecked({ target: verifiedTarget, result });
  };
  const verification = checked?.target === target ? checked.result : null;
  const refused = verification !== null && !verification.valid;
  // What the restore question names is exactly what its button restores.
  const restoreTarget = target;
  const restore = async () => {
    const report = await workspace.write("backup-restore", (base) =>
      rpc.backupRestore({
        ...base,
        projectId,
        lineageId,
        expectedRevision: revision,
        backupId: restoreTarget,
      }),
    );
    if (report !== null) setRestored(report);
  };

  return (
    <HermesSection heading={<T>Backups</T>}>
      <div>
        <Button size="sm" disabled={busy} onClick={() => void create()}>
          <T>Create backup</T>
        </Button>
      </div>
      {created === null ? null : (
        <dl data-testid="hermes-backup-created" className="flex flex-col gap-1">
          <HermesFact label={<T>Backup created</T>}>{created.backupId}</HermesFact>
          <HermesFact label={<T>Project revision</T>}>{created.revision}</HermesFact>
          <HermesFact label={<T>SHA-256 hash</T>}>{created.sha256}</HermesFact>
        </dl>
      )}
      <form
        aria-label={gt`Verify backup`}
        className="flex min-w-0 flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (target !== "" && !busy) void verify();
        }}
      >
        <div className="flex min-w-0 flex-col gap-1.5">
          <Label htmlFor={id}>
            <T>Backup ID</T>
          </Label>
          <Input
            nativeInput
            id={id}
            value={backupId}
            onChange={(event) => setBackupTarget(event.currentTarget.value)}
          />
        </div>
        <div>
          <Button type="submit" size="sm" variant="outline" disabled={busy || target === ""}>
            <T>Verify backup</T>
          </Button>
        </div>
      </form>
      {verification === null ? null : (
        <div data-testid="hermes-backup-verification" className="flex flex-col gap-2">
          <div>
            <Badge variant={verification.valid ? "success" : "error"}>
              {verification.valid ? <T>Backup is valid</T> : <T>Backup is not valid</T>}
            </Badge>
          </div>
          <dl className="flex flex-col gap-1">
            <HermesFact label={<T>Backup ID</T>}>{verification.manifest.backupId}</HermesFact>
            <HermesFact label={<T>Date</T>}>
              <HermesDate value={verification.manifest.createdAt} />
            </HermesFact>
            <HermesFact label={<T>SHA-256 hash</T>}>{verification.manifest.sha256}</HermesFact>
            <HermesFact label={<T>Problems found</T>}>
              {linesValue(verification.problems)}
            </HermesFact>
          </dl>
          {refused ? (
            <Muted>
              <T>A backup that failed its check cannot be restored.</T>
            </Muted>
          ) : null}
        </div>
      )}
      <HermesConfirm
        targetKey={`${projectId}:${lineageId}:${revision}:${restoreTarget}`}
        trigger={<T>Restore backup</T>}
        triggerLabel={gt`Restore backup`}
        question={
          <T>
            Restoring backup <Var>{restoreTarget}</Var> replaces the current state of the project{" "}
            <Var>{roadmap.project.name}</Var> and starts a new lineage. Windows still open on the
            current lineage must reload before they can save.
          </T>
        }
        confirm={<T>Restore and reload</T>}
        busy={busy || target === "" || refused}
        onConfirm={() => void restore()}
      />
      {restored === null ? null : (
        <Alert role="status" variant="success" data-testid="hermes-backup-restored">
          <AlertTitle>
            <T>Backup restored</T>
          </AlertTitle>
          <AlertDescription>
            <T>
              The project now follows lineage <Var>{restored.lineageId}</Var>.
            </T>
          </AlertDescription>
        </Alert>
      )}
    </HermesSection>
  );
}

export function HermesHistoryTab({ workspace }: TabProps) {
  const gt = useGT();
  // Any write adds events, so a new revision or lineage reads both lists again.
  const version = `${workspace.roadmap.lineageId}:${workspace.roadmap.revision}`;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <BackupsSection workspace={workspace} />
      <HermesSection heading={<T>Snapshots</T>}>
        <SnapshotList key={version} workspace={workspace} />
        <HermesForm
          label={gt`Create snapshot`}
          submit={<T>Create snapshot</T>}
          busy={workspace.busy}
          onSend={async (form) => {
            const created = await workspace.write("snapshot-create", (base) =>
              workspace.rpc.snapshotsCreate({
                ...base,
                data: { label: formText(form, "label") },
              }),
            );
            return created !== null;
          }}
        >
          <HermesTextField label={gt`Snapshot label`} name="label" required />
        </HermesForm>
      </HermesSection>
      <HermesSection heading={<T>Project history</T>}>
        <EventHistory key={version} workspace={workspace} />
      </HermesSection>
    </div>
  );
}
