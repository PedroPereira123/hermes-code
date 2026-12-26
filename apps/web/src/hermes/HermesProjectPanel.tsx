import { T, useGT, useMessages, Var } from "gt-react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";

import { editedTexts, formText } from "./hermesForm";
import {
  HermesConfirm,
  HermesFact,
  HermesForm,
  HermesSection,
  HermesTextField,
  type HermesWorkspace,
} from "./HermesFormControls";
import { LINK_STATE_LABELS } from "./hermesLabels";
import type { HermesOutput } from "./hermesRpc";

export type HermesProjectEntry = HermesOutput<"projectsGet">;

/** What the create form collects. The page adds the new project's id and the idempotency key. */
export interface HermesNewProject {
  readonly name: string;
  readonly type?: string;
  readonly description?: string;
  readonly code?: string;
}

const shortLineage = (lineageId: string) =>
  lineageId.length > 12 ? `${lineageId.slice(0, 12)}…` : lineageId;

export function HermesCreateProjectForm({
  busy,
  onCreate,
}: {
  readonly busy: boolean;
  readonly onCreate: (project: HermesNewProject) => Promise<boolean>;
}) {
  const gt = useGT();
  return (
    <HermesForm
      label={gt`Create project`}
      submit={<T>Create project</T>}
      busy={busy}
      onSend={(form) =>
        onCreate({
          name: formText(form, "name"),
          ...editedTexts(form, { type: "", code: "", description: "" }),
        })
      }
    >
      <HermesTextField label={gt`Project name`} name="name" required />
      <div className="grid gap-3 sm:grid-cols-2">
        <HermesTextField label={gt`Project type`} name="type" />
        <HermesTextField label={gt`Project code`} name="code" />
      </div>
      <HermesTextField label={gt`Project description`} name="description" multiline />
    </HermesForm>
  );
}

function EditProjectForm({ workspace }: { readonly workspace: HermesWorkspace }) {
  const gt = useGT();
  const { project } = workspace.roadmap;
  return (
    <HermesForm
      label={gt`Edit project`}
      submit={<T>Save project</T>}
      busy={workspace.busy}
      onSend={async (form) => {
        const { name, type, code, description } = project;
        const patch = editedTexts(form, { name, type, code, description });
        if (Object.keys(patch).length === 0) return false;
        const saved = await workspace.write("project-update", (base) =>
          workspace.rpc.projectsUpdate({ ...base, patch }),
        );
        return saved !== null;
      }}
    >
      <HermesTextField label={gt`Project name`} name="name" defaultValue={project.name} required />
      <div className="grid gap-3 sm:grid-cols-2">
        <HermesTextField label={gt`Project type`} name="type" defaultValue={project.type} />
        <HermesTextField label={gt`Project code`} name="code" defaultValue={project.code} />
      </div>
      <HermesTextField
        label={gt`Project description`}
        name="description"
        defaultValue={project.description}
        multiline
      />
    </HermesForm>
  );
}

export function HermesProjectPanel({
  projects,
  workspace,
  onSelect,
  onRefresh,
  onCreate,
}: {
  readonly projects: ReadonlyArray<HermesProjectEntry>;
  readonly workspace: HermesWorkspace;
  readonly onSelect: (projectId: string) => void;
  readonly onRefresh: (projectId: string) => void;
  readonly onCreate: (project: HermesNewProject) => Promise<boolean>;
}) {
  const gt = useGT();
  const m = useMessages();
  const { roadmap, busy } = workspace;
  // What the delete question names is exactly what its button deletes.
  const { projectId, lineageId, revision } = roadmap;
  return (
    <HermesSection heading={<T>Projects</T>}>
      <ul aria-label={gt`Projects`} className="flex flex-col gap-2">
        {projects.map((entry) => {
          const selected = entry.record.id === roadmap.projectId;
          return (
            <li
              key={entry.record.id}
              data-testid={`hermes-project-${entry.record.id}`}
              className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg border border-border p-2"
            >
              <Button
                size="sm"
                variant={selected ? "secondary" : "ghost"}
                aria-pressed={selected}
                disabled={busy}
                className="min-w-0 max-w-full"
                onClick={() => onSelect(entry.record.id)}
              >
                <span dir="auto" className="truncate">
                  {entry.record.name}
                </span>
              </Button>
              <Badge variant={entry.linkState === "active" ? "outline" : "warning"}>
                {m(LINK_STATE_LABELS[entry.linkState])}
              </Badge>
              <span className="text-muted-foreground text-xs">
                <T>
                  Revision <Var>{entry.revision}</Var>
                </T>
              </span>
              <span className="text-muted-foreground text-xs">
                <T>
                  Lineage <Var>{shortLineage(entry.lineageId)}</Var>
                </T>
              </span>
              <Button
                size="sm"
                variant="outline"
                className="ms-auto"
                disabled={busy}
                aria-label={gt`Refresh project ${{ name: entry.record.name }}`}
                onClick={() => onRefresh(entry.record.id)}
              >
                <T>Refresh</T>
              </Button>
            </li>
          );
        })}
      </ul>
      <dl className="flex flex-col gap-1">
        <HermesFact label={<T>Description</T>}>{roadmap.project.description}</HermesFact>
        <HermesFact label={<T>Lineage</T>}>{roadmap.lineageId}</HermesFact>
      </dl>
      <details className="text-sm">
        <summary className="cursor-pointer font-medium">
          <T>Edit or delete this project</T>
        </summary>
        <div className="flex flex-col gap-4 pt-3">
          <EditProjectForm key={`${projectId}:${lineageId}:${revision}`} workspace={workspace} />
          <HermesConfirm
            targetKey={`${projectId}:${lineageId}:${revision}`}
            trigger={<T>Delete project</T>}
            triggerLabel={gt`Delete project ${{ name: roadmap.project.name }}`}
            question={
              <T>
                Delete the project <Var>{roadmap.project.name}</Var> with its roadmap, approvals,
                evidence, and decisions? This panel cannot bring a deleted project back, not even
                from a backup.
              </T>
            }
            confirm={<T>Delete permanently</T>}
            busy={busy}
            onConfirm={() =>
              void workspace.write("project-delete", (base) =>
                workspace.rpc.projectsDelete({
                  ...base,
                  projectId,
                  lineageId,
                  expectedRevision: revision,
                }),
              )
            }
          />
        </div>
      </details>
      <details className="text-sm">
        <summary className="cursor-pointer font-medium">
          <T>Create another project</T>
        </summary>
        <div className="pt-3">
          <HermesCreateProjectForm busy={busy} onCreate={onCreate} />
        </div>
      </details>
    </HermesSection>
  );
}
