import {
  HermesConflictError,
  HermesLineageError,
  HermesNotFoundError,
  HermesUnavailableError,
  HermesValidationError,
} from "@t3tools/contracts/hermesDomain";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../index.css";
import { act, render, type Screen, stubGlobal } from "../../test/render";
import { HermesManagementPage } from "./HermesManagementPage";
import type { HermesClient, HermesInput, HermesOutput } from "./hermesRpc";

type Roadmap = HermesOutput<"roadmapGet">;
type Progress = Roadmap["progress"];
type NodeEntry = Roadmap["nodes"][number];
type NodeRecord = NodeEntry["record"];
type ApprovalRecord = Roadmap["approvals"][number]["record"];
type EvidenceRecord = Roadmap["evidence"][number]["record"];
type DecisionRecord = Roadmap["decisions"][number]["record"];
type Method = keyof HermesClient;
type Preview = HermesOutput<"contextPreview">;
type Manifest = HermesOutput<"contextSend">["record"];
type Link = HermesOutput<"linksCreate">["record"];
type Handoff = HermesOutput<"handoffsCreate">["record"];
type Report = HermesOutput<"linksReconcile">;
type Fatigue = HermesOutput<"fatigueGet">;
type MemorySource = HermesOutput<"memorySourcesList">["sources"][number]["record"];
type Observation = HermesOutput<"memorySourcesList">["observations"][number]["record"];
type Item = Observation["items"][number];

const AT = "2026-01-02T03:04:05.000Z";
const PROJECT = "p-1";
const LINEAGE = "lineage-1";
const REVISION = 7;
const XSS = `<img src=x onerror="window.__hermesXss=true"><script>window.__hermesXss=true</script>`;

const progress = (change: Partial<Progress> = {}): Progress => ({
  execution: 0,
  completion: 0,
  count: 1,
  done: 0,
  blocked: 0,
  cancelled: 0,
  unknown: 0,
  inactive: 0,
  invalidWeights: 0,
  state: "active",
  formalState: "open",
  complete: false,
  ...change,
});

const node = (
  id: string,
  change: Partial<NodeRecord> = {},
  nodeProgress: Progress = progress(),
): NodeEntry => ({
  revision: 1,
  progress: nodeProgress,
  record: {
    id,
    p: PROJECT,
    parent: PROJECT,
    title: `Activity ${id}`,
    weight: 1,
    execution: "not_started",
    progress: null,
    review: "not_requested",
    approval: "not_required",
    blocked: null,
    ...change,
  },
});

const approval = (id: string, change: Partial<ApprovalRecord> = {}): ApprovalRecord => ({
  id,
  p: PROJECT,
  node: "n-1",
  kind: "Aprovação de entrega",
  title: `Request ${id}`,
  decision: null,
  status: "Aguardando aprovação",
  reason: "",
  gate: false,
  priority: "",
  impact: "",
  created: AT,
  proposal: "",
  justification: "Ready",
  alternatives: [],
  consequences: "",
  evidenceIds: ["ev-1"],
  docs: [],
  deliveryContentHash: "content-hash",
  deliveryRevision: "delivery-revision",
  ...change,
});

const evidence = (id: string, change: Partial<EvidenceRecord> = {}): EvidenceRecord => ({
  id,
  p: PROJECT,
  node: "n-1",
  criterion: null,
  doc: null,
  type: "Documento",
  title: `Evidence ${id}`,
  ref: "docs/report.md",
  origin: "local",
  author: "Ana",
  date: AT,
  verification: "declared",
  ...change,
});

const decision = (id: string, change: Partial<DecisionRecord> = {}): DecisionRecord => ({
  id,
  p: PROJECT,
  title: `Decision ${id}`,
  status: "Proposta",
  category: "",
  node: "n-1",
  nodes: ["n-1"],
  date: "2026-01-02",
  context: "",
  problem: "",
  alternatives: [],
  rejected: [],
  why: "",
  consequence: "",
  risks: [],
  proposer: "Ana",
  approver: null,
  effective: null,
  evidence: [],
  relations: [],
  ...change,
});

const t3Link = (id: string, change: Partial<Link> = {}): Link => ({
  id,
  p: PROJECT,
  node: "n-1",
  environment: "local",
  targetKind: "thread",
  externalId: `thread-${id}`,
  provenance: "Declarado no Hermes",
  role: "additional",
  state: "active",
  createdAt: AT,
  by: "Ana",
  account: "session",
  ...change,
});

const memorySource = (id: string, change: Partial<MemorySource> = {}): MemorySource => ({
  id,
  p: PROJECT,
  label: `Source ${id}`,
  kind: "vault",
  vault: `vault-${id}`,
  scope: ["notes"],
  state: "authorized",
  availability: "available",
  checkedAt: AT,
  at: AT,
  by: "Ana",
  account: "session",
  ...change,
});

const item = (name: string, change: Partial<Item> = {}): Item => ({
  path: `notes/${name}.md`,
  state: "observed",
  sha256: "e".repeat(64),
  bytes: 10,
  observedAt: AT,
  ...change,
});

/** The latest read of a source. The source names it. */
const observation = (
  items: ReadonlyArray<Item>,
  source = "src-1",
  change: Partial<Observation> = {},
): Observation => ({
  id: `obs-${source}`,
  p: PROJECT,
  source,
  status: "available",
  checkedAt: AT,
  items: [...items],
  by: "Ana",
  account: "session",
  ...change,
});

const NO_FATIGUE: Fatigue = {
  invalidationsTotal: 0,
  invalidationsByCause: {
    material_edit: 0,
    criterion_regression: 0,
    group_scope_change: 0,
    sync_change: 0,
    other: 0,
  },
  reapprovalCycles: 0,
  nodesWithReapproval: 0,
  staleReviewWarnings: 0,
  maxDeliveriesOnNode: 0,
  avgDeliveriesPerAcceptedNode: 0,
  perNode: [],
};

const roadmap = (change: Partial<Roadmap> = {}): Roadmap => ({
  projectId: PROJECT,
  lineageId: LINEAGE,
  revision: REVISION,
  linkState: "active",
  project: {
    id: PROJECT,
    name: "Atlas",
    type: "",
    description: "",
    color: "",
    code: "",
    team: [],
    origin: "local",
  },
  progress: progress(),
  nodes: [],
  dependencies: [],
  milestones: [],
  approvals: [],
  decisions: [],
  evidence: [],
  ...change,
});

const versioned = <A,>(record: A) => ({ record, revision: 1 });

/** An in-memory Hermes that keeps the server's rule: a write names the live revision and lineage. */
const CONSTRUCTED = "c".repeat(64);
const PRESENTED = "d".repeat(64);
const briefingText = (profile: string) => `# Briefing ${profile}`;

/** What the server compiles for a selection. Every category that was not allowed is left out. */
const briefing = (
  { projectId, profile, scope, allowedCategories, maxChars }: HermesInput<"contextPreview">,
  change: Partial<Preview> = {},
): Preview => ({
  projectId,
  lineageId: LINEAGE,
  revision: REVISION,
  profile,
  scope,
  allowedCategories,
  includedSections: [],
  omittedCategories: (
    ["overview", "progress", "requirements", "decisions", "evidence", "content", "history"] as const
  ).filter((category) => !allowedCategories.includes(category)),
  omittedItems: [],
  warnings: [],
  manifestEntries: [],
  redactionCount: 0,
  maxChars,
  constructedChars: 40,
  presentedChars: 40,
  constructedSha256: CONSTRUCTED,
  presentedSha256: PRESENTED,
  notices: [],
  presentedMarkdown: briefingText(profile),
  candidates: [],
  ...change,
});

