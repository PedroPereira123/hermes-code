import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, useMessages, Var } from "gt-react";
import { AlertTriangleIcon, FolderKanbanIcon, ShieldAlertIcon } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";

import { useNavigateToMainApp } from "~/components/sidebar/mainAppLocation";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import { SidebarInset } from "~/components/ui/sidebar";
import { Spinner } from "~/components/ui/spinner";
import { WorkspacePageContainer } from "~/components/WorkspacePageContainer";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";

import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useEnvironmentCatalogReady, usePrimaryEnvironment } from "../state/environments";
import { useAtomCommand } from "../state/use-atom-command";
import { HermesSection, type HermesWorkspace, type HermesWriteBase } from "./HermesFormControls";
import { HermesContextTab } from "./HermesContextTab";
import { HermesContinuityTab } from "./HermesContinuityTab";
import {
  HermesApprovalsTab,
  HermesDecisionsTab,
  HermesEvidenceTab,
  HermesHistoryTab,
  HermesMilestonesTab,
} from "./HermesGovernanceTabs";
import { ERROR_EXPLANATIONS, ERROR_HEADINGS } from "./hermesLabels";
import { HermesProgressBadges } from "./HermesProgressBadges";
import {
  HermesCreateProjectForm,
  type HermesNewProject,
  type HermesProjectEntry,
  HermesProjectPanel,
} from "./HermesProjectPanel";
import { HermesRoadmapTab } from "./HermesRoadmapTab";
import {
  classifyHermesError,
  createIdempotencyKey,
  createLiveHermesClient,
  hermesContextSendPermissionAtom,
  type HermesClient,
  type HermesOutput,
  type HermesUiError,
} from "./hermesRpc";

type View =
  | { readonly status: "loading" }
  | {
      readonly status: "failed";
      readonly error: HermesUiError;
      /** The project to open again on a retry. */
      readonly preferredId: string | null;
    }
  | { readonly status: "empty" }
  | {
      readonly status: "ready";
      readonly projects: ReadonlyArray<HermesProjectEntry>;
      readonly roadmap: HermesOutput<"roadmapGet">;
    };

type Settled<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly error: HermesUiError };

/** Also settles a call that fails before it is sent, such as one with no safe key to name it. */
const settle = async <A,>(call: () => Promise<A>): Promise<Settled<A>> => {
  try {
    return { ok: true, value: await call() };
  } catch (error) {
    return { ok: false, error: classifyHermesError(error) };
  }
};

/** Reads the project list and one project's roadmap: the preferred one, or else the first. */
async function loadView(rpc: HermesClient, preferredId: string | null): Promise<View> {
  const listed = await settle(() => rpc.projectsList({}));
  if (!listed.ok) return { status: "failed", error: listed.error, preferredId };
  const { projects } = listed.value;
  const chosen = projects.find(({ record }) => record.id === preferredId) ?? projects[0];
  if (chosen === undefined) return { status: "empty" };
  const roadmap = await settle(() => rpc.roadmapGet({ projectId: chosen.record.id }));
  return roadmap.ok
    ? { status: "ready", projects, roadmap: roadmap.value }
    : { status: "failed", error: roadmap.error, preferredId };
}

function SecurityBanner() {
  const gt = useGT();
  return (
    <Alert
      role="region"
      variant="warning"
      size="compact"
      aria-label={gt`Hermes security policy`}
      data-testid="hermes-da01-banner"
    >
      <ShieldAlertIcon aria-hidden />
      <AlertTitle>
        <T>Local trusted installation (DA-01)</T>
      </AlertTitle>
      <AlertDescription>
        <T>
          Hermes protects the integrity of each project. It does not keep projects confidential
          between people who use this installation. Do not store real secrets or production
          credentials here until encryption at rest is available (DA-05).
        </T>
      </AlertDescription>
    </Alert>
  );
}

function LoadingPanel() {
  return (
    <div role="status" className="flex items-center gap-2 py-10 text-muted-foreground text-sm">
      <Spinner size="md" role="presentation" aria-label={undefined} aria-hidden />
      <T>Loading Hermes projects</T>
    </div>
  );
}

