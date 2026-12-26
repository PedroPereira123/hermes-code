import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";

import {
  dateInputValue,
  editedTexts,
  formChecked,
  formEdited,
  formNumber,
  formText,
} from "./hermesForm";
import {
  HermesCheckboxField,
  HermesConfirm,
  HermesDate,
  HermesFact,
  HermesForm,
  type HermesOption,
  HermesSection,
  HermesSelectField,
  HermesTextField,
  type HermesWorkspace,
} from "./HermesFormControls";
import { APPROVAL_LABELS, EXECUTION_LABELS, optionsFrom, REVIEW_LABELS } from "./hermesLabels";
import { HermesProgressBadges } from "./HermesProgressBadges";
import { createIdempotencyKey, type HermesClient, type HermesOutput } from "./hermesRpc";

type Roadmap = HermesOutput<"roadmapGet">;
type NodeEntry = Roadmap["nodes"][number];
type NodeRecord = NodeEntry["record"];
type NodePatch = Parameters<HermesClient["nodesUpdate"]>[0]["patch"];
type Criterion = NonNullable<NodeRecord["criteria"]>[number];

const EXECUTIONS = ["not_started", "in_progress", "executed", "cancelled"] as const;
const REVIEWS = [
  "not_requested",
  "awaiting",
  "in_review",
  "approved",
  "changes_requested",
] as const;
// The other two approval states come only from a verdict on an approval request.
const REQUESTABLE_APPROVALS = ["not_required", "awaiting"] as const;

/** Every node of the project as select options, for forms that point at one. */
export const nodeOptions = (roadmap: Roadmap): ReadonlyArray<HermesOption> =>
  roadmap.nodes.map(({ record }) => ({ value: record.id, text: record.title }));

const nodeName = (roadmap: Roadmap, id: string) =>
  roadmap.nodes.find(({ record }) => record.id === id)?.record.title ?? id;

/**
 * The server takes the execution of a group from its children, unless the group is cancelled. Its
 * own field then says nothing, and "Not started" next to 100% would contradict the figure.
 */
function NodeStateBadges({
  record,
  hasChildren,
}: {
  readonly record: NodeRecord;
  readonly hasChildren: boolean;
}) {
  const m = useMessages();
  return (
    <div className="flex flex-wrap gap-1.5">
      {hasChildren && record.execution !== "cancelled" ? null : (
        <Badge size="sm" variant="outline">
          {m(EXECUTION_LABELS[record.execution])}
        </Badge>
      )}
      <Badge size="sm" variant={record.review === "approved" ? "info" : "outline"}>
        {m(REVIEW_LABELS[record.review])}
      </Badge>
      <Badge
        size="sm"
        variant={
          record.approval === "approved"
            ? "success"
            : record.approval === "rejected"
              ? "error"
              : record.approval === "awaiting"
                ? "warning"
                : "outline"
        }
      >
        {m(APPROVAL_LABELS[record.approval])}
      </Badge>
      {record.requiresReview === true ? (
        <Badge size="sm" variant="outline">
          <T>Review required</T>
        </Badge>
      ) : null}
      {record.blocked === null ? null : (
        <Badge size="sm" variant="error">
          <T context="state of a roadmap activity">Blocked</T>
        </Badge>
      )}
      {record.reviewStale ? (
        <Badge size="sm" variant="warning">
          <T>Review out of date</T>
        </Badge>
      ) : null}
    </div>
  );
}