function fakeHermes(...initial: ReadonlyArray<Roadmap>) {
  const projects = new Map(initial.map((entry) => [entry.projectId, entry]));
  const calls: Array<{ readonly method: Method; readonly input: object }> = [];
  const refusals = new Map<Method, Error>();
  let events: HermesOutput<"eventsList">["events"] = [];
  let snapshots: HermesOutput<"snapshotsList">["snapshots"] = [];
  let manifests: HermesOutput<"contextManifests">["manifests"] = [];
  let briefingChange: Partial<Preview> = {};
  let links: ReadonlyArray<Link> = [];
  let handoffs: ReadonlyArray<Handoff> = [];
  let found: Partial<Report> = {};
  let fatigue = NO_FATIGUE;
  const digest = "a".repeat(64);
  let sources: ReadonlyArray<MemorySource> = [];
  let observations: ReadonlyArray<Observation> = [];

  const answer =
    <Input extends object, Output>(method: Method, run: (input: Input) => Output) =>
    async (input: Input): Promise<Output> => {
      calls.push({ method, input });
      const refusal = refusals.get(method);
      if (refusal !== undefined) {
        refusals.delete(method);
        throw refusal;
      }
      return run(input);
    };

  const open = (projectId: string) => {
    const found = projects.get(projectId);
    if (found === undefined) throw new Error(`No project ${projectId}`);
    return found;
  };
  const entryOf = ({ project, revision, lineageId, linkState }: Roadmap) => ({
    record: project,
    revision,
    lineageId,
    linkState,
  });

  interface Base {
    readonly projectId: string;
    readonly expectedRevision: number;
    readonly lineageId: string;
  }
  /** Applies one write and answers as the server does. */
  const commit = <A,>(base: Base, change: (current: Roadmap) => readonly [Partial<Roadmap>, A]) => {
    const current = open(base.projectId);
    if (base.lineageId !== current.lineageId) {
      throw new HermesLineageError({
        projectId: base.projectId,
        expectedLineageId: base.lineageId,
        currentLineageId: current.lineageId,
      });
    }
    if (base.expectedRevision !== current.revision) {
      throw new HermesConflictError({
        collection: "projects",
        id: base.projectId,
        expectedRevision: base.expectedRevision,
        currentRevision: current.revision,
      });
    }
    const [next, record] = change(current);
    const saved = { ...current, revision: current.revision + 1, ...next };
    projects.set(base.projectId, saved);
    return {
      projectId: saved.projectId,
      lineageId: saved.lineageId,
      revision: saved.revision,
      record,
    };
  };
  const find = <A extends { readonly id: string }>(
    list: ReadonlyArray<{ readonly record: A }>,
    id: string,
  ): A => {
    const found = list.find(({ record }) => record.id === id);
    if (found === undefined) throw new Error(`No record ${id}`);
    return found.record;
  };
  const replace = <E extends { readonly record: { readonly id: string } }>(
    list: ReadonlyArray<E>,
    record: NoInfer<E["record"]>,
  ): ReadonlyArray<E> =>
    list.map((entry) =>
      entry.record.id === record.id ? { ...entry, record, revision: REVISION + 1 } : entry,
    );
  const without = <E extends { readonly record: { readonly id: string } }>(
    list: ReadonlyArray<E>,
    id: string,
  ) => list.filter(({ record }) => record.id !== id);

  const client: HermesClient = {
    projectsList: answer("projectsList", () => ({
      projects: [...projects.values()].map(entryOf),
    })),
    projectsGet: answer("projectsGet", ({ projectId }) => entryOf(open(projectId))),
    roadmapGet: answer("roadmapGet", ({ projectId }) => open(projectId)),
    nodesGet: answer("nodesGet", ({ projectId, id }) => {
      const found = open(projectId).nodes.find(({ record }) => record.id === id);
      if (found === undefined) throw new Error(`No node ${id}`);
      return found;
    }),
    eventsList: answer("eventsList", ({ cursor }) =>
      cursor === undefined
        ? { events: events.slice(0, 1), nextCursor: events.length > 1 ? "1" : null }
        : { events: events.slice(1), nextCursor: null },
    ),
    snapshotsList: answer("snapshotsList", () => ({ snapshots })),
    backupVerify: answer("backupVerify", ({ projectId, backupId }) => ({
      manifest: {
        backupId,
        projectId,
        lineageId: LINEAGE,
        revision: REVISION,
        schemaVersion: 1,
        createdAt: AT,
        sha256: digest,
        records: {},
      },
      valid: true,
      problems: [],
    })),
    contextPreview: answer("contextPreview", (input) => briefing(input, briefingChange)),
    contextManifests: answer("contextManifests", () => ({ manifests })),
    linksList: answer("linksList", () => ({ links: links.map(versioned) })),
    handoffsList: answer("handoffsList", () => ({ handoffs: handoffs.map(versioned) })),
    fatigueGet: answer("fatigueGet", () => fatigue),
    gitEvidenceList: answer("gitEvidenceList", () => ({ evidence: [] })),
    ciEvidenceList: answer("ciEvidenceList", () => ({ evidence: [] })),
    terminalEvidenceList: answer("terminalEvidenceList", () => ({ evidence: [] })),
    runtimePolicyGet: answer("runtimePolicyGet", () => ({ policies: [] })),
    capabilitiesList: answer("capabilitiesList", () => ({ capabilities: [] })),
    interruptedApprovalsList: answer("interruptedApprovalsList", () => ({ approvals: [] })),

    memorySourcesList: answer("memorySourcesList", ({ observation: id }) => {
      const served = observations.filter(
        (read) =>
          sources.some(
            ({ id: source, state }) => source === read.source && state === "authorized",
          ) &&
          (id === undefined
            ? sources.some((source) => source.observation === read.id)
            : read.id === id),
      );
      if (id !== undefined && served.length === 0) {
        throw new HermesNotFoundError({ collection: "sourceObservations", id });
      }
      return { sources: sources.map(versioned), observations: served.map(versioned) };
    }),
    memorySourcesAuthorize: answer("memorySourcesAuthorize", ({ data, ...base }) =>
      commit(base, () => {
        const record = memorySource(`src-${sources.length + 1}`, {
          ...data,
          availability: "unchecked",
        });
        sources = [...sources, record];
        return [{}, record];
      }),
    ),
    memorySourcesRevoke: answer("memorySourcesRevoke", ({ id, ...base }) =>
      commit(base, () => {
        const record = {
          ...find(sources.map(versioned), id),
          state: "revoked" as const,
        };
        sources = sources.map((source) => (source.id === id ? record : source));
        return [{}, record];
      }),
    ),
    memorySourcesObserve: answer("memorySourcesObserve", ({ id, ...base }) =>
      commit(base, () => {
        const record = find(sources.map(versioned), id);
        return [{}, record];
      }),
    ),

    projectsCreate: answer("projectsCreate", ({ projectId, data }) => {
      const empty = roadmap();
      const created = roadmap({
        projectId,
        revision: 1,
        project: { ...empty.project, id: projectId, name: data.name },
        progress: progress({ count: 0, state: "empty", formalState: "empty" }),
      });
      projects.set(projectId, created);
      const { lineageId, revision, project } = created;
      return { projectId, lineageId, revision, record: project };
    }),
    projectsUpdate: answer("projectsUpdate", ({ patch, ...base }) =>
      commit(base, (current) => {
        const project = { ...current.project, ...patch };
        return [{ project }, project];
      }),
    ),
    projectsDelete: answer("projectsDelete", (base) => {
      const removed = commit(base, () => [{}, undefined]);
      projects.delete(base.projectId);
      return removed;
    }),
    nodesCreate: answer("nodesCreate", ({ data, ...base }) =>
      commit(base, (current) => {
        const created = node(`n-${current.nodes.length + 1}`, data);
        return [{ nodes: [...current.nodes, created] }, created.record];
      }),
    ),
    nodesUpdate: answer("nodesUpdate", ({ id, patch, ...base }) =>
      commit(base, (current) => {
        const { blocked, ...rest } = patch;
        const record = {
          ...find(current.nodes, id),
          ...rest,
          ...(blocked === undefined ? {} : { blocked }),
        };
        return [{ nodes: replace(current.nodes, record) }, record];
      }),
    ),
    nodesDelete: answer("nodesDelete", ({ id, ...base }) =>
      commit(base, (current) => [{ nodes: without(current.nodes, id) }, undefined]),
    ),
    dependenciesCreate: answer("dependenciesCreate", ({ from, to, ...base }) =>
      commit(base, (current) => {
        const record = { from, to, p: base.projectId, source: "local" };
        return [{ dependencies: [...current.dependencies, versioned(record)] }, record];
      }),
    ),
    dependenciesDelete: answer("dependenciesDelete", ({ from, to, ...base }) =>
      commit(base, (current) => [
        {
          dependencies: current.dependencies.filter(
            ({ record }) => record.from !== from || record.to !== to,
          ),
        },
        undefined,
      ]),
    ),
    milestonesCreate: answer("milestonesCreate", ({ data, ...base }) =>
      commit(base, (current) => {
        const record = {
          id: `ms-${current.milestones.length + 1}`,
          p: base.projectId,
          node: null,
          approval: "not_required" as const,
          ...data,
        };
        return [{ milestones: [...current.milestones, versioned(record)] }, record];
      }),
    ),
    milestonesUpdate: answer("milestonesUpdate", ({ id, patch, ...base }) =>
      commit(base, (current) => {
        const record = { ...find(current.milestones, id), ...patch };
        return [{ milestones: replace(current.milestones, record) }, record];
      }),
    ),
    milestonesDelete: answer("milestonesDelete", ({ id, ...base }) =>
      commit(base, (current) => [{ milestones: without(current.milestones, id) }, undefined]),
    ),
    approvalsCreate: answer("approvalsCreate", ({ data, ...base }) =>
      commit(base, (current) => {
        const record = approval(`ap-${current.approvals.length + 1}`, data);
        return [{ approvals: [...current.approvals, versioned(record)] }, record];
      }),
    ),
    approvalsDecide: answer("approvalsDecide", ({ id, verdict, reason, ...base }) =>
      commit(base, (current) => {
        const status = {
          Aprovar: "Aprovada",
          Rejeitar: "Rejeitada",
          "Solicitar revisão": "Revisão solicitada",
        } as const;
        const record = { ...find(current.approvals, id), status: status[verdict], reason };
        return [{ approvals: replace(current.approvals, record) }, record];
      }),
    ),
    decisionsCreate: answer("decisionsCreate", ({ data, ...base }) =>
      commit(base, (current) => {
        const record = decision(`d-${current.decisions.length + 1}`, data);
        return [{ decisions: [...current.decisions, versioned(record)] }, record];
      }),
    ),
    decisionsUpdate: answer("decisionsUpdate", ({ id, patch, ...base }) =>
      commit(base, (current) => {
        const record = { ...find(current.decisions, id), ...patch };
        return [{ decisions: replace(current.decisions, record) }, record];
      }),
    ),
    evidenceCreate: answer("evidenceCreate", ({ data, ...base }) =>
      commit(base, (current) => {
        const record = evidence(`ev-${current.evidence.length + 1}`, data);
        return [{ evidence: [...current.evidence, versioned(record)] }, record];
      }),
    ),
    evidenceVerify: answer("evidenceVerify", ({ id, ...base }) =>
      commit(base, (current) => {
        const record = {
          ...find(current.evidence, id),
          verification: "verified" as const,
          verifiedBy: "Bia",
        };
        return [{ evidence: replace(current.evidence, record) }, record];
      }),
    ),
    evidenceDelete: answer("evidenceDelete", ({ id, ...base }) =>
      commit(base, (current) => [{ evidence: without(current.evidence, id) }, undefined]),
    ),
    snapshotsCreate: answer("snapshotsCreate", ({ data, ...base }) =>
      commit(base, (current) => {
        const record = {
          id: "s-1",
          p: base.projectId,
          label: data.label,
          date: AT,
          kind: "manual",
          metrics: { execution: 100, completion: 25, done: 1, count: 2, blocked: 0 },
          nodes: [],
        };
        snapshots = [versioned(record)];
        return [{ revision: current.revision + 1 }, record];
      }),
    ),
    backupCreate: answer("backupCreate", ({ projectId, lineageId, expectedRevision }) => ({
      backupId: "backup-1",
      projectId,
      lineageId,
      revision: expectedRevision,
      schemaVersion: 1,
      createdAt: AT,
      sha256: digest,
      records: { nodes: 1 },
    })),
    backupRestore: answer("backupRestore", ({ backupId, ...base }) => {
      const restored = commit(base, () => [{ lineageId: "lineage-restored" }, undefined]);
      return {
        backupId,
        projectId: base.projectId,
        lineageId: restored.lineageId,
        previousLineageId: base.lineageId,
        revision: restored.revision,
        restoredAt: AT,
        records: { nodes: 1 },
      };
    }),
    contextSend: answer("contextSend", ({ target, consent: _consent, consentSha256, ...input }) =>
      commit(input, () => {
        const {
          projectId,
          lineageId: _lineageId,
          revision: _revision,
          notices: _notices,
          presentedMarkdown: _presentedMarkdown,
          candidates: _candidates,
          ...metadata
        } = briefing(input, briefingChange);
        const record: Manifest = {
          id: `briefing-${manifests.length + 1}`,
          p: projectId,
          at: AT,
          by: "Ana",
          account: "session",
          target,
          ...metadata,
          authorizedSha256: consentSha256,
          sentSha256: consentSha256,
          receivedStatus: "unverified",
        };
        manifests = [versioned(record), ...manifests];
        return [{}, record];
      }),
    ),
    linksCreate: answer("linksCreate", ({ data, ...base }) =>
      commit(base, () => {
        const record = t3Link(`l-${links.length + 1}`, data);
        links = [...links, record];
        return [{}, record];
      }),
    ),
    linksDelete: answer("linksDelete", ({ id, ...base }) =>
      commit(base, () => {
        links = links.filter((link) => link.id !== id);
        return [{}, undefined];
      }),
    ),
    linksReconcile: answer("linksReconcile", (base) => {
      const { hasChanges = false } = found;
      const { projectId, lineageId, revision } = commit(base, (current) => [
        hasChanges ? {} : { revision: current.revision },
        undefined,
      ]);
      return {
        projectId,
        lineageId,
        revision,
        linkState: "active" as const,
        hasChanges,
        changedLinks: [],
        externalChildRuns: [],
        ungovernedHandoffs: [],
        dispatches: [],
        ...found,
      };
    }),
    linksCaptureEvidence: answer("linksCaptureEvidence", ({ node: owner, source, ...base }) =>
      commit(base, (current) => {
        const record = evidence(`ev-${current.evidence.length + 1}`, {
          node: owner,
          title: `Candidate from ${source.kind}`,
          submitted: false,
        });
        return [{ evidence: [...current.evidence, versioned(record)] }, record];
      }),
    ),
    handoffsCreate: answer("handoffsCreate", ({ data, ...base }) =>
      commit(base, () => {
        const record: Handoff = {
          id: `h-${handoffs.length + 1}`,
          p: base.projectId,
          ...data,
          manifestSha256: PRESENTED,
          deliveryRevision: digest,
          governance: "governed",
          provenance: "Registrado no Hermes",
          at: AT,
          by: "Ana",
          account: "session",
        };
        handoffs = [record, ...handoffs];
        return [{}, record];
      }),
    ),
  };

  return {
    client,
    calls,
    inputs: (method: Method) =>
      calls.filter((call) => call.method === method).map(({ input }) => input),
    refuseNext: (method: Method, error: Error) => void refusals.set(method, error),
    /** Someone else's write. */
    replaceProject: (change: Partial<Roadmap>) => {
      projects.set(PROJECT, { ...open(PROJECT), ...change });
    },
    setEvents: (next: HermesOutput<"eventsList">["events"]) => {
      events = next;
    },
    setLinks: (next: ReadonlyArray<Link>) => {
      links = next;
    },
    /** What the next reconciliations find. */
    setFindings: (next: Partial<Report>) => {
      found = next;
    },
    setFatigue: (next: Fatigue) => {
      fatigue = next;
    },
    setSources: (next: ReadonlyArray<MemorySource>, seen: ReadonlyArray<Observation> = []) => {
      sources = next;
      observations = seen;
    },
    setBriefing: (change: Partial<Preview>) => {
      briefingChange = change;
    },
  };
}

const event = (id: string, change: Partial<HermesOutput<"eventsList">["events"][number]> = {}) => ({
  id,
  p: PROJECT,
  title: `Event ${id}`,
  date: AT,
  by: "Ana",
  source: "Hermes",
  nature: "operation" as const,
  ai: false,
  ...change,
});

/** What every write must carry. Strict equality also rejects a key sent as `undefined`. */
const written = (operation: string, revision = REVISION) => ({
  projectId: PROJECT,
  lineageId: LINEAGE,
  expectedRevision: revision,
  idempotencyKey: expect.stringMatching(new RegExp(`^${operation}-\\d+-`, "u")),
});

const openTab = (screen: Screen, name: string) =>
  userEvent.click(screen.getByRole("tab", { name, exact: true }));