function UnavailablePanel({ onRetry }: { readonly onRetry: () => void }) {
  const navigateToMainApp = useNavigateToMainApp();
  return (
    <Empty role="alert" data-testid="hermes-unavailable-panel">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <AlertTriangleIcon aria-hidden />
        </EmptyMedia>
        <EmptyTitle>
          <T>Hermes is unavailable</T>
        </EmptyTitle>
        <EmptyDescription>
          <T>
            Hermes projects cannot be read right now, and nothing was changed. Your T3 Code threads
            and tools are not affected and keep working.
          </T>
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <div className="flex flex-wrap justify-center gap-2">
          <Button size="sm" onClick={onRetry}>
            <T>Try again</T>
          </Button>
          <Button size="sm" variant="outline" onClick={() => void navigateToMainApp()}>
            <T>Back to workspace</T>
          </Button>
        </div>
      </EmptyContent>
    </Empty>
  );
}

/** What the server said about a conflict that helps decide what to do next. */
function ErrorFacts({ error }: { readonly error: HermesUiError }) {
  if (error.kind === "lineage") {
    return (
      <p className="wrap-anywhere">
        <T>
          Your lineage: <Var>{error.expectedLineageId}</Var>. Current lineage:{" "}
          <Var>{error.currentLineageId}</Var>.
        </T>
      </p>
    );
  }
  if (error.kind !== "conflict") return null;
  if (error.collection === "briefing") {
    return (
      <p>
        <T>
          The briefing is no longer the text you read. Generate a new preview and authorize it
          again.
        </T>
      </p>
    );
  }
  if (error.collection === "t3Links") {
    return (
      <p>
        <T>This activity already has a link to this session.</T>
      </p>
    );
  }
  if (error.collection === "evidence") {
    return (
      <p>
        <T>This activity already has this evidence.</T>
      </p>
    );
  }
  if (error.expectedRevision !== null && error.currentRevision !== null) {
    return (
      <p>
        <T>
          Your revision: <Var>{error.expectedRevision}</Var>. Current revision:{" "}
          <Var>{error.currentRevision}</Var>.
        </T>
      </p>
    );
  }
  if (error.collection === "approvals") {
    return (
      <p>
        <T>
          The delivery changed after this approval was requested. Create a new approval request for
          the current delivery.
        </T>
      </p>
    );
  }
  return null;
}

function ErrorBanner({
  error,
  busy,
  onReload,
}: {
  readonly error: HermesUiError;
  readonly busy: boolean;
  readonly onReload: () => void;
}) {
  const m = useMessages();
  const outdated = error.kind === "conflict" || error.kind === "lineage";
  return (
    <Alert variant="error" data-testid="hermes-error-banner" data-kind={error.kind}>
      <AlertTriangleIcon aria-hidden />
      <AlertTitle>{m(ERROR_HEADINGS[error.kind])}</AlertTitle>
      <AlertDescription>
        <p>{m(ERROR_EXPLANATIONS[error.kind])}</p>
        <ErrorFacts error={error} />
      </AlertDescription>
      <AlertAction>
        <Button size="sm" variant="outline" disabled={busy} onClick={onReload}>
          {outdated ? <T>Reload latest project state</T> : <T>Try again</T>}
        </Button>
      </AlertAction>
    </Alert>
  );
}

const TABS = [
  "roadmap",
  "approvals",
  "evidence",
  "decisions",
  "milestones",
  "context",
  "continuity",
  "history",
] as const;
type Tab = (typeof TABS)[number];

const TAB_PANELS: Record<Tab, (props: { readonly workspace: HermesWorkspace }) => ReactNode> = {
  roadmap: HermesRoadmapTab,
  approvals: HermesApprovalsTab,
  evidence: HermesEvidenceTab,
  decisions: HermesDecisionsTab,
  milestones: HermesMilestonesTab,
  context: HermesContextTab,
  continuity: HermesContinuityTab,
  history: HermesHistoryTab,
};

/** The index the key moves to, or `null` for a key the tab list leaves alone. */
const tabIndexAfter = (key: string, index: number) => {
  if (key === "ArrowRight") return (index + 1) % TABS.length;
  if (key === "ArrowLeft") return (index + TABS.length - 1) % TABS.length;
  if (key === "Home") return 0;
  if (key === "End") return TABS.length - 1;
  return null;
};