function RoadmapBranch({
  entries,
  childrenOf,
  selectedId,
  onSelect,
}: {
  readonly entries: ReadonlyArray<NodeEntry>;
  readonly childrenOf: ReadonlyMap<string, ReadonlyArray<NodeEntry>>;
  readonly selectedId: string | null;
  readonly onSelect: (id: string) => void;
}) {
  return (
    <ul className="flex min-w-0 flex-col gap-2">
      {entries.map((entry) => {
        const { record } = entry;
        const children = childrenOf.get(record.id) ?? [];
        return (
          <li key={record.id} className="flex min-w-0 flex-col gap-2">
            <div
              data-testid={`hermes-node-${record.id}`}
              className="flex min-w-0 flex-col gap-2 rounded-lg border border-border p-3"
            >
              <Button
                size="sm"
                variant={record.id === selectedId ? "secondary" : "ghost"}
                aria-pressed={record.id === selectedId}
                className="max-w-full self-start"
                onClick={() => onSelect(record.id)}
              >
                <span dir="auto" className="truncate">
                  {record.title}
                </span>
              </Button>
              <NodeStateBadges record={record} hasChildren={children.length > 0} />
              <HermesProgressBadges compact progress={entry.progress} />
            </div>
            {children.length > 0 ? (
              <div className="border-border border-s ps-4">
                <RoadmapBranch
                  entries={children}
                  childrenOf={childrenOf}
                  selectedId={selectedId}
                  onSelect={onSelect}
                />
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function CreateNodeForm({ workspace }: { readonly workspace: HermesWorkspace }) {
  const gt = useGT();
  const { roadmap } = workspace;
  return (
    <HermesForm
      label={gt`Create activity`}
      submit={<T>Create activity</T>}
      busy={workspace.busy}
      onSend={async (form) => {
        const description = formText(form, "description");
        const weight = formNumber(form, "weight");
        const priority = formNumber(form, "priority");
        const due = formText(form, "due");
        const data = {
          title: formText(form, "title"),
          parent: formText(form, "parent"),
          requiresReview: formChecked(form, "requiresReview"),
          ...(description === "" ? {} : { description }),
          ...(weight === null ? {} : { weight }),
          ...(priority === null ? {} : { priority }),
          ...(due === "" ? {} : { due }),
        };
        const created = await workspace.write("node-create", (base) =>
          workspace.rpc.nodesCreate({ ...base, data }),
        );
        return created !== null;
      }}
    >
      <HermesTextField label={gt`Activity title`} name="title" required />
      <HermesSelectField
        label={gt`Parent`}
        name="parent"
        options={[
          { value: roadmap.projectId, text: roadmap.project.name },
          ...nodeOptions(roadmap),
        ]}
      />
      <HermesTextField label={gt`Activity description`} name="description" multiline />
      <div className="grid gap-3 sm:grid-cols-3">
        <HermesTextField label={gt`Weight`} name="weight" type="number" step="any" min="0.001" />
        <HermesTextField label={gt`Priority`} name="priority" type="number" step="any" />
        <HermesTextField label={gt`Due date`} name="due" type="date" />
      </div>
      <HermesCheckboxField label={gt`Requires review`} name="requiresReview" />
    </HermesForm>
  );
}

/** A patch that needs a new id is a function, so a failure to make one is shown as any other. */
type UpdateNode = (patch: NodePatch | (() => NodePatch)) => Promise<boolean>;

function NodeContentForm({
  record,
  busy,
  onUpdate,
}: {
  readonly record: NodeRecord;
  readonly busy: boolean;
  readonly onUpdate: UpdateNode;
}) {
  const gt = useGT();
  const description = record.description ?? "";
  const weight = String(record.weight);
  const priority = record.priority === undefined ? "" : String(record.priority);
  const due = dateInputValue(record.due);
  return (
    <HermesForm
      label={gt`Edit activity`}
      submit={<T>Save activity</T>}
      busy={busy}
      onSend={async (form) => {
        const newWeight = formNumber(form, "weight");
        const newPriority = formNumber(form, "priority");
        const newDue = formText(form, "due");
        const requiresReview = formChecked(form, "requiresReview");
        const patch: NodePatch = {
          ...editedTexts(form, { title: record.title, description }),
          ...(formEdited(form, "weight", weight) && newWeight !== null
            ? { weight: newWeight }
            : {}),
          ...(formEdited(form, "priority", priority) && newPriority !== null
            ? { priority: newPriority }
            : {}),
          ...(formEdited(form, "due", due) ? { due: newDue === "" ? null : newDue } : {}),
          ...(requiresReview === (record.requiresReview === true) ? {} : { requiresReview }),
        };
        return Object.keys(patch).length > 0 && (await onUpdate(patch));
      }}
    >
      <HermesTextField label={gt`Title`} name="title" defaultValue={record.title} required />
      <HermesTextField
        label={gt`Description`}
        name="description"
        defaultValue={description}
        multiline
      />
      <div className="grid gap-3 sm:grid-cols-3">
        <HermesTextField
          label={gt`Weight`}
          name="weight"
          type="number"
          step="any"
          min="0.001"
          defaultValue={weight}
          required
        />
        <HermesTextField
          label={gt`Priority`}
          name="priority"
          type="number"
          step="any"
          defaultValue={priority}
        />
        <HermesTextField label={gt`Due date`} name="due" type="date" defaultValue={due} />
      </div>
      <HermesCheckboxField
        label={gt`Requires review`}
        name="requiresReview"
        defaultChecked={record.requiresReview === true}
      />
      <p className="text-muted-foreground text-xs">
        <T>
          Changing the title, the description, or the criteria can undo an earlier review and
          approval.
        </T>
      </p>
    </HermesForm>
  );
}

/** Execution, review, and approval change apart: the server keeps each as its own state. */
function NodeStateForms({
  record,
  busy,
  onUpdate,
}: {
  readonly record: NodeRecord;
  readonly busy: boolean;
  readonly onUpdate: UpdateNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const approval = REQUESTABLE_APPROVALS.find((value) => value === record.approval);
  return (
    <div className="grid gap-4 md:grid-cols-3">
      <HermesForm
        label={gt`Update execution`}
        submit={<T>Save execution</T>}
        busy={busy}
        onSend={async (form) => {
          const execution = EXECUTIONS.find((value) => value === formText(form, "execution"));
          return execution !== undefined && (await onUpdate({ execution }));
        }}
      >
        <HermesSelectField
          label={gt`Execution`}
          name="execution"
          options={optionsFrom(EXECUTION_LABELS, m)}
          defaultValue={record.execution}
        />
      </HermesForm>
      <HermesForm
        label={gt`Update review`}
        submit={<T>Save review</T>}
        busy={busy}
        onSend={async (form) => {
          const review = REVIEWS.find((value) => value === formText(form, "review"));
          return review !== undefined && (await onUpdate({ review }));
        }}
      >
        <HermesSelectField
          label={gt`Review`}
          name="review"
          options={optionsFrom(REVIEW_LABELS, m)}
          defaultValue={record.review}
        />
      </HermesForm>
      <HermesForm
        label={gt`Update approval requirement`}
        submit={<T>Save approval requirement</T>}
        busy={busy}
        onSend={async (form) => {
          const next = REQUESTABLE_APPROVALS.find((value) => value === formText(form, "approval"));
          return next !== undefined && (await onUpdate({ approval: next }));
        }}
      >
        <HermesSelectField
          label={gt`Approval requirement`}
          name="approval"
          options={REQUESTABLE_APPROVALS.map((value) => ({
            value,
            text: m(APPROVAL_LABELS[value]),
          }))}
          defaultValue={approval ?? "awaiting"}
        />
        <p className="text-muted-foreground text-xs">
          <T>Approving or rejecting happens in the Approvals tab.</T>
        </p>
      </HermesForm>
    </div>
  );
}

function NodeBlockForm({
  record,
  busy,
  onUpdate,
}: {
  readonly record: NodeRecord;
  readonly busy: boolean;
  readonly onUpdate: UpdateNode;
}) {
  const gt = useGT();
  if (record.blocked !== null) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <dl>
          <HermesFact label={<T>Block reason</T>}>{record.blocked.reason}</HermesFact>
        </dl>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void onUpdate({ blocked: null })}
        >
          <T>Unblock</T>
        </Button>
      </div>
    );
  }
  return (
    <HermesForm
      label={gt`Block activity`}
      submit={<T>Block activity</T>}
      busy={busy}
      onSend={(form) => onUpdate({ blocked: { reason: formText(form, "reason") } })}
    >
      <HermesTextField label={gt`Block reason`} name="reason" required />
    </HermesForm>
  );
}

function CriteriaEditor({
  record,
  busy,
  onUpdate,
}: {
  readonly record: NodeRecord;
  readonly busy: boolean;
  readonly onUpdate: UpdateNode;
}) {
  const gt = useGT();
  const criteria = record.criteria ?? [];
  const replace = (id: string, change: Partial<Criterion>) =>
    onUpdate({
      criteria: criteria.map((entry) => (entry.id === id ? { ...entry, ...change } : entry)),
    });
  return (
    <div className="flex flex-col gap-3">
      <h3 className="font-medium text-sm">
        <T>Acceptance criteria</T>
      </h3>
      <ul aria-label={gt`Acceptance criteria`} className="flex flex-col gap-3">
        {criteria.map((criterion) => (
          <li
            key={criterion.id}
            className="flex flex-col gap-2 rounded-lg border border-border p-3"
          >
            <div className="flex flex-wrap items-center gap-2">
              <Badge size="sm" variant={criterion.met ? "success" : "outline"}>
                {criterion.met ? <T>Criterion met</T> : <T>Criterion not met</T>}
              </Badge>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void replace(criterion.id, { met: !criterion.met })}
              >
                {criterion.met ? <T>Mark as not met</T> : <T>Mark as met</T>}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                aria-label={gt`Remove criterion ${{ text: criterion.text }}`}
                onClick={() =>
                  void onUpdate({ criteria: criteria.filter((entry) => entry.id !== criterion.id) })
                }
              >
                <T>Remove criterion</T>
              </Button>
            </div>
            <HermesForm
              label={gt`Edit criterion ${{ text: criterion.text }}`}
              submit={<T>Save criterion</T>}
              busy={busy}
              onSend={(form) =>
                replace(criterion.id, {
                  text: formText(form, "text"),
                  required: formChecked(form, "required"),
                })
              }
            >
              <HermesTextField
                label={gt`Criterion`}
                name="text"
                defaultValue={criterion.text}
                required
              />
              <HermesCheckboxField
                label={gt`Required for acceptance`}
                name="required"
                defaultChecked={criterion.required !== false}
              />
            </HermesForm>
          </li>
        ))}
      </ul>
      <HermesForm
        label={gt`Add criterion`}
        submit={<T>Add criterion</T>}
        busy={busy}
        onSend={(form) =>
          onUpdate(() => ({
            criteria: [
              ...criteria,
              {
                id: createIdempotencyKey("criterion"),
                text: formText(form, "text"),
                met: false,
                required: formChecked(form, "required"),
              },
            ],
          }))
        }
      >
        <HermesTextField label={gt`New criterion`} name="text" required />
        <HermesCheckboxField
          label={gt`New criterion is required for acceptance`}
          name="required"
          defaultChecked
        />
      </HermesForm>
    </div>
  );
}

function AcceptanceRecord({ record }: { readonly record: NodeRecord }) {
  const m = useMessages();
  const history = record.acceptanceHistory ?? [];
  if (!record.reviewStale && history.length === 0) return null;
  return (
    <div className="flex flex-col gap-3">
      <h3 className="font-medium text-sm">
        <T>Acceptance record</T>
      </h3>
      {record.reviewStale ? (
        <dl className="flex flex-col gap-1">
          <HermesFact label={<T>Review out of date since</T>}>
            <HermesDate value={record.reviewStale.at} />
          </HermesFact>
          <HermesFact label={<T>Reason</T>}>{record.reviewStale.reason}</HermesFact>
          <HermesFact label={<T>Earlier acceptance undone</T>}>
            {record.reviewStale.invalidated ? <T>Yes</T> : <T>No</T>}
          </HermesFact>
        </dl>
      ) : null}
      <ol className="flex flex-col gap-2">
        {history.map((entry) => (
          <li key={`${entry.at}:${entry.reason}`} className="rounded-lg border border-border p-3">
            <dl className="flex flex-col gap-1">
              <HermesFact label={<T>Date</T>}>
                <HermesDate value={entry.at} />
              </HermesFact>
              <HermesFact label={<T>Reason</T>}>{entry.reason}</HermesFact>
              <HermesFact label={<T>Execution</T>}>
                {m(EXECUTION_LABELS[entry.execution])}
              </HermesFact>
              <HermesFact label={<T>Review</T>}>{m(REVIEW_LABELS[entry.review])}</HermesFact>
              <HermesFact label={<T>Approval</T>}>{m(APPROVAL_LABELS[entry.approval])}</HermesFact>
            </dl>
          </li>
        ))}
      </ol>
    </div>
  );
}

function NodeInspector({
  workspace,
  entry,
}: {
  readonly workspace: HermesWorkspace;
  readonly entry: NodeEntry;
}) {
  const gt = useGT();
  // The detail read last, kept only while the roadmap it was read under is on screen.
  const [detail, setDetail] = useState<{
    readonly under: Roadmap;
    readonly entry: HermesOutput<"nodesGet">;
  } | null>(null);
  const { roadmap, busy } = workspace;
  const shown = detail?.under === roadmap ? detail.entry : entry;
  const { record } = shown;
  const update: UpdateNode = async (patch) => {
    const saved = await workspace.write("node-update", (base) =>
      workspace.rpc.nodesUpdate({
        ...base,
        id: record.id,
        patch: typeof patch === "function" ? patch() : patch,
      }),
    );
    return saved !== null;
  };
  const refresh = async () => {
    const read = await workspace.read(() =>
      workspace.rpc.nodesGet({ projectId: roadmap.projectId, id: record.id }),
    );
    if (read !== null) setDetail({ under: roadmap, entry: read });
  };
  return (
    <HermesSection
      heading={
        <T>
          Activity details: <Var>{record.title}</Var>
        </T>
      }
    >
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-muted-foreground text-xs">
          <T>
            Record revision <Var>{shown.revision}</Var>
          </T>
        </span>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void refresh()}>
          <T>Refresh details</T>
        </Button>
      </div>
      <NodeStateBadges
        record={record}
        hasChildren={roadmap.nodes.some(({ record: { parent } }) => parent === record.id)}
      />
      <HermesProgressBadges progress={shown.progress} />
      <div
        key={`${record.id}:${shown.revision}:${roadmap.lineageId}`}
        className="flex min-w-0 flex-col gap-5"
      >
        <NodeStateForms record={record} busy={busy} onUpdate={update} />
        <NodeContentForm record={record} busy={busy} onUpdate={update} />
        <CriteriaEditor record={record} busy={busy} onUpdate={update} />
        <NodeBlockForm record={record} busy={busy} onUpdate={update} />
        <AcceptanceRecord record={record} />
        <HermesConfirm
          targetKey={`${roadmap.projectId}:${roadmap.lineageId}:${roadmap.revision}:${record.id}`}
          trigger={<T>Delete activity</T>}
          triggerLabel={gt`Delete activity ${{ title: record.title }}`}
          question={
            <T>
              Delete this activity? The server refuses while it has children, evidence, approvals,
              decisions, or milestones.
            </T>
          }
          confirm={<T>Delete permanently</T>}
          busy={busy}
          onConfirm={() =>
            void workspace.write("node-delete", (base) =>
              workspace.rpc.nodesDelete({ ...base, id: record.id }),
            )
          }
        />
      </div>
    </HermesSection>
  );
}

function DependenciesSection({ workspace }: { readonly workspace: HermesWorkspace }) {
  const gt = useGT();
  const { roadmap, busy } = workspace;
  const options = nodeOptions(roadmap);
  return (
    <HermesSection heading={<T>Dependencies</T>}>
      {roadmap.dependencies.length === 0 ? (
        <p className="text-muted-foreground text-sm">
          <T>No dependencies.</T>
        </p>
      ) : (
        <ul aria-label={gt`Dependencies`} className="flex flex-col gap-2">
          {roadmap.dependencies.map(({ record }) => {
            const from = nodeName(roadmap, record.from);
            const to = record.title ?? nodeName(roadmap, record.to);
            return (
              <li
                key={`${record.from}>${record.to}`}
                className="flex min-w-0 flex-wrap items-center gap-2 text-sm"
              >
                <span dir="auto" className="min-w-0 wrap-anywhere">
                  {from} → {to}
                </span>
                {record.external === true ? (
                  <Badge size="sm" variant="outline">
                    <T>External</T>
                  </Badge>
                ) : null}
                {record.resolved === undefined ? null : (
                  <Badge size="sm" variant={record.resolved ? "success" : "warning"}>
                    {record.resolved ? <T>Resolved</T> : <T>Unresolved</T>}
                  </Badge>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  aria-label={gt`Delete dependency from ${{ from }} to ${{ to }}`}
                  onClick={() =>
                    void workspace.write("dependency-delete", (base) =>
                      workspace.rpc.dependenciesDelete({
                        ...base,
                        from: record.from,
                        to: record.to,
                      }),
                    )
                  }
                >
                  <T>Delete dependency</T>
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      {options.length > 1 ? (
        <HermesForm
          label={gt`Create dependency`}
          submit={<T>Create dependency</T>}
          busy={busy}
          onSend={async (form) => {
            const created = await workspace.write("dependency-create", (base) =>
              workspace.rpc.dependenciesCreate({
                ...base,
                from: formText(form, "from"),
                to: formText(form, "to"),
              }),
            );
            return created !== null;
          }}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <HermesSelectField label={gt`From activity`} name="from" options={options} />
            <HermesSelectField label={gt`To activity`} name="to" options={options} />
          </div>
        </HermesForm>
      ) : null}
    </HermesSection>
  );
}

export function HermesRoadmapTab({ workspace }: { readonly workspace: HermesWorkspace }) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const { roadmap } = workspace;
  const known = new Set(roadmap.nodes.map(({ record }) => record.id));
  const childrenOf = new Map<string, Array<NodeEntry>>();
  for (const entry of roadmap.nodes) {
    // A parent the server did not return must not hide its children.
    const parent = known.has(entry.record.parent) ? entry.record.parent : roadmap.projectId;
    childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), entry]);
  }
  const selected = roadmap.nodes.find(({ record }) => record.id === selectedId);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <HermesSection heading={<T>Roadmap</T>}>
        {roadmap.nodes.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            <T>This project has no activities yet.</T>
          </p>
        ) : (
          <RoadmapBranch
            entries={childrenOf.get(roadmap.projectId) ?? []}
            childrenOf={childrenOf}
            selectedId={selectedId}
            onSelect={setSelectedId}
          />
        )}
      </HermesSection>
      {selected ? (
        <NodeInspector key={selected.record.id} workspace={workspace} entry={selected} />
      ) : null}
      <HermesSection heading={<T>New activity</T>}>
        <CreateNodeForm workspace={workspace} />
      </HermesSection>
      <DependenciesSection workspace={workspace} />
    </div>
  );
}