const form = (screen: Screen, name: string) => screen.getByRole("form", { name, exact: true });
const projectProgress = (screen: Screen) => screen.getByTestId("hermes-project-progress");
const banner = (screen: Screen) => screen.getByTestId("hermes-da01-banner");

const renderWith = (client: HermesClient, locale = "en", canSendBriefing = true) =>
  render(<HermesManagementPage client={client} canSendBriefing={canSendBriefing} />, {
    router: "/hermes",
    locale,
  });

describe("Hermes page states", () => {
  it("announces loading under the permanent security banner", async () => {
    const hermes = fakeHermes();
    const listed = Promise.withResolvers<HermesOutput<"projectsList">>();
    await using screen = await renderWith({
      ...hermes.client,
      projectsList: () => listed.promise,
    });

    await expect.element(screen.getByRole("status")).toMatchTextContent("Loading Hermes projects");
    await expect.element(banner(screen)).toHaveAttribute("role", "region");
    await expect.element(banner(screen)).toMatchTextContent("DA-05");
    listed.resolve({ projects: [] });
    await expect.element(screen.getByTestId("hermes-empty-panel")).toBeVisible();
  });

  it("says that this is not the official product, in the reader's language", async () => {
    await using screen = await renderWith(fakeHermes().client, "pt-BR");
    const notice = screen.getByTestId("hermes-unofficial-notice");
    await expect.element(notice).toBeVisible();
    await expect.element(notice).toMatchTextContent("derivação não oficial do T3 Code");
  });

  it("creates the first project from the empty state and opens its roadmap", async () => {
    const hermes = fakeHermes();
    await using screen = await renderWith(hermes.client);
    await expect.element(screen.getByTestId("hermes-empty-panel")).toBeVisible();
    await expect.element(banner(screen)).toBeVisible();

    const create = form(screen, "Create project");
    await userEvent.fill(create.getByLabelText("Project name"), "Atlas");
    await userEvent.click(create.getByRole("button", { name: "Create project" }));

    await expect.element(screen.getByText("This project has no activities yet.")).toBeVisible();
    expect(hermes.inputs("projectsCreate")).toStrictEqual([
      {
        projectId: expect.stringMatching(/^project-/u),
        idempotencyKey: expect.stringMatching(/^project-create-/u),
        data: { name: "Atlas" },
      },
    ]);
    expect(hermes.inputs("roadmapGet")).toHaveLength(1);
  });

  it("does not present an unavailable Hermes as an empty one, and recovers on retry", async () => {
    const hermes = fakeHermes(roadmap());
    hermes.refuseNext("projectsList", new HermesUnavailableError({ operation: "projects.list" }));
    await using screen = await renderWith(hermes.client);

    const panel = screen.getByTestId("hermes-unavailable-panel");
    await expect.element(panel).toMatchTextContent("Hermes is unavailable");
    await expect.element(panel).toMatchTextContent("threads and tools are not affected");
    await expect.element(panel.getByRole("button", { name: "Back to workspace" })).toBeEnabled();
    await expect.element(screen.getByTestId("hermes-empty-panel")).not.toBeInTheDocument();
    await expect.element(banner(screen)).toBeVisible();

    await userEvent.click(panel.getByRole("button", { name: "Try again" }));
    await expect.element(projectProgress(screen)).toBeVisible();
  });

  it("stops claiming there are no projects when the first one could not be created", async () => {
    const hermes = fakeHermes();
    hermes.refuseNext(
      "projectsCreate",
      new HermesUnavailableError({ operation: "projects.create" }),
    );
    await using screen = await renderWith(hermes.client);
    const empty = screen.getByTestId("hermes-empty-panel");
    await expect.element(empty).toBeVisible();

    const create = form(screen, "Create project");
    await userEvent.fill(create.getByLabelText("Project name"), "Atlas");
    await userEvent.click(create.getByRole("button", { name: "Create project" }));
    const unavailable = screen.getByTestId("hermes-unavailable-panel");
    await expect.element(unavailable).toBeVisible();
    await expect.element(empty).not.toBeInTheDocument();

    await userEvent.click(unavailable.getByRole("button", { name: "Try again" }));
    await expect.element(empty).toBeVisible();
    await expect.element(unavailable).not.toBeInTheDocument();
    await expect.element(screen.getByTestId("hermes-error-banner")).not.toBeInTheDocument();
  });

  it("keeps the security banner in view while the project scrolls", async () => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1440, 900);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    const nodes = Array.from({ length: 12 }, (_, index) => node(`n-${index + 1}`));
    const hermes = fakeHermes(roadmap({ nodes }));
    await using screen = await renderWith(hermes.client);

    const last = form(screen, "Create dependency");
    await expect.element(last).not.toBeInViewport();
    last.element().scrollIntoView();
    await expect.element(last).toBeInViewport();
    const box = banner(screen).element().getBoundingClientRect();
    expect(box.height).toBeGreaterThan(0);
    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(box.bottom).toBeLessThanOrEqual(window.innerHeight);
  });

  it("shows no detail of an unexpected failure", async () => {
    const hermes = fakeHermes(roadmap());
    hermes.refuseNext("projectsList", new Error("token=hunter2 at C:/server/store.ts:1"));
    await using screen = await renderWith(hermes.client);

    await expect
      .element(screen.getByTestId("hermes-error-banner"))
      .toHaveAttribute("data-kind", "unknown");
    expect(screen.container.textContent).not.toContain("hunter2");
  });
});

describe("Hermes confirmations belong to one target", () => {
  it("does not carry a delete confirmation over to another project", async () => {
    const atlas = roadmap();
    const other = { projectId: "p-2", lineageId: "lineage-b", revision: 3 };
    const boreal = roadmap({ ...other, project: { ...atlas.project, id: "p-2", name: "Boreal" } });
    const hermes = fakeHermes(atlas, boreal);
    await using screen = await renderWith(hermes.client);
    const select = (id: string, name: string) =>
      userEvent.click(
        screen.getByTestId(`hermes-project-${id}`).getByRole("button", { name, exact: true }),
      );
    const deletePermanently = screen.getByRole("button", { name: "Delete permanently" });

    await userEvent.click(screen.getByText("Edit or delete this project"));
    await userEvent.click(screen.getByRole("button", { name: "Delete project Atlas" }));
    await expect
      .element(screen.getByRole("group", { name: "Delete project Atlas" }))
      .toMatchTextContent("Delete the project Atlas with its roadmap");

    await select("p-2", "Boreal");
    const deleteBoreal = screen.getByRole("button", { name: "Delete project Boreal" });
    await expect.element(deleteBoreal).toBeVisible();
    await expect.element(deletePermanently).not.toBeInTheDocument();
    // Nor does the question asked before come back with its project.
    await select(PROJECT, "Atlas");
    await expect
      .element(screen.getByRole("button", { name: "Delete project Atlas" }))
      .toBeVisible();
    await expect.element(deletePermanently).not.toBeInTheDocument();
    expect(hermes.inputs("projectsDelete")).toEqual([]);

    await select("p-2", "Boreal");
    await userEvent.click(deleteBoreal);
    await userEvent.click(deletePermanently);
    await expect.element(screen.getByTestId("hermes-project-p-2")).not.toBeInTheDocument();
    expect(hermes.inputs("projectsDelete")).toStrictEqual([
      {
        projectId: "p-2",
        lineageId: "lineage-b",
        expectedRevision: 3,
        idempotencyKey: expect.stringMatching(/^project-delete-/u),
      },
    ]);
  });

  const backupField = (screen: Screen) => form(screen, "Verify backup").getByLabelText("Backup ID");
  const verifyBackup = (screen: Screen) =>
    userEvent.click(screen.getByRole("button", { name: "Verify backup" }));

  it("forgets the check and the restore question when the backup changes", async () => {
    const hermes = fakeHermes(roadmap());
    await using screen = await renderWith(hermes.client);
    await openTab(screen, "History and backups");
    await userEvent.fill(backupField(screen), "backup-a");
    await verifyBackup(screen);
    const verification = screen.getByTestId("hermes-backup-verification");
    await expect.element(verification).toMatchTextContent("backup-a");
    await userEvent.click(screen.getByRole("button", { name: "Restore backup" }));
    const question = screen.getByRole("group", { name: "Restore backup" });
    await expect.element(question).toMatchTextContent("Restoring backup backup-a replaces");
    await expect.element(question).toMatchTextContent("state of the project Atlas");

    await userEvent.fill(backupField(screen), "backup-b");
    await expect.element(verification).not.toBeInTheDocument();
    await expect.element(question).not.toBeInTheDocument();
    expect(hermes.inputs("backupRestore")).toEqual([]);

    await userEvent.click(screen.getByRole("button", { name: "Restore backup" }));
    await expect.element(question).toMatchTextContent("Restoring backup backup-b replaces");
    await userEvent.click(screen.getByRole("button", { name: "Restore and reload" }));
    await expect.element(screen.getByTestId("hermes-backup-restored")).toBeVisible();
    expect(hermes.inputs("backupRestore")).toStrictEqual([
      { ...written("backup-restore"), backupId: "backup-b" },
    ]);
  });

  it("drops a late check of a backup that is no longer named", async () => {
    const hermes = fakeHermes(roadmap());
    const asked = vi.fn<(backupId: string) => void>();
    const checked = Promise.withResolvers<HermesOutput<"backupVerify">>();
    await using screen = await renderWith({
      ...hermes.client,
      backupVerify: ({ backupId }) => {
        asked(backupId);
        return checked.promise;
      },
    });
    await openTab(screen, "History and backups");
    await userEvent.fill(backupField(screen), "backup-a");
    await verifyBackup(screen);
    await vi.waitFor(() => expect(asked).toHaveBeenCalledWith("backup-a"));
    await userEvent.fill(backupField(screen), "backup-b");

    const late = await hermes.client.backupVerify({ projectId: PROJECT, backupId: "backup-a" });
    await act(async () => {
      checked.resolve(late);
      await checked.promise;
    });
    const verification = screen.getByTestId("hermes-backup-verification");
    await expect.element(verification).not.toBeInTheDocument();
    // Naming the first backup again needs a new check too.
    await userEvent.fill(backupField(screen), "backup-a");
    await expect.element(verification).not.toBeInTheDocument();
  });

  it("drops the late failure of an earlier check, which says nothing about the backup shown", async () => {
    const hermes = fakeHermes(roadmap());
    const first = Promise.withResolvers<HermesOutput<"backupVerify">>();
    const asked = vi.fn<(backupId: string) => void>();
    await using screen = await renderWith({
      ...hermes.client,
      backupVerify: (input) => {
        asked(input.backupId);
        return input.backupId === "backup-a" ? first.promise : hermes.client.backupVerify(input);
      },
    });
    await openTab(screen, "History and backups");
    await userEvent.fill(backupField(screen), "backup-a");
    await verifyBackup(screen);
    await vi.waitFor(() => expect(asked).toHaveBeenCalledWith("backup-a"));
    await userEvent.fill(backupField(screen), "backup-b");
    await verifyBackup(screen);
    const verification = screen.getByTestId("hermes-backup-verification");
    await expect.element(verification).toMatchTextContent("backup-b");

    await act(async () => {
      first.reject(new HermesUnavailableError({ operation: "backup.verify" }));
      await first.promise.catch(() => undefined);
    });
    await expect.element(verification).toMatchTextContent("Backup is valid");
    await expect.element(screen.getByTestId("hermes-error-banner")).not.toBeInTheDocument();
  });

  it("still shows the failure of the check that somebody waits for", async () => {
    const hermes = fakeHermes(roadmap());
    hermes.refuseNext("backupVerify", new HermesUnavailableError({ operation: "backup.verify" }));
    await using screen = await renderWith(hermes.client);
    await openTab(screen, "History and backups");
    await userEvent.fill(backupField(screen), "backup-a");
    await verifyBackup(screen);
    await expect.element(screen.getByTestId("hermes-error-banner")).toBeVisible();
  });

  it("reports a file that holds another backup, and refuses to restore it", async () => {
    const hermes = fakeHermes(roadmap());
    const other = await hermes.client.backupVerify({ projectId: PROJECT, backupId: "backup-b" });
    await using screen = await renderWith({
      ...hermes.client,
      backupVerify: async () => ({ ...other, valid: false, problems: ["other_backup"] }),
    });
    await openTab(screen, "History and backups");
    await userEvent.fill(backupField(screen), "backup-a");
    await verifyBackup(screen);
    const verification = screen.getByTestId("hermes-backup-verification");
    await expect.element(verification).toMatchTextContent("Backup is not valid");
    await expect.element(verification).toMatchTextContent("Problems found");
    await expect.element(verification).toMatchTextContent("other_backup");
    await expect.element(verification).toMatchTextContent("cannot be restored");
    const restore = screen.getByRole("button", { name: "Restore backup" });
    await expect.element(restore).toBeDisabled();

    // The refusal belongs to that backup, and another one starts without it.
    await userEvent.fill(backupField(screen), "backup-c");
    await expect.element(verification).not.toBeInTheDocument();
    await expect.element(restore).toBeEnabled();
    expect(hermes.inputs("backupRestore")).toEqual([]);
  });
});