function HermesTabs({ workspace }: { readonly workspace: HermesWorkspace }) {
  const gt = useGT();
  const [selected, setSelected] = useState<Tab>("roadmap");
  const names: Record<Tab, string> = {
    roadmap: gt`Roadmap`,
    approvals: gt`Approvals`,
    evidence: gt`Evidence`,
    decisions: gt`Decisions`,
    milestones: gt`Milestones`,
    context: gt({ context: "tab that prepares a briefing" })`Context`,
    continuity: gt`Sessions and continuity`,
    history: gt`History and backups`,
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = tabIndexAfter(event.key, TABS.indexOf(selected));
    const tab = next === null ? undefined : TABS[next];
    if (next === null || tab === undefined) return;
    event.preventDefault();
    setSelected(tab);
    event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
  };
  const Panel = TAB_PANELS[selected];
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div
        role="tablist"
        aria-label={gt`Project sections`}
        className="flex flex-wrap gap-1"
        onKeyDown={onKeyDown}
      >
        {TABS.map((tab) => (
          <Button
            key={tab}
            role="tab"
            id={`hermes-tab-${tab}`}
            size="sm"
            variant={tab === selected ? "secondary" : "ghost"}
            aria-selected={tab === selected}
            aria-controls={`hermes-panel-${tab}`}
            tabIndex={tab === selected ? 0 : -1}
            onClick={() => setSelected(tab)}
          >
            {names[tab]}
          </Button>
        ))}
      </div>
      {TABS.map((tab) => (
        <div
          key={tab}
          role="tabpanel"
          id={`hermes-panel-${tab}`}
          aria-labelledby={`hermes-tab-${tab}`}
          hidden={tab !== selected}
        >
          {tab === selected ? <Panel workspace={workspace} /> : null}
        </div>
      ))}
    </div>
  );
}

