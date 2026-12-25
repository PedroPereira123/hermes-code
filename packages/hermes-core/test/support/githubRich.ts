import type {
  FetchStub,
  GraphConnection,
  GraphContent,
  GraphFieldValue,
  GraphItem,
  GraphReference,
} from "./githubClient.ts";
import type { ProviderReference } from "./githubProvider.ts";

const respond = (body: object, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const graphRef = (
  number: number,
  id: string,
  repo: string,
  extra: Partial<GraphReference> = {},
): GraphReference => ({
  id,
  number,
  title: `Ref ${number}`,
  url: `https://github.com/${repo}/issues/${number}`,
  state: "OPEN",
  stateReason: null,
  updatedAt: "2026-11-29T10:00:00Z",
  repository: { id: `R_${repo}`, nameWithOwner: repo },
  ...extra,
});

/** A reference as it appears in a snapshot, for cases that edit one directly. */
export const ref = (
  number: number,
  nodeId: string,
  repository: string,
  extra: Partial<ProviderReference> = {},
): ProviderReference => ({
  nodeId,
  number,
  title: `Ref ${number}`,
  url: `https://github.com/${repository}/issues/${number}`,
  state: "OPEN",
  stateReason: null,
  updatedAt: "2026-11-29T10:00:00Z",
  repository,
  ref: `${repository}#${number}`,
  ...extra,
});

const connection = <T>(
  nodes: Array<T>,
  extra: Partial<GraphConnection<T>> = {},
): GraphConnection<T> => ({
  totalCount: nodes.length,
  pageInfo: { hasNextPage: false, endCursor: null },
  nodes,
  ...extra,
});

const value = (
  typename: string,
  id: string,
  name: string,
  data: Partial<GraphFieldValue>,
): GraphFieldValue => ({
  __typename: `ProjectV2ItemField${typename}Value`,
  field: { id, name },
  ...data,
});
const status = (name: string, optionId: string): GraphFieldValue =>
  value("SingleSelect", "F_status", "Status", { name, optionId });

const issue = (
  number: number,
  id: string,
  repo: string,
  title: string,
  extra: Partial<GraphContent> = {},
): GraphContent => ({
  __typename: "Issue",
  id,
  databaseId: 1000 + number,
  number,
  title,
  body: "",
  createdAt: "2026-11-01T10:00:00Z",
  updatedAt: "2026-11-30T10:00:00Z",
  url: `https://github.com/${repo}/issues/${number}`,
  state: "OPEN",
  stateReason: null,
  repository: { id: `R_${repo}`, nameWithOwner: repo },
  labels: connection([]),
  assignees: connection([]),
  milestone: null,
  parent: null,
  subIssuesSummary: { total: 0 },
  blockedBy: connection([]),
  closedByPullRequestsReferences: connection([]),
  timelineItems: connection([]),
  ...extra,
});

const TYPES: Record<string, string> = { DraftIssue: "DRAFT_ISSUE", PullRequest: "PULL_REQUEST" };
const item = (
  id: string,
  content: GraphContent,
  values: Array<GraphFieldValue> = [],
): GraphItem => ({
  id,
  type: TYPES[content.__typename] ?? "ISSUE",
  isArchived: false,
  updatedAt: "2026-11-30T10:00:00Z",
  fieldValues: connection(values),
  content,
});

const EPIC = item(
  "PVTI_1",
  issue(1, "I_1", "acme/web", "Épico", {
    body: "## Objetivo\n\nEntregar o painel.\n\n<script>alert(1)</script>",
    labels: connection([{ name: "prioridade", color: "ff0000" }]),
    assignees: connection([{ login: "dev-ficticio" }]),
    subIssuesSummary: { total: 1 },
    milestone: {
      id: "M_1",
      title: "v1",
      description: "Primeiro marco",
      state: "OPEN",
      closedAt: null,
      dueOn: "2026-12-20T00:00:00Z",
      url: "https://github.com/acme/web/milestone/1",
      progressPercentage: 0,
    },
  }),
  [
    status("In Progress", "opt-a"),
    value("Number", "F_pts", "Pontos", { number: 40 }),
    value("Iteration", "F_it", "Sprint", {
      title: "Sprint 3",
      iterationId: "it3",
      startDate: "2026-11-25",
      duration: 14,
    }),
    value("Text", "F_note", "Nota", { text: "livre" }),
    value("Date", "F_date", "Entrega", { date: "2026-12-24" }),
    value("SingleSelect", "F_urg", "Urgência", { name: "Alta", optionId: "u1" }),
  ],
);

const commit = (letter: string, messageHeadline: string) => ({
  oid: letter.repeat(40),
  url: `https://github.com/acme/api/commit/${letter.repeat(40)}`,
  messageHeadline,
});

const SUBTASK = item(
  "PVTI_2",
  issue(2, "I_2", "acme/api", "Subtarefa", {
    state: "CLOSED",
    stateReason: "COMPLETED",
    parent: graphRef(1, "I_1", "acme/web", { title: "Épico" }),
    closedByPullRequestsReferences: connection([
      {
        id: "PR_1",
        number: 9,
        title: "PR",
        url: "https://github.com/acme/api/pull/9",
        state: "MERGED",
        isDraft: false,
        mergedAt: "2026-11-28T00:00:00Z",
      },
    ]),
    timelineItems: connection([
      {
        __typename: "ReferencedEvent",
        createdAt: "2026-11-27T00:00:00Z",
        commit: commit("a", "cita #2"),
      },
      {
        __typename: "ClosedEvent",
        createdAt: "2026-11-28T00:00:00Z",
        closer: { __typename: "Commit", ...commit("b", "fecha #2") },
      },
    ]),
  }),
  [status("Done", "opt-d")],
);

const DRAFT = item("PVTI_4", {
  __typename: "DraftIssue",
  id: "DI_1",
  title: "Rascunho",
  body: "Ideia ainda crua",
  createdAt: "2026-11-02T10:00:00Z",
  updatedAt: "2026-11-30T10:00:00Z",
  assignees: connection([]),
});

const LOOSE_PULL_REQUEST = item("PVTI_5", {
  __typename: "PullRequest",
  id: "PR_9",
  number: 20,
  title: "PR solto",
  body: "corpo",
  url: "https://github.com/acme/web/pull/20",
  state: "OPEN",
  isDraft: false,
  createdAt: "2026-11-03T10:00:00Z",
  updatedAt: "2026-11-30T10:00:00Z",
  repository: { id: "R_acme/web", nameWithOwner: "acme/web" },
});

const restBlocker = (number: number) => ({
  node_id: `I_${number}`,
  number,
  title: `B${number}`,
  state: "open",
  state_reason: null,
  updated_at: "2026-11-29T00:00:00Z",
  html_url: `https://github.com/acme/api/issues/${number}`,
  repository_url: "https://api.github.com/repos/acme/api",
});

export interface RichOptions {
  calls?: Array<string>;
  hiddenBlocker?: boolean;
  manyBlockers?: boolean;
  failRest?: boolean;
  pullItem?: boolean;
}

function blockers(options: RichOptions): GraphConnection<GraphReference | null> {
  const subtask = graphRef(2, "I_2", "acme/api", {
    title: "Subtarefa",
    state: "CLOSED",
    stateReason: "COMPLETED",
  });
  if (options.manyBlockers) {
    const pageInfo = { hasNextPage: true, endCursor: "b1" };
    return connection<GraphReference | null>([subtask], { totalCount: 2, pageInfo });
  }
  return connection(options.hiddenBlocker ? [subtask, null] : [subtask]);
}

/** Fictional answers in the format of the consolidated project query. */
export function richFetch(options: RichOptions = {}): FetchStub {
  const dependent = issue(3, "I_3", "acme/web", "Dependente", { blockedBy: blockers(options) });
  const second = [
    item("PVTI_3", dependent, [status("Triagem", "opt-t")]),
    DRAFT,
    ...(options.pullItem ? [LOOSE_PULL_REQUEST] : []),
  ];
  const firstPage = connection([EPIC, SUBTASK], {
    pageInfo: { hasNextPage: true, endCursor: "c1" },
  });
  return async (url, { body }) => {
    const { pathname } = new URL(url);
    options.calls?.push(pathname);
    if (pathname === "/graphql") {
      const { variables } = JSON.parse(body ?? "{}") as { variables: { cursor: string | null } };
      const node = {
        id: "PVT_1",
        number: 4,
        title: "Roadmap Acme",
        url: "https://github.com/orgs/acme/projects/4",
        closed: false,
        updatedAt: "2026-11-30T10:00:00Z",
        items: variables.cursor ? connection(second) : firstPage,
      };
      return respond({ data: { node } });
    }
    if (options.failRest) return respond({ message: "x" }, 403);
    if (pathname === "/repos/acme/web/issues/3/dependencies/blocked_by") {
      return respond([restBlocker(2), restBlocker(7)]);
    }
    return respond({ message: "not found" }, 404);
  };
}