describe("Hermes writes against an outdated project", () => {
  const addActivity = async (screen: Screen) => {
    const create = form(screen, "Create activity");
    await userEvent.fill(create.getByLabelText("Activity title"), "Draft");
    await userEvent.click(create.getByRole("button", { name: "Create activity" }));
  };

  it("offers the latest state after a revision conflict and keeps what was typed", async () => {
    const hermes = fakeHermes(roadmap());
    await using screen = await renderWith(hermes.client);
    await expect.element(projectProgress(screen)).toBeVisible();
    hermes.replaceProject({ revision: 9 });
    await addActivity(screen);

    const error = screen.getByTestId("hermes-error-banner");
    await expect.element(error).toHaveAttribute("data-kind", "conflict");
    await expect.element(error).toMatchTextContent("Your revision: 7. Current revision: 9.");
    const title = form(screen, "Create activity").getByLabelText("Activity title");
    await expect.element(title).toHaveValue("Draft");

    await userEvent.click(error.getByRole("button", { name: "Reload latest project state" }));
    await expect.element(error).not.toBeInTheDocument();
    await userEvent.click(
      form(screen, "Create activity").getByRole("button", { name: "Create activity" }),
    );
    await vi.waitFor(() =>
      expect(hermes.inputs("nodesCreate").at(-1)).toMatchObject({ expectedRevision: 9 }),
    );
  });

  it("offers the latest state after a restore changed the lineage", async () => {
    const hermes = fakeHermes(roadmap());
    await using screen = await renderWith(hermes.client);
    await expect.element(projectProgress(screen)).toBeVisible();
    hermes.replaceProject({ lineageId: "lineage-2" });
    await addActivity(screen);

    const error = screen.getByTestId("hermes-error-banner");
    await expect.element(error).toHaveAttribute("data-kind", "lineage");
    await expect.element(error).toMatchTextContent("Current lineage: lineage-2.");
    await userEvent.click(error.getByRole("button", { name: "Reload latest project state" }));
    await expect.element(error).not.toBeInTheDocument();
    await expect
      .element(screen.getByTestId(`hermes-project-${PROJECT}`))
      .toMatchTextContent("Lineage lineage-2");
  });
});

describe("Hermes progress", () => {
  it.each([
    {
      name: "100% executed, 25% complete",
      shown: progress({ execution: 100, completion: 25, count: 2, done: 1 }),
      completion: "25%",
      formal: "Formally open",
    },
    {
      name: "100% executed and complete, but not approved",
      shown: progress({
        execution: 100,
        completion: 100,
        done: 1,
        formalState: "awaiting_approval",
      }),
      completion: "100%",
      formal: "Awaiting formal approval",
    },
    {
      name: "100% complete by weight, with a light activity still left",
      shown: progress({
        execution: 100,
        completion: (100 * 200_000_000_000) / (200_000_000_000 + 0.001),
        done: 1,
        count: 2,
      }),
      completion: "99.9%",
      formal: "Formally open",
    },
    {
      name: "a float just under 100 from weighted averages",
      shown: progress({ execution: 99.99999999999999, completion: 33.333333333333336 }),
      completion: "33.3%",
      formal: "Formally open",
    },
  ])("keeps the figures apart from formal completion: $name", async (example) => {
    const hermes = fakeHermes(roadmap({ progress: example.shown }));
    await using screen = await renderWith(hermes.client);
    const shown = projectProgress(screen);

    await expect.element(shown.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "100");
    await expect.element(shown.getByTestId("hermes-execution-value")).toHaveTextContent("100%");
    const completion = shown.getByTestId("hermes-completion-value");
    await expect.element(completion).toHaveTextContent(example.completion);
    await expect
      .element(shown.getByTestId("hermes-formal-state"))
      .toHaveTextContent(example.formal);
    await expect
      .element(shown.getByTestId("hermes-formal-distinction-notice"))
      .toMatchTextContent("does not mean formal completion");
  });

  it("says formally complete only when the server does", async () => {
    const complete = progress({
      execution: 100,
      completion: 100,
      done: 1,
      formalState: "complete",
      complete: true,
    });
    const hermes = fakeHermes(roadmap({ progress: complete }));
    await using screen = await renderWith(hermes.client);
    const shown = projectProgress(screen);

    await expect
      .element(shown.getByTestId("hermes-formal-state"))
      .toHaveTextContent("Formally complete");
    await expect
      .element(shown.getByTestId("hermes-formal-distinction-notice"))
      .not.toBeInTheDocument();
  });

  it("does not contradict the figures of a group that still waits for approval", async () => {
    const waiting = progress({
      execution: 100,
      completion: 100,
      done: 1,
      formalState: "awaiting_approval",
    });
    const nodes = [
      node("n-group", { approval: "awaiting" }, waiting),
      node("n-step", { parent: "n-group" }),
    ];
    const hermes = fakeHermes(roadmap({ nodes }));
    await using screen = await renderWith(hermes.client);

    // The server counts the steps in `done`, and takes the execution of a group from them.
    const group = screen.getByTestId("hermes-node-n-group");
    await expect.element(group).toMatchTextContent("Lowest-level activities complete: 1 of 1");
    await expect.element(group).not.toMatchTextContent("formally complete");
    await expect.element(group).not.toMatchTextContent("Not started");
    await expect
      .element(screen.getByTestId("hermes-node-n-step"))
      .toMatchTextContent("Not started");
  });
});

describe("Hermes approvals", () => {
  it("approves in Portuguese from the keyboard-selected tab", async () => {
    const hermes = fakeHermes(
      roadmap({ nodes: [node("n-1")], approvals: [versioned(approval("ap-1"))] }),
    );
    await using screen = await renderWith(hermes.client, "pt-BR");
    await expect.element(banner(screen)).toMatchTextContent("Não armazene segredos reais");

    await userEvent.click(screen.getByRole("tab", { name: "Roadmap" }));
    await userEvent.keyboard("{ArrowRight}{Enter}");
    const tab = screen.getByRole("tab", { name: "Aprovações" });
    await expect.element(tab).toHaveAttribute("aria-selected", "true");
    await expect.element(tab).toHaveFocus();
    await expect.element(screen.getByRole("tabpanel")).toHaveAccessibleName("Aprovações");

    const request = screen.getByTestId("hermes-approval-ap-1");
    await expect.element(request).toMatchTextContent("delivery-revision");
    await expect.element(request).toMatchTextContent("content-hash");
    await expect.element(request).toMatchTextContent("ev-1");
    const approve = request.getByTestId("hermes-approve-button");
    await expect.element(approve).toMatchTextContent("Aprovar");
    // A reason of spaces is refused in the page, before any call.
    await userEvent.fill(request.getByLabelText("Motivo da decisão"), "   ");
    await userEvent.click(approve);
    expect(hermes.inputs("approvalsDecide")).toEqual([]);

    await userEvent.fill(request.getByLabelText("Motivo da decisão"), "Entrega conferida");
    await userEvent.click(approve);
    await expect.element(request).toMatchTextContent("Aprovada");
    await expect.element(approve).not.toBeInTheDocument();
    expect(hermes.inputs("approvalsDecide")).toStrictEqual([
      {
        ...written("approval-decide"),
        id: "ap-1",
        verdict: "Aprovar",
        reason: "Entrega conferida",
      },
    ]);
  });

  it("offers no decision on a delivery that changed, and still offers it on other kinds", async () => {
    const outdated = approval("ap-1", { deliveryRevision: null });
    const { deliveryRevision: _unused, ...scope } = approval("ap-2", { kind: "Mudança de escopo" });
    const hermes = fakeHermes(
      roadmap({ nodes: [node("n-1")], approvals: [versioned(outdated), versioned(scope)] }),
    );
    await using screen = await renderWith(hermes.client);
    await openTab(screen, "Approvals");

    const changed = screen.getByTestId("hermes-approval-ap-1");
    await expect.element(changed).toMatchTextContent("so it can no longer be decided");
    expect(changed.getByRole("button").elements()).toHaveLength(0);
    const other = screen.getByTestId("hermes-approval-ap-2");
    await expect.element(other.getByTestId("hermes-approve-button")).toBeEnabled();
    expect(other.getByRole("button").elements()).toHaveLength(3);
  });

  it("wraps around the tab list and honors Home and End", async () => {
    const hermes = fakeHermes(roadmap());
    await using screen = await renderWith(hermes.client);
    await openTab(screen, "Roadmap");
    await userEvent.keyboard("{ArrowLeft}");
    await expect.element(screen.getByRole("tab", { name: "History and backups" })).toHaveFocus();
    await userEvent.keyboard("{Home}");
    await expect.element(screen.getByRole("tab", { name: "Roadmap" })).toHaveFocus();
    await userEvent.keyboard("{End}");
    await expect
      .element(screen.getByRole("tab", { name: "History and backups" }))
      .toHaveAttribute("aria-selected", "true");
  });

  it("sends the verdict of the button pressed, and creates requests", async () => {
    const hermes = fakeHermes(
      roadmap({
        nodes: [node("n-1")],
        approvals: [versioned(approval("ap-1")), versioned(approval("ap-2"))],
      }),
    );
    await using screen = await renderWith(hermes.client);
    await openTab(screen, "Approvals");

    const decide = async (id: string, button: string) => {
      const request = screen.getByTestId(`hermes-approval-${id}`);
      await userEvent.fill(request.getByLabelText("Reason for the decision"), "Checked");
      await userEvent.click(request.getByRole("button", { name: button }));
    };
    await decide("ap-1", "Reject");
    await expect
      .element(screen.getByTestId("hermes-approval-ap-1").getByText("Rejected", { exact: true }))
      .toBeVisible();
    await decide("ap-2", "Request revision");
    await expect
      .element(screen.getByTestId("hermes-approval-ap-2").getByText("Revision requested"))
      .toBeVisible();
    expect(hermes.inputs("approvalsDecide")).toMatchObject([
      { id: "ap-1", verdict: "Rejeitar" },
      { id: "ap-2", verdict: "Solicitar revisão" },
    ]);

    const create = form(screen, "Create approval request");
    await userEvent.fill(create.getByLabelText("Title", { exact: true }), "Ship it");
    await userEvent.fill(create.getByLabelText("Justification"), "All done");
    await userEvent.click(create.getByRole("button"));
    await expect.element(screen.getByTestId("hermes-approval-ap-3")).toBeVisible();
    expect(hermes.inputs("approvalsCreate")).toStrictEqual([
      {
        ...written("approval-create", REVISION + 2),
        data: {
          node: "n-1",
          kind: "Aprovação de entrega",
          title: "Ship it",
          justification: "All done",
          gate: false,
        },
      },
    ]);
  });
});

it("renders hostile text as text everywhere", async () => {
  const hermes = fakeHermes(
    roadmap({
      project: { ...roadmap().project, name: XSS, description: XSS },
      nodes: [node("n-1", { title: XSS, description: XSS, blocked: { reason: XSS } })],
      approvals: [versioned(approval("ap-1", { title: XSS, justification: XSS }))],
      evidence: [versioned(evidence("ev-1", { title: XSS, ref: `javascript:${XSS}` }))],
      decisions: [versioned(decision("d-1", { title: XSS, why: XSS }))],
    }),
  );
  hermes.setEvents([event("e-1", { title: XSS, before: XSS, reason: XSS })]);
  await using screen = await renderWith(hermes.client);

  const expectInert = () => {
    expect(screen.container.querySelectorAll("img, script, a")).toHaveLength(0);
    expect(Reflect.get(window, "__hermesXss")).toBeUndefined();
  };
  const activity = screen.getByTestId("hermes-node-n-1");
  await userEvent.click(activity.getByRole("button"));
  await expect.element(form(screen, "Edit activity")).toBeVisible();
  await expect.element(activity).toMatchTextContent(XSS);
  expectInert();
  await openTab(screen, "Approvals");
  await expect.element(screen.getByTestId("hermes-approval-ap-1")).toMatchTextContent(XSS);
  expectInert();
  await openTab(screen, "Evidence");
  await expect.element(screen.getByTestId("hermes-evidence-ev-1")).toMatchTextContent(XSS);
  expectInert();
  await openTab(screen, "Decisions");
  await expect.element(screen.getByTestId("hermes-decision-d-1")).toMatchTextContent(XSS);
  expectInert();
  await openTab(screen, "History and backups");
  await expect
    .element(screen.getByRole("list", { name: "Project history" }))
    .toMatchTextContent(XSS);
  expectInert();
});