function HermesSession({
  rpc,
  canSendBriefing,
  environmentId,
}: {
  readonly rpc: HermesClient;
  readonly canSendBriefing: boolean;
  readonly environmentId?: string;
}) {
  const [view, setView] = useState<View>({ status: "loading" });
  const [failure, setFailure] = useState<HermesUiError | null>(null);
  const [busy, setBusy] = useState(false);
  // Only the newest load may replace the view: choosing another project overtakes a slow one.
  const newestLoad = useRef(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Asks the server for the projects when the panel opens.
  useEffect(() => {
    newestLoad.current += 1;
    const load = newestLoad.current;
    void loadView(rpc, null).then((next) => {
      if (newestLoad.current === load) setView(next);
    });
    return () => {
      newestLoad.current += 1;
    };
  }, [rpc]);

  const reload = async (preferredId: string | null) => {
    newestLoad.current += 1;
    const load = newestLoad.current;
    setBusy(true);
    const next = await loadView(rpc, preferredId);
    if (newestLoad.current !== load) return;
    setView(next);
    setFailure(null);
    setBusy(false);
  };

  const createProject = async (data: HermesNewProject) => {
    setBusy(true);
    const created = await settle(() =>
      rpc.projectsCreate({
        projectId: createIdempotencyKey("project"),
        idempotencyKey: createIdempotencyKey("project-create"),
        data,
      }),
    );
    if (!created.ok && created.error.kind === "unavailable" && view.status === "empty") {
      // With no answer from Hermes, nothing on screen may still claim that it has no projects.
      setView({ status: "failed", error: created.error, preferredId: null });
      setFailure(null);
      setBusy(false);
      return false;
    }
    if (!created.ok) {
      setFailure(created.error);
      setBusy(false);
      return false;
    }
    await reload(created.value.projectId);
    return true;
  };

  if (view.status === "loading") return <LoadingPanel />;
  if (view.status === "failed") {
    const retry = () => {
      setView({ status: "loading" });
      void reload(view.preferredId);
    };
    return view.error.kind === "unavailable" ? (
      <UnavailablePanel onRetry={retry} />
    ) : (
      <ErrorBanner error={view.error} busy={busy} onReload={retry} />
    );
  }
  if (view.status === "empty") {
    return (
      <>
        {failure === null ? null : (
          <ErrorBanner error={failure} busy={busy} onReload={() => void reload(null)} />
        )}
        <Empty size="compact" data-testid="hermes-empty-panel">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <FolderKanbanIcon aria-hidden />
            </EmptyMedia>
            <EmptyTitle>
              <T>No Hermes projects yet</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>Create the first project to start its roadmap.</T>
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
        <HermesSection heading={<T>New project</T>}>
          <HermesCreateProjectForm busy={busy} onCreate={createProject} />
        </HermesSection>
      </>
    );
  }

  const { projects, roadmap } = view;
  const workspace: HermesWorkspace = {
    rpc,
    roadmap,
    busy,
    canSendBriefing,
    environmentId,
    write: async <A,>(operation: string, run: (base: HermesWriteBase) => Promise<A>) => {
      setBusy(true);
      const written = await settle(() =>
        run({
          projectId: roadmap.projectId,
          idempotencyKey: createIdempotencyKey(operation),
          expectedRevision: roadmap.revision,
          lineageId: roadmap.lineageId,
        }),
      );
      if (!written.ok) {
        setFailure(written.error);
        setBusy(false);
        return null;
      }
      await reload(roadmap.projectId);
      return written.value;
    },
    read: async <A,>(run: () => Promise<A>, isCurrent = () => true) => {
      const answer = await settle(run);
      if (!isCurrent()) return null;
      if (answer.ok) return answer.value;
      setFailure(answer.error);
      return null;
    },
  };

  const refresh = async (projectId: string) => {
    setBusy(true);
    const entry = await settle(() => rpc.projectsGet({ projectId }));
    if (!entry.ok) {
      setFailure(entry.error);
      setBusy(false);
      return;
    }
    if (projectId === roadmap.projectId) {
      await reload(projectId);
      return;
    }
    setView({
      ...view,
      projects: projects.map((known) => (known.record.id === projectId ? entry.value : known)),
    });
    setBusy(false);
  };

  return (
    <>
      {failure === null ? null : (
        <ErrorBanner error={failure} busy={busy} onReload={() => void reload(roadmap.projectId)} />
      )}
      <HermesProjectPanel
        projects={projects}
        workspace={workspace}
        onSelect={(projectId) => void reload(projectId)}
        onRefresh={(projectId) => void refresh(projectId)}
        onCreate={createProject}
      />
      <HermesSection
        heading={
          <T>
            Project progress: <Var>{roadmap.project.name}</Var>
          </T>
        }
      >
        <div data-testid="hermes-project-progress">
          <HermesProgressBadges progress={roadmap.progress} />
        </div>
      </HermesSection>
      <HermesTabs key={roadmap.projectId} workspace={workspace} />
    </>
  );
}

function LiveHermesSession({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const [rpc] = useState(() => createLiveHermesClient(appAtomRegistry, environmentId));
  const canSendBriefing = useAtomValue(hermesContextSendPermissionAtom(environmentId));
  return (
    <HermesSession rpc={rpc} canSendBriefing={canSendBriefing} environmentId={environmentId} />
  );
}

/** Hermes of the primary environment, or the reason it cannot be shown. */
function PrimaryHermesSession() {
  const environment = usePrimaryEnvironment();
  const environmentId = environment?.environmentId ?? null;
  const phase = environment?.connection.phase;
  const catalogReady = useEnvironmentCatalogReady();
  const retryNow = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  if (environmentId !== null && phase === "connected") {
    return <LiveHermesSession key={environmentId} environmentId={environmentId} />;
  }
  if (!catalogReady || phase === "connecting") return <LoadingPanel />;
  return (
    <UnavailablePanel
      onRetry={() => {
        if (environmentId !== null) void retryNow(environmentId);
      }}
    />
  );
}

export function HermesManagementPage({
  client,
  canSendBriefing = true,
}: {
  readonly client?: HermesClient;
  /** Goes with `client`. The live session asks its own environment. */
  readonly canSendBriefing?: boolean;
}) {
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b border-border">
          <h1 className="font-medium text-sm">
            <T>Hermes project management</T>
          </h1>
        </WorkspacePageHeader>
        {/* Outside the scrolled area, so the policy stays in view whatever is being decided. */}
        <div className="shrink-0 border-b border-border px-5 py-2.5 sm:px-6">
          <div className="mx-auto w-full max-w-6xl">
            <SecurityBanner />
            <p
              className="mt-1.5 text-muted-foreground text-xs"
              data-testid="hermes-unofficial-notice"
            >
              <T>
                Hermes Code is an unofficial fork of T3 Code for personal use. It is not affiliated
                with or endorsed by T3 Tools.
              </T>
            </p>
          </div>
        </div>
        <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
          <WorkspacePageContainer width="expanded" className="min-h-full gap-4">
            {client === undefined ? (
              <PrimaryHermesSession />
            ) : (
              <HermesSession rpc={client} canSendBriefing={canSendBriefing} />
            )}
          </WorkspacePageContainer>
        </div>
      </div>
    </SidebarInset>
  );
}