describe("Hermes tabs send each write to its method", () => {
  it("creates and updates activities and dependencies", async () => {
    const hermes = fakeHermes(roadmap({ nodes: [node("n-1")] }));
    await using screen = await renderWith(hermes.client);

    const create = form(screen, "Create activity");
    await userEvent.fill(create.getByLabelText("Activity title"), "Second");
    await userEvent.selectOptions(create.getByLabelText("Parent"), "n-1");
    await userEvent.fill(create.getByLabelText("Weight"), "3");
    await userEvent.click(create.getByLabelText("Requires review"));
    await userEvent.click(create.getByRole("button"));
    const second = screen.getByTestId("hermes-node-n-2");
    await expect.element(second).toBeVisible();
    expect(hermes.inputs("nodesCreate")).toStrictEqual([
      {
        ...written("node-create"),
        data: { title: "Second", parent: "n-1", weight: 3, requiresReview: true },
      },
    ]);

    await userEvent.click(second.getByRole("button"));
    const execution = form(screen, "Update execution");
    await userEvent.selectOptions(execution.getByLabelText("Execution"), "executed");
    await userEvent.click(execution.getByRole("button"));
    await expect.element(second.getByText("Executed", { exact: true })).toBeVisible();
    const content = form(screen, "Edit activity");
    await userEvent.fill(content.getByLabelText("Title", { exact: true }), "Renamed");
    await userEvent.click(content.getByRole("button"));
    await expect.element(second).toMatchTextContent("Renamed");
    // Only edited fields travel, and never together with a state.
    expect(hermes.inputs("nodesUpdate")).toStrictEqual([
      { ...written("node-update", REVISION + 1), id: "n-2", patch: { execution: "executed" } },
      { ...written("node-update", REVISION + 2), id: "n-2", patch: { title: "Renamed" } },
    ]);

    const link = form(screen, "Create dependency");
    await userEvent.selectOptions(link.getByLabelText("From activity"), "n-1");
    await userEvent.selectOptions(link.getByLabelText("To activity"), "n-2");
    await userEvent.click(link.getByRole("button"));
    const dependencies = screen.getByRole("list", { name: "Dependencies" });
    await expect.element(dependencies).toMatchTextContent("Activity n-1 → Renamed");
    await userEvent.click(dependencies.getByRole("button"));
    await expect.element(dependencies).not.toBeInTheDocument();
    expect(hermes.inputs("dependenciesCreate")).toStrictEqual([
      { ...written("dependency-create", REVISION + 3), from: "n-1", to: "n-2" },
    ]);
    expect(hermes.inputs("dependenciesDelete")).toStrictEqual([
      { ...written("dependency-delete", REVISION + 4), from: "n-1", to: "n-2" },
    ]);
  });

  it("keeps the edits of a criterion inside the whole list", async () => {
    const criteria = [
      { id: "c-1", text: "Tests pass", met: false, required: true },
      { id: "c-2", text: "Reviewed", met: true, required: false },
    ];
    const hermes = fakeHermes(roadmap({ nodes: [node("n-1", { criteria })] }));
    await using screen = await renderWith(hermes.client);
    await userEvent.click(screen.getByTestId("hermes-node-n-1").getByRole("button"));
    await userEvent.click(screen.getByRole("button", { name: "Mark as met" }));
    await vi.waitFor(() =>
      expect(hermes.inputs("nodesUpdate")).toStrictEqual([
        {
          ...written("node-update"),
          id: "n-1",
          patch: { criteria: [{ ...criteria[0], met: true }, criteria[1]] },
        },
      ]),
    );
  });

  it("sends nothing, and says so, where no safe key can be made", async () => {
    const hermes = fakeHermes(roadmap({ nodes: [node("n-1")] }));
    await using screen = await renderWith(hermes.client);
    await userEvent.click(screen.getByTestId("hermes-node-n-1").getByRole("button"));
    const add = form(screen, "Add criterion");
    await userEvent.fill(add.getByLabelText("New criterion", { exact: true }), "Reviewed");
    using _crypto = stubGlobal("crypto", undefined);
    await userEvent.click(add.getByRole("button"));

    await expect
      .element(screen.getByTestId("hermes-error-banner"))
      .toHaveAttribute("data-kind", "unavailable");
    await expect.element(add.getByRole("button")).toBeEnabled();
    expect(hermes.inputs("nodesUpdate")).toEqual([]);
  });

  it("registers, verifies, and deletes evidence", async () => {
    const hermes = fakeHermes(roadmap({ nodes: [node("n-1")] }));
    await using screen = await renderWith(hermes.client);
    await openTab(screen, "Evidence");

    const create = form(screen, "Register evidence");
    await userEvent.fill(create.getByLabelText("Title", { exact: true }), "Report");
    await userEvent.fill(create.getByLabelText("Author"), "Ana");
    await userEvent.fill(create.getByLabelText("Reference"), "docs/report.md");
    await userEvent.selectOptions(create.getByLabelText("Evidence type"), "Documento");
    await userEvent.click(create.getByRole("button"));
    const item = screen.getByTestId("hermes-evidence-ev-1");
    await expect.element(item.getByText("Declared", { exact: true })).toBeVisible();
    expect(hermes.inputs("evidenceCreate")).toStrictEqual([
      {
        ...written("evidence-create"),
        data: {
          node: "n-1",
          type: "Documento",
          title: "Report",
          author: "Ana",
          submitted: true,
          ref: "docs/report.md",
        },
      },
    ]);

    await userEvent.click(item.getByRole("button", { name: "Verify evidence Report" }));
    await expect.element(item.getByText("Verified", { exact: true })).toBeVisible();
    await userEvent.click(item.getByRole("button", { name: "Delete evidence Report" }));
    expect(hermes.inputs("evidenceDelete")).toEqual([]);
    await userEvent.click(item.getByRole("button", { name: "Delete permanently" }));
    await expect.element(item).not.toBeInTheDocument();
    expect(hermes.inputs("evidenceVerify")).toStrictEqual([
      { ...written("evidence-verify", REVISION + 1), id: "ev-1" },
    ]);
    expect(hermes.inputs("evidenceDelete")).toStrictEqual([
      { ...written("evidence-delete", REVISION + 2), id: "ev-1" },
    ]);
  });

  it("creates and updates decisions", async () => {
    const hermes = fakeHermes(roadmap({ nodes: [node("n-1")] }));
    await using screen = await renderWith(hermes.client);
    await openTab(screen, "Decisions");

    const create = form(screen, "Create decision");
    await userEvent.fill(create.getByLabelText("Title", { exact: true }), "Use SQLite");
    await userEvent.fill(create.getByLabelText("Risks, one per line"), "Locking\n\nSize");
    await userEvent.click(create.getByRole("button"));
    const item = screen.getByTestId("hermes-decision-d-1");
    await userEvent.click(item.getByText("Edit decision", { exact: true }));
    const edit = form(screen, "Edit decision Use SQLite");
    await userEvent.selectOptions(edit.getByLabelText("Decision status"), "Em análise");
    await userEvent.click(edit.getByRole("button"));
    await vi.waitFor(() =>
      expect(hermes.inputs("decisionsUpdate")).toStrictEqual([
        {
          ...written("decision-update", REVISION + 1),
          id: "d-1",
          patch: { status: "Em análise" },
        },
      ]),
    );
    expect(hermes.inputs("decisionsCreate")).toStrictEqual([
      {
        ...written("decision-create"),
        data: { node: "n-1", title: "Use SQLite", risks: ["Locking", "Size"] },
      },
    ]);
  });

  it("creates, updates, and deletes milestones", async () => {
    const hermes = fakeHermes(roadmap({ nodes: [node("n-1")] }));
    await using screen = await renderWith(hermes.client);
    await openTab(screen, "Milestones");

    const create = form(screen, "Create milestone");
    await userEvent.fill(create.getByLabelText("Milestone title"), "Beta");
    await userEvent.fill(create.getByLabelText("Due date"), "2026-03-01");
    await userEvent.click(create.getByLabelText("Activity n-1"));
    await userEvent.click(create.getByRole("button"));
    const item = screen.getByTestId("hermes-milestone-ms-1");
    await userEvent.click(item.getByText("Edit milestone", { exact: true }));
    const edit = form(screen, "Edit milestone Beta");
    await userEvent.fill(edit.getByLabelText("Due date"), "");
    await userEvent.click(edit.getByRole("button"));
    await vi.waitFor(() =>
      expect(hermes.inputs("milestonesUpdate")).toStrictEqual([
        { ...written("milestone-update", REVISION + 1), id: "ms-1", patch: { due: null } },
      ]),
    );
    await userEvent.click(item.getByRole("button", { name: "Delete milestone Beta" }));
    await userEvent.click(item.getByRole("button", { name: "Delete permanently" }));
    await expect.element(item).not.toBeInTheDocument();
    expect(hermes.inputs("milestonesCreate")).toStrictEqual([
      {
        ...written("milestone-create"),
        data: { title: "Beta", members: ["n-1"], due: "2026-03-01", approval: "not_required" },
      },
    ]);
    expect(hermes.inputs("milestonesDelete")).toStrictEqual([
      { ...written("milestone-delete", REVISION + 2), id: "ms-1" },
    ]);
  });

  it("pages the history, records a snapshot, and creates, verifies, and restores a backup", async () => {
    const hermes = fakeHermes(roadmap({ nodes: [node("n-1")] }));
    hermes.setEvents([event("e-1"), event("e-2")]);
    await using screen = await renderWith(hermes.client);
    await openTab(screen, "History and backups");

    const history = screen.getByRole("list", { name: "Project history" });
    await expect.element(history).toMatchTextContent("Event e-1");
    await expect.element(history).not.toMatchTextContent("Event e-2");
    await userEvent.click(screen.getByRole("button", { name: "Load more events" }));
    await expect.element(history).toMatchTextContent("Event e-2");
    expect(hermes.inputs("eventsList").at(-1)).toStrictEqual({
      projectId: PROJECT,
      cursor: "1",
      limit: 50,
    });

    const snapshot = form(screen, "Create snapshot");
    await userEvent.fill(snapshot.getByLabelText("Snapshot label"), "Before release");
    await userEvent.click(snapshot.getByRole("button"));
    const snapshots = screen.getByRole("list", { name: "Snapshots" });
    await expect.element(snapshots).toMatchTextContent("Before release");
    await expect.element(snapshots).toMatchTextContent("25%");
    expect(hermes.inputs("snapshotsCreate")).toStrictEqual([
      { ...written("snapshot-create"), data: { label: "Before release" } },
    ]);

    await userEvent.click(screen.getByRole("button", { name: "Create backup" }));
    await expect
      .element(screen.getByTestId("hermes-backup-created"))
      .toMatchTextContent("backup-1");
    await userEvent.click(screen.getByRole("button", { name: "Verify backup" }));
    const verification = screen.getByTestId("hermes-backup-verification");
    await expect.element(verification).toMatchTextContent("Backup is valid");
    await expect.element(verification).toMatchTextContent("a".repeat(64));

    await userEvent.click(screen.getByRole("button", { name: "Restore backup" }));
    await expect
      .element(screen.getByRole("group", { name: "Restore backup" }))
      .toMatchTextContent("starts a new lineage");
    expect(hermes.inputs("backupRestore")).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: "Restore and reload" }));
    await expect
      .element(screen.getByTestId("hermes-backup-restored"))
      .toMatchTextContent("lineage-restored");
    expect(hermes.inputs("backupCreate")).toStrictEqual([written("backup-create", REVISION + 1)]);
    expect(hermes.inputs("backupVerify")).toStrictEqual([
      { projectId: PROJECT, backupId: "backup-1" },
    ]);
    expect(hermes.inputs("backupRestore")).toStrictEqual([
      { ...written("backup-restore", REVISION + 1), backupId: "backup-1" },
    ]);
  });
});

describe("Hermes governed briefings", () => {
  const consentTo = (screen: Screen) =>
    screen.getByRole("checkbox", { name: /^I read this preview/u });
  const sendButton = (screen: Screen) => screen.getByRole("button", { name: "Send briefing" });
  const previewPanel = (screen: Screen) => screen.getByTestId("hermes-briefing-preview");
  const briefingForm = (screen: Screen) => form(screen, "Prepare a briefing");
  const generate = (screen: Screen) =>
    userEvent.click(briefingForm(screen).getByRole("button", { name: "Generate preview" }));
  const previewAndConsent = async (screen: Screen) => {
    await generate(screen);
    await expect.element(previewPanel(screen)).toBeVisible();
    await userEvent.click(consentTo(screen));
    await expect.element(sendButton(screen)).toBeEnabled();
  };
  const project = () => roadmap({ nodes: [node("n-1"), node("n-2")] });

  it("allows no category until one is chosen, and warns before anything is generated", async () => {
    const hermes = fakeHermes(project());
    await using screen = await renderWith(hermes.client);
    await openTab(screen, "Context");

    await expect
      .element(screen.getByTestId("hermes-briefing-redaction-notice"))
      .toMatchTextContent("does not guarantee the absence of secrets");
    await expect
      .element(screen.getByTestId("hermes-briefing-residual-risk"))
      .toMatchTextContent(
        "Manual paste, composer attachments, the terminal, MCP, and other channels",
      );
    const choices = briefingForm(screen).getByRole("checkbox");
    expect(choices.elements()).toHaveLength(7);
    for (const choice of choices.all()) await expect.element(choice).not.toBeChecked();
    await expect.element(sendButton(screen)).toBeDisabled();
    await expect.element(screen.getByText("No briefings sent.")).toBeVisible();

    await generate(screen);
    await expect.element(previewPanel(screen)).toBeVisible();
    expect(hermes.inputs("contextPreview")).toStrictEqual([
      {
        projectId: PROJECT,
        profile: "briefing",
        scope: { type: "project" },
        allowedCategories: [],
        maxChars: 20_000,
      },
    ]);
  });

  it("shows the exact text, its digest, and everything that was left out", async () => {
    const hermes = fakeHermes(project());
    hermes.setBriefing({
      omittedItems: [{ id: "doc-1", title: "Runbook", reason: "over the limit" }],
      warnings: ["Text cut at the limit"],
      redactionCount: 2,
    });
    await using screen = await renderWith(hermes.client);
    await openTab(screen, "Context");
    const fields = briefingForm(screen);
    await userEvent.selectOptions(fields.getByLabelText("Profile"), "audit");
    await userEvent.selectOptions(fields.getByLabelText("Scope"), "n-2");
    await userEvent.fill(fields.getByLabelText("Maximum characters"), "120000");
    await userEvent.click(fields.getByLabelText("Evidence and audits"));
    await userEvent.click(fields.getByLabelText("Overview, goals, and scope"));
    await generate(screen);

    const panel = previewPanel(screen);
    await expect.element(panel).toMatchTextContent(PRESENTED);
    await expect.element(panel).toMatchTextContent("Secrets removed2");
    await expect
      .element(screen.getByRole("region", { name: "Briefing text" }))
      .toHaveTextContent(briefingText("audit"));
    const omissions = screen.getByTestId("hermes-briefing-omissions");
    await expect.element(omissions).toMatchTextContent("Runbook: over the limit");
    await expect.element(omissions).toMatchTextContent("Text cut at the limit");
    await expect.element(omissions).toMatchTextContent("Decisions and open questions");
    await expect.element(omissions).not.toMatchTextContent("Evidence and audits");
    expect(hermes.inputs("contextPreview")).toStrictEqual([
      {
        projectId: PROJECT,
        profile: "audit",
        scope: { type: "node", ids: ["n-2"] },
        allowedCategories: ["overview", "evidence"],
        maxChars: 120_000,
      },
    ]);
  });

  it("asks the server for nothing over the limit of one message", async () => {
    const hermes = fakeHermes(project());
    await using screen = await renderWith(hermes.client);
    await openTab(screen, "Context");
    await userEvent.fill(briefingForm(screen).getByLabelText("Maximum characters"), "120001");
    await generate(screen);
    await expect.element(previewPanel(screen)).not.toBeInTheDocument();
    expect(hermes.inputs("contextPreview")).toEqual([]);
  });

  const select = (label: string, value: string) => (screen: Screen) =>
    userEvent.selectOptions(briefingForm(screen).getByLabelText(label), value);
  const toggle = (screen: Screen) =>
    userEvent.click(briefingForm(screen).getByLabelText("Evidence and audits"));
  const limit = (value: string) => (screen: Screen) =>
    userEvent.fill(briefingForm(screen).getByLabelText("Maximum characters"), value);
  it.each([
    ["profile", select("Profile", "full"), select("Profile", "briefing")],
    ["scope", select("Scope", "n-1"), select("Scope", "")],
    ["categories", toggle, toggle],
    ["limit", limit("500"), limit("20000")],
    ["target", select("Target", "t3_thread"), select("Target", "governed_export")],
  ])(
    "needs a new preview and consent after the %s changed and came back",
    async (_name, there, back) => {
      const hermes = fakeHermes(project());
      await using screen = await renderWith(hermes.client);
      await openTab(screen, "Context");
      await previewAndConsent(screen);

      await there(screen);
      await expect.element(previewPanel(screen)).not.toBeInTheDocument();
      await expect.element(sendButton(screen)).toBeDisabled();
      await back(screen);
      await expect.element(previewPanel(screen)).not.toBeInTheDocument();
      await expect.element(sendButton(screen)).toBeDisabled();

      // The very same text again is still a new preview.
      await generate(screen);
      await expect.element(consentTo(screen)).not.toBeChecked();
      await expect.element(sendButton(screen)).toBeDisabled();
      expect(hermes.inputs("contextSend")).toEqual([]);
    },
  );

  it("carries no preview or consent over to another project and back", async () => {
    const hermes = fakeHermes(
      project(),
      roadmap({ projectId: "p-2", project: { ...roadmap().project, id: "p-2", name: "Other" } }),
    );
    await using screen = await renderWith(hermes.client);
    await openTab(screen, "Context");
    await previewAndConsent(screen);

    for (const [id, name] of [
      ["p-2", "Other"],
      [PROJECT, roadmap().project.name],
    ] as const) {
      await userEvent.click(
        screen.getByTestId(`hermes-project-${id}`).getByRole("button", { name, exact: true }),
      );
      await expect
        .element(screen.getByRole("heading", { name: `Project progress: ${name}` }))
        .toBeVisible();
      await expect.element(previewPanel(screen)).not.toBeInTheDocument();
      await openTab(screen, "Context");
      await expect.element(previewPanel(screen)).not.toBeInTheDocument();
      await expect.element(sendButton(screen)).toBeDisabled();
    }
  });

  it("drops a late preview of an earlier selection, even once that selection is back", async () => {
    const hermes = fakeHermes(project());
    const answers = [Promise.withResolvers<Preview>(), Promise.withResolvers<Preview>()] as const;
    const asked = vi.fn<(input: HermesInput<"contextPreview">) => void>();
    await using screen = await renderWith({
      ...hermes.client,
      contextPreview: (input) => {
        asked(input);
        return (asked.mock.calls.length === 1 ? answers[0] : answers[1]).promise;
      },
    });
    await openTab(screen, "Context");
    await generate(screen);
    await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(1));
    await select("Profile", "full")(screen);
    await select("Profile", "briefing")(screen);
    await generate(screen);
    await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(2));

    const input = asked.mock.calls[0]?.[0];
    if (input === undefined) throw new Error("No preview was asked for");
    await act(async () => {
      answers[0].resolve(briefing(input, { presentedMarkdown: "outdated text" }));
      await answers[0].promise;
    });
    await expect.element(previewPanel(screen)).not.toBeInTheDocument();
    await act(async () => {
      answers[1].resolve(briefing(input, { presentedMarkdown: "current text" }));
      await answers[1].promise;
    });
    await expect.element(previewPanel(screen)).toMatchTextContent("current text");
    await expect.element(previewPanel(screen)).not.toMatchTextContent("outdated text");
  });

  it("sends only after consent, then lists every digest without claiming receipt", async () => {
    const hermes = fakeHermes(project());
    await using screen = await renderWith(hermes.client);
    await openTab(screen, "Context");
    await generate(screen);
    await expect.element(previewPanel(screen)).toBeVisible();
    await expect.element(sendButton(screen)).toBeDisabled();
    await userEvent.click(consentTo(screen));
    await userEvent.click(consentTo(screen));
    await expect.element(sendButton(screen)).toBeDisabled();
    expect(hermes.inputs("contextSend")).toEqual([]);

    await userEvent.click(consentTo(screen));
    await userEvent.click(sendButton(screen));
    const outcome = screen.getByTestId("hermes-briefing-sent");
    await expect.element(outcome).toMatchTextContent("Receipt not verified");
    await expect
      .element(outcome.getByRole("region", { name: "Authorized text" }))
      .toHaveTextContent(briefingText("briefing"));
    const table = screen.getByRole("table", { name: "Sent briefings" });
    await expect.element(table).toMatchTextContent("Receipt not verified");
    await expect.element(table).toMatchTextContent("Governed export");
    for (const name of ["Constructed", "Presented", "Authorized", "Sent"]) {
      await expect
        .element(table.getByRole("columnheader", { name: `${name} SHA-256` }))
        .toBeInTheDocument();
    }
    await expect.element(table.getByRole("cell", { name: CONSTRUCTED })).toBeInTheDocument();
    expect(table.getByRole("cell", { name: PRESENTED }).elements()).toHaveLength(3);
    // The project moved on, so the same preview cannot be sent twice.
    await expect.element(previewPanel(screen)).not.toBeInTheDocument();
    await expect.element(sendButton(screen)).toBeDisabled();
    expect(hermes.inputs("contextSend")).toStrictEqual([
      {
        ...written("context-send"),
        profile: "briefing",
        scope: { type: "project" },
        allowedCategories: [],
        maxChars: 20_000,
        target: { kind: "governed_export" },
        consent: true,
        consentSha256: PRESENTED,
      },
    ]);
  });

  it("retries a failed send to a thread as the same send", async () => {
    const hermes = fakeHermes(project());
    await using screen = await renderWith(hermes.client);
    await openTab(screen, "Context");
    await select("Target", "t3_thread")(screen);
    await generate(screen);
    // A thread must be named first.
    expect(hermes.inputs("contextPreview")).toEqual([]);
    await userEvent.fill(briefingForm(screen).getByLabelText("Thread ID"), " thread-9 ");
    await previewAndConsent(screen);
    await expect.element(consentTo(screen)).toHaveAccessibleName(/to thread thread-9\.$/u);

    hermes.refuseNext("contextSend", new HermesUnavailableError({ operation: "context.send" }));
    await userEvent.click(sendButton(screen));
    await expect
      .element(screen.getByTestId("hermes-error-banner"))
      .toHaveAttribute("data-kind", "unavailable");
    await expect.element(screen.getByText("No briefings sent.")).toBeVisible();
    await userEvent.click(sendButton(screen));
    await expect
      .element(screen.getByTestId("hermes-briefing-sent"))
      .toMatchTextContent("Briefing handed to thread thread-9.");

    const [first, second] = hermes.inputs("contextSend");
    expect(first).toMatchObject({ target: { kind: "t3_thread", threadId: "thread-9" } });
    expect(second).toStrictEqual(first);
  });

  it("asks for a new preview when the text is no longer the one that was read", async () => {
    const hermes = fakeHermes(project());
    await using screen = await renderWith(hermes.client);
    await openTab(screen, "Context");
    await previewAndConsent(screen);
    hermes.refuseNext(
      "contextSend",
      new HermesConflictError({
        collection: "briefing",
        id: PROJECT,
        expectedRevision: REVISION,
        currentRevision: REVISION,
      }),
    );
    await userEvent.click(sendButton(screen));
    await expect
      .element(screen.getByTestId("hermes-error-banner"))
      .toMatchTextContent("The briefing is no longer the text you read.");
  });

  it("explains a refused preview without repeating what the server found", async () => {
    const hermes = fakeHermes(project());
    hermes.refuseNext(
      "contextPreview",
      new HermesValidationError({
        operation: "context.preview",
        reason: "residual_secret: provider_token",
      }),
    );
    await using screen = await renderWith(hermes.client);
    await openTab(screen, "Context");
    await generate(screen);
    const refused = screen.getByTestId("hermes-briefing-refused");
    await expect.element(refused).toMatchTextContent("still looks like it holds a secret");
    await expect.element(refused).not.toMatchTextContent("provider_token");
    await expect.element(sendButton(screen)).toBeDisabled();
    await generate(screen);
    await expect.element(previewPanel(screen)).toBeVisible();
    await expect.element(refused).not.toBeInTheDocument();
  });

  it("shows markup in a briefing as text", async () => {
    const hermes = fakeHermes(project());
    hermes.setBriefing({
      presentedMarkdown: XSS,
      warnings: [XSS],
      omittedItems: [{ id: "x", title: XSS, reason: XSS }],
    });
    await using screen = await renderWith(hermes.client);
    await openTab(screen, "Context");
    await generate(screen);
    const text = screen.getByRole("region", { name: "Briefing text" });
    await expect.element(text).toHaveTextContent(XSS);
    expect(text.element().tagName).toBe("PRE");
    expect(text.element().childElementCount).toBe(0);
    expect(previewPanel(screen).element().querySelector("img, script")).toBeNull();
    expect(Object.hasOwn(window, "__hermesXss")).toBe(false);
  });

  it("speaks Portuguese about consent, sending, and receipt", async () => {
    const hermes = fakeHermes(project());
    await using screen = await renderWith(hermes.client, "pt-BR");
    await openTab(screen, "Contexto");
    await userEvent.click(screen.getByRole("button", { name: "Gerar prévia" }));
    await userEvent.click(screen.getByRole("checkbox", { name: /^Li esta prévia/u }));
    await userEvent.click(screen.getByRole("button", { name: "Enviar briefing" }));
    await expect
      .element(screen.getByRole("table", { name: "Briefings enviados" }))
      .toMatchTextContent("Recebimento não verificado");
    await expect
      .element(screen.getByTestId("hermes-briefing-residual-risk"))
      .toMatchTextContent("continuam sendo um risco residual");
    await expect.element(screen.getByTestId("hermes-briefing-readonly")).not.toBeInTheDocument();
  });

  it("lets a read-only session preview a briefing, but not send it", async () => {
    const hermes = fakeHermes(project());
    await using screen = await renderWith(hermes.client, "pt-BR", false);
    await openTab(screen, "Contexto");
    const notice = screen.getByTestId("hermes-briefing-readonly");
    await expect.element(notice).toHaveAttribute("role", "alert");
    await expect.element(notice).toMatchTextContent("Esta sessão é somente leitura");
    await expect.element(notice).toMatchTextContent("não tem permissão para enviar briefings");
    await userEvent.click(screen.getByRole("button", { name: "Gerar prévia" }));
    await userEvent.click(screen.getByRole("checkbox", { name: /^Li esta prévia/u }));
    await expect.element(screen.getByRole("button", { name: "Enviar briefing" })).toBeDisabled();
    expect(hermes.inputs("contextSend")).toEqual([]);
  });
});

describe("Hermes sessions and continuity", () => {
  const TAB = "Sessions and continuity";
  const project = () => roadmap({ nodes: [node("n-1"), node("n-2")] });
  const report = (screen: Screen) => screen.getByTestId("hermes-reconciliation-report");
  const reconcile = (screen: Screen) =>
    userEvent.click(screen.getByRole("button", { name: "Reconcile T3 links" }));

  it("links sessions, captures candidate evidence, and deletes only the reference", async () => {
    const hermes = fakeHermes(project());
    await using screen = await renderWith(hermes.client);
    await openTab(screen, TAB);
    await expect.element(banner(screen)).toBeVisible();
    await expect
      .element(screen.getByTestId("hermes-candidate-notice"))
      .toMatchTextContent("Candidate evidence never concludes, reviews, or approves");

    const create = form(screen, "Link a T3 session");
    await userEvent.selectOptions(create.getByLabelText("Activity"), "n-2");
    await userEvent.selectOptions(create.getByLabelText("Kind"), "run");
    await userEvent.selectOptions(create.getByLabelText("Role"), "primary");
    await userEvent.fill(create.getByLabelText("T3 identifier"), "run-1");
    await userEvent.fill(create.getByLabelText("Environment"), "local");
    await userEvent.click(create.getByRole("button", { name: "Create link" }));
    // A run without its thread could never be observed, so the page asks for it first.
    expect(hermes.inputs("linksCreate")).toEqual([]);
    await userEvent.fill(create.getByLabelText("Parent thread ID"), "thread-1");
    await userEvent.click(create.getByRole("button", { name: "Create link" }));

    const item = screen.getByTestId("hermes-t3-link-l-1");
    await expect.element(item).toMatchTextContent("run-1");
    await expect.element(item).toMatchTextContent("Primary");
    await expect.element(item).toMatchTextContent("Link active");
    await expect.element(item).toMatchTextContent("Activity n-2");
    expect(hermes.inputs("linksCreate")).toStrictEqual([
      {
        ...written("link-create"),
        data: {
          node: "n-2",
          environment: "local",
          targetKind: "run",
          externalId: "run-1",
          role: "primary",
          parentThreadId: "thread-1",
        },
      },
    ]);

    await userEvent.click(
      item.getByRole("button", { name: "Capture candidate evidence from run-1" }),
    );
    await vi.waitFor(() =>
      expect(hermes.inputs("linksCaptureEvidence")).toStrictEqual([
        {
          ...written("evidence-capture", REVISION + 1),
          node: "n-2",
          source: { kind: "link", id: "l-1" },
        },
      ]),
    );
    // Saving it reloads the list, which would close a question asked before that.
    await expect
      .element(item.getByRole("button", { name: "Capture candidate evidence from run-1" }))
      .toBeEnabled();

    await userEvent.click(item.getByRole("button", { name: "Delete link run-1" }));
    expect(hermes.inputs("linksDelete")).toEqual([]);
    const question = item.getByRole("group", { name: "Delete link run-1" });
    await expect.element(question).toMatchTextContent("Only the reference goes away");
    await userEvent.click(question.getByRole("button", { name: "Delete link", exact: true }));
    await expect.element(item).not.toBeInTheDocument();
    expect(hermes.inputs("linksDelete")).toStrictEqual([
      { ...written("link-delete", REVISION + 2), id: "l-1" },
    ]);
  });

  it("shows what a reconciliation found, and moves no activity because of it", async () => {
    const hermes = fakeHermes(project());
    const worktree = t3Link("l-1", {
      targetKind: "worktree",
      externalId: "C:/work/step",
      state: "orphan",
      lastObservedStatus: "absent",
    });
    const remote = t3Link("l-2", { environment: "elsewhere", state: "unavailable" });
    hermes.setLinks([worktree, remote]);
    hermes.setFindings({
      hasChanges: true,
      changedLinks: [{ record: worktree, previousState: "active" }],
      externalChildRuns: [
        {
          environment: "local",
          threadId: "thread-child",
          runId: "run-child",
          parentThreadId: "thread-1",
          status: "running",
        },
      ],
      ungovernedHandoffs: [
        {
          environment: "local",
          handoffId: "handoff-1",
          fromThreadId: "thread-1",
          toThreadId: "thread-2",
          governance: "ungoverned",
        },
      ],
      dispatches: [
        { dispatchKey: "aaaaaaaaaaaa", outcome: "accepted" },
        { dispatchKey: "bbbbbbbbbbbb", outcome: "unavailable" },
      ],
    });
    await using screen = await renderWith(hermes.client);
    await openTab(screen, TAB);
    await expect
      .element(screen.getByTestId("hermes-t3-link-l-1"))
      .toMatchTextContent("Link orphaned");
    await expect
      .element(screen.getByTestId("hermes-t3-link-l-2"))
      .toMatchTextContent("Link unavailable");
    await expect.element(report(screen)).not.toBeInTheDocument();

    await reconcile(screen);
    await expect
      .element(report(screen))
      .toMatchTextContent("C:/work/step: Link active → Link orphaned");
    await expect.element(report(screen)).toMatchTextContent("thread-1 → run-child · running");
    await expect.element(report(screen)).toMatchTextContent("aaaaaaaaaaaa: T3 accepted");
    await expect
      .element(report(screen))
      .toMatchTextContent("bbbbbbbbbbbb: T3 could not answer, so the reservation stays");
    const ungoverned = screen.getByTestId("hermes-ungoverned-handoffs");
    await expect.element(ungoverned).toMatchTextContent("thread-1 → thread-2");
    await expect.element(ungoverned).toMatchTextContent("without a briefing from Hermes");
    expect(hermes.inputs("linksReconcile")).toStrictEqual([written("links-reconcile")]);
    expect(hermes.inputs("nodesUpdate")).toEqual([]);

    hermes.setFindings({});
    await reconcile(screen);
    await expect.element(report(screen)).toMatchTextContent("Nothing changed");
    await expect.element(ungoverned).not.toBeInTheDocument();
  });

  it("records a governed handoff only for a briefing that was sent", async () => {
    const hermes = fakeHermes(project());
    await using screen = await renderWith(hermes.client);
    await openTab(screen, TAB);
    const handoffs = screen.getByRole("region", { name: "Governed handoffs" });
    await expect.element(handoffs).toMatchTextContent("Send a briefing in the Context tab first");
    await expect
      .element(screen.getByRole("form", { name: "Record a governed handoff" }))
      .not.toBeInTheDocument();

    await hermes.client.contextSend({
      projectId: PROJECT,
      lineageId: LINEAGE,
      expectedRevision: REVISION,
      idempotencyKey: "sent-elsewhere",
      profile: "briefing",
      scope: { type: "project" },
      allowedCategories: [],
      maxChars: 1000,
      target: { kind: "governed_export" },
      consent: true,
      consentSha256: PRESENTED,
    });
    // The briefing moved the project on, so this page first has to catch up with it.
    await userEvent.click(screen.getByRole("button", { name: "Reconcile T3 links" }));
    await userEvent.click(screen.getByRole("button", { name: "Reload latest project state" }));
    await openTab(screen, "Roadmap");
    await openTab(screen, TAB);

    const create = form(screen, "Record a governed handoff");
    await userEvent.selectOptions(create.getByLabelText("Briefing sent"), "briefing-1");
    await userEvent.fill(create.getByLabelText("From thread ID"), "thread-1");
    await userEvent.fill(create.getByLabelText("To thread ID"), "thread-2");
    await userEvent.fill(create.getByLabelText("Environment"), "local");
    await userEvent.fill(create.getByLabelText("Handoff summary"), XSS);
    await userEvent.click(create.getByRole("button", { name: "Record handoff" }));

    const item = screen.getByTestId("hermes-handoff-h-1");
    await expect.element(item).toMatchTextContent("thread-1 → thread-2");
    await expect.element(item).toMatchTextContent("Governed");
    await expect.element(item).toMatchTextContent(PRESENTED);
    await expect.element(item).toMatchTextContent("a".repeat(64));
    expect(item.element().querySelector("img, script")).toBeNull();
    expect(Object.hasOwn(window, "__hermesXss")).toBe(false);
    expect(hermes.inputs("handoffsCreate")).toStrictEqual([
      {
        ...written("handoff-create", REVISION + 1),
        data: {
          node: "n-1",
          environment: "local",
          fromThreadId: "thread-1",
          toThreadId: "thread-2",
          manifestId: "briefing-1",
          summary: XSS,
        },
      },
    ]);
    expect(hermes.inputs("approvalsDecide")).toEqual([]);
  });

  it("shows how often work had to be approved again", async () => {
    const hermes = fakeHermes(project());
    hermes.setFatigue({
      ...NO_FATIGUE,
      invalidationsTotal: 5,
      invalidationsByCause: { ...NO_FATIGUE.invalidationsByCause, material_edit: 3, other: 2 },
      reapprovalCycles: 4,
      avgDeliveriesPerAcceptedNode: 2.5,
      perNode: [
        {
          node: "n-1",
          title: "Activity n-1",
          invalidations: 5,
          reapprovals: 4,
          deliveries: 6,
          reviewStale: true,
        },
      ],
    });
    await using screen = await renderWith(hermes.client);
    await openTab(screen, TAB);
    const row = (key: string) => screen.getByTestId(`hermes-fatigue-${key}`);
    await expect.element(row("invalidations")).toMatchTextContent("Approvals lost5");
    await expect.element(row("material_edit")).toMatchTextContent("delivered content3");
    await expect.element(row("cycles")).toMatchTextContent("Repeated approvals4");
    await expect.element(row("average")).toMatchTextContent("2.5");
    await expect
      .element(screen.getByRole("table", { name: "Re-approval metrics by activity" }))
      .toMatchTextContent("May be out of date");
  });

  it("explains a session that is already linked, and keeps what was typed", async () => {
    const hermes = fakeHermes(project());
    hermes.refuseNext(
      "linksCreate",
      new HermesConflictError({
        collection: "t3Links",
        id: "l-1",
        expectedRevision: null,
        currentRevision: null,
      }),
    );
    await using screen = await renderWith(hermes.client);
    await openTab(screen, TAB);
    const create = form(screen, "Link a T3 session");
    await userEvent.fill(create.getByLabelText("T3 identifier"), "thread-1");
    await userEvent.fill(create.getByLabelText("Environment"), "local");
    await userEvent.click(create.getByRole("button", { name: "Create link" }));
    await expect
      .element(screen.getByTestId("hermes-error-banner"))
      .toMatchTextContent("already has a link to this session");
    await expect.element(create.getByLabelText("T3 identifier")).toHaveValue("thread-1");
  });

  it("speaks Portuguese and is reached from the keyboard", async () => {
    const hermes = fakeHermes(project());
    await using screen = await renderWith(hermes.client, "pt-BR");
    await openTab(screen, "Contexto");
    await userEvent.keyboard("{ArrowRight}");
    const tab = screen.getByRole("tab", { name: "Sessões e continuidade" });
    await expect.element(tab).toHaveFocus();
    await expect.element(tab).toHaveAttribute("aria-selected", "true");
    await userEvent.click(screen.getByRole("button", { name: "Reconciliar vínculos T3" }));
    await expect.element(report(screen)).toMatchTextContent("Nada mudou");
    await expect
      .element(screen.getByTestId("hermes-candidate-notice"))
      .toMatchTextContent("evidência candidata nunca conclui");
  });
});

describe("Hermes memory sources", () => {
  const project = () => roadmap({ nodes: [node("n-1")] });
  const source = (screen: Screen, id: string) => screen.getByTestId(`hermes-source-${id}`);

  const open = async (client: HermesClient) => {
    const screen = await renderWith(client);
    await openTab(screen, "Context");
    return screen;
  };

  it("lists a source with its references, and tells the last known from the current", async () => {
    const hermes = fakeHermes(project());
    hermes.setSources(
      [memorySource("src-1", { label: XSS, observation: "obs-src-1" })],
      [
        observation([
          item("a"),
          item("gone", { state: "omitted", reason: "not_found" }),
          item("secret", {
            state: "omitted",
            reason: "residual_secret: github_token",
            sha256: undefined,
            observedAt: undefined,
          }),
          item("odd", { state: "omitted", reason: "brand_new_code", count: 1 }),
          item("[nome oculto]", { state: "omitted", reason: "unsafe_path", count: 3 }),
        ]),
      ],
    );
    await using screen = await open(hermes.client);
    const entry = source(screen, "src-1");
    await expect.element(entry).toMatchTextContent("vault-src-1");
    await expect.element(entry).toMatchTextContent(XSS);
    await expect.element(entry).toMatchTextContent("notes/a.md");
    await expect.element(entry).toMatchTextContent("e".repeat(12));
    const gone = screen.getByTestId("hermes-item-notes/gone.md");
    await expect.element(gone).toMatchTextContent("Left out");
    await expect.element(gone).toMatchTextContent("Not found");
    await expect.element(gone).toMatchTextContent("Last known SHA-256");
    await expect.element(gone).toMatchTextContent("Last seen");
    await expect
      .element(screen.getByTestId("hermes-item-notes/a.md"))
      .not.toMatchTextContent("Last known");
    await expect
      .element(screen.getByTestId("hermes-item-notes/secret.md"))
      .toMatchTextContent("The file seems to hold a credential, so Hermes left it out");
    await expect
      .element(screen.getByTestId("hermes-item-notes/odd.md"))
      .toMatchTextContent("brand_new_code");
    await expect
      .element(screen.getByTestId("hermes-item-notes/odd.md"))
      .not.toMatchTextContent("Names this item stands for");
    await expect
      .element(screen.getByTestId("hermes-item-notes/[nome oculto].md"))
      .toMatchTextContent("Names this item stands for3");
    expect(Reflect.get(window, "__hermesXss")).toBeUndefined();
  });

  it("says when no source is authorized", async () => {
    const hermes = fakeHermes(project());
    await using screen = await open(hermes.client);
    await expect.element(screen.getByText("No memory sources.")).toBeInTheDocument();
  });

  it("authorizes a source with exactly what was typed", async () => {
    const hermes = fakeHermes(project());
    await using screen = await open(hermes.client);
    const create = form(screen, "Authorize a memory source");
    await userEvent.fill(create.getByLabelText("Label"), " Team notes ");
    await userEvent.fill(create.getByLabelText("Vault folder name"), "team-vault");
    await userEvent.fill(create.getByLabelText("Paths to read"), "notes\n\n docs/adr ");
    await userEvent.click(create.getByRole("button", { name: "Authorize source" }));
    await expect.element(source(screen, "src-1")).toMatchTextContent("Team notes");
    expect(hermes.inputs("memorySourcesAuthorize")).toStrictEqual([
      {
        ...written("memory-source-authorize"),
        data: { label: "Team notes", vault: "team-vault", scope: ["notes", "docs/adr"] },
      },
    ]);
  });

  it("does not send paths that no server could read", async () => {
    const hermes = fakeHermes(project());
    await using screen = await open(hermes.client);
    const create = form(screen, "Authorize a memory source");
    await userEvent.fill(create.getByLabelText("Label"), "Team notes");
    await userEvent.fill(create.getByLabelText("Vault folder name"), "team-vault");
    await userEvent.fill(create.getByLabelText("Paths to read"), "notes\\adr");
    await userEvent.click(create.getByRole("button", { name: "Authorize source" }));
    await expect.element(create.getByRole("alert")).toMatchTextContent("1 to 20 paths");
    expect(hermes.inputs("memorySourcesAuthorize")).toEqual([]);
  });

  it("checks a source and revokes it after asking", async () => {
    const hermes = fakeHermes(project());
    hermes.setSources(
      [memorySource("src-1", { observation: "obs-src-1" })],
      [observation([item("a")])],
    );
    await using screen = await open(hermes.client);
    const entry = source(screen, "src-1");
    await userEvent.click(entry.getByRole("button", { name: "Check Source src-1 now" }));
    await expect
      .poll(() => hermes.inputs("memorySourcesObserve"))
      .toStrictEqual([{ ...written("memory-source-observe"), id: "src-1" }]);
    await userEvent.click(entry.getByRole("button", { name: "Revoke Source src-1" }));
    expect(hermes.inputs("memorySourcesRevoke")).toEqual([]);
    const question = entry.getByRole("group", { name: "Revoke Source src-1" });
    await expect.element(question).toMatchTextContent("Revoking is final");
    await userEvent.click(question.getByRole("button", { name: "Revoke source", exact: true }));
    await expect.element(entry).toMatchTextContent("Revoked");
    expect(hermes.inputs("memorySourcesRevoke")).toStrictEqual([
      { ...written("memory-source-revoke", REVISION + 1), id: "src-1" },
    ]);
    await expect.element(entry).not.toMatchTextContent("notes/a.md");
    await expect.element(entry.getByRole("button")).not.toBeInTheDocument();
    await expect.element(entry).toMatchTextContent("authorize it again");
  });

  it("shows why a source cannot be read, and the server's refusal", async () => {
    const hermes = fakeHermes(project());
    hermes.setSources([
      memorySource("src-1", { availability: "unavailable", reason: "not_synthetic" }),
    ]);
    hermes.refuseNext(
      "memorySourcesObserve",
      new HermesValidationError({ operation: "observe", reason: "source_revoked" }),
    );
    await using screen = await open(hermes.client);
    const entry = source(screen, "src-1");
    await expect.element(entry).toMatchTextContent("Unavailable");
    await expect.element(entry).toMatchTextContent("not marked as synthetic");
    await userEvent.click(entry.getByRole("button", { name: "Check Source src-1 now" }));
    await expect
      .element(screen.getByTestId("hermes-error-banner"))
      .toMatchTextContent("Hermes refused these values");
  });

  const twoReads = () => {
    const hermes = fakeHermes(project());
    hermes.setSources(
      [memorySource("src-1", { observation: "read-2" })],
      [
        observation([item("new")], "src-1", { id: "read-2", previous: "read-1" }),
        observation([item("old")], "src-1", { id: "read-1", previous: "read-0" }),
      ],
    );
    return hermes;
  };

  it("shows an earlier check and returns to the latest one", async () => {
    const hermes = twoReads();
    await using screen = await open(hermes.client);
    const entry = source(screen, "src-1");
    await userEvent.click(entry.getByRole("button", { name: "Earlier check of Source src-1" }));
    await expect.element(entry).toMatchTextContent("notes/old.md");
    await expect.element(entry).toMatchTextContent("Earlier check from");
    await expect.element(entry).not.toMatchTextContent("notes/new.md");
    expect(hermes.inputs("memorySourcesList").at(-1)).toStrictEqual({
      projectId: PROJECT,
      observation: "read-1",
    });
    await userEvent.click(
      entry.getByRole("button", { name: "Back to the latest check of Source src-1" }),
    );
    await expect.element(entry).toMatchTextContent("notes/new.md");
    await expect.element(entry).not.toMatchTextContent("Earlier check from");
  });

  it("keeps the focus of the keyboard while it moves between checks", async () => {
    const hermes = twoReads();
    await using screen = await open(hermes.client);
    const entry = source(screen, "src-1");
    const earlier = entry.getByRole("button", { name: "Earlier check of Source src-1" });
    earlier.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(entry).toMatchTextContent("Earlier check from");
    const status = entry.getByRole("status");
    await expect.element(status).toMatchTextContent("Earlier check from");
    await expect.element(status).toHaveFocus();
    // The next stop is what was asked for, and not the start of the page.
    const back = entry.getByRole("button", { name: "Back to the latest check of Source src-1" });
    back.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(entry).toMatchTextContent("notes/new.md");
    await expect.element(earlier).toHaveFocus();
  });

  it("says when an earlier check is no longer served", async () => {
    const hermes = twoReads();
    await using screen = await open(hermes.client);
    const entry = source(screen, "src-1");
    const earlier = entry.getByRole("button", { name: "Earlier check of Source src-1" });
    await userEvent.click(earlier);
    await expect.element(entry).toMatchTextContent("notes/old.md");
    await userEvent.click(earlier);
    await expect.element(entry).toMatchTextContent("That earlier check is no longer available.");
    await userEvent.click(
      entry.getByRole("button", { name: "Back to the latest check of Source src-1" }),
    );
    await expect.element(entry).toMatchTextContent("notes/new.md");
  });

  it.each([
    ["memorySourcesAuthorize", "unsafe_source", "cannot start with a dot"],
    ["memorySourcesObserve", "source_revoked", "This source was revoked"],
  ] as const)("explains why %s was refused with %s", async (method, reason, words) => {
    const hermes = fakeHermes(project());
    hermes.setSources([memorySource("src-1")]);
    hermes.refuseNext(method, new HermesValidationError({ operation: method, reason }));
    await using screen = await open(hermes.client);
    if (method === "memorySourcesObserve") {
      await userEvent.click(screen.getByRole("button", { name: "Check Source src-1 now" }));
    } else {
      const create = form(screen, "Authorize a memory source");
      await userEvent.fill(create.getByLabelText("Label"), "See www.example");
      await userEvent.fill(create.getByLabelText("Vault folder name"), "team-vault");
      await userEvent.fill(create.getByLabelText("Paths to read"), "notes");
      await userEvent.click(create.getByRole("button", { name: "Authorize source" }));
    }
    await expect.element(screen.getByText(words, { exact: false })).toBeInTheDocument();
  });
});
