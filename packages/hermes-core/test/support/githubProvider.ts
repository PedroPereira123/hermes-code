import type {
  GitHubSnapshot,
  SnapshotCommit,
  SnapshotItem,
  SnapshotReference,
} from "../../src/sync.ts";
import type { ExternalField } from "../../src/types.ts";
import {
  GitHubError,
  type GitHubClient,
  type GraphAnswer,
  type GraphFieldValue,
  type GraphItem,
  type GraphProject,
  type GraphReference,
  type GraphTimelineEvent,
  type RestIssue,
} from "./githubClient.ts";
import { FIXED_ISO } from "./testPorts.ts";

export interface ProviderReference extends SnapshotReference {
  number: number;
  repository: string;
}

export interface ProviderItem extends SnapshotItem {
  blockedBy?: Array<ProviderReference>;
  parent?: ProviderReference | null;
}

export interface ProviderSnapshot extends GitHubSnapshot {
  items: Array<ProviderItem>;
  complete: boolean;
  errors: Array<string>;
}

const restReference = (issue: RestIssue): ProviderReference => {
  const repository = issue.repository_url.split("/repos/")[1] ?? "?";
  return {
    nodeId: issue.node_id,
    ref: `${repository}#${issue.number}`,
    number: issue.number,
    title: issue.title,
    url: issue.html_url,
    state: issue.state.toUpperCase(),
    stateReason: issue.state_reason?.toUpperCase() ?? null,
    updatedAt: issue.updated_at,
    repository,
  };
};

const graphReference = (issue: GraphReference): ProviderReference => ({
  nodeId: issue.id,
  ref: `${issue.repository.nameWithOwner}#${issue.number}`,
  number: issue.number,
  title: issue.title,
  url: issue.url,
  state: issue.state,
  stateReason: issue.stateReason,
  updatedAt: issue.updatedAt,
  repository: issue.repository.nameWithOwner,
});

const FIELD_TYPES: Record<
  string,
  [type: string, key: "text" | "date" | "number" | "name" | "title"]
> = {
  ProjectV2ItemFieldTextValue: ["text", "text"],
  ProjectV2ItemFieldDateValue: ["date", "date"],
  ProjectV2ItemFieldNumberValue: ["number", "number"],
  ProjectV2ItemFieldSingleSelectValue: ["single_select", "name"],
  ProjectV2ItemFieldIterationValue: ["iteration", "title"],
};

function normalizeField(value: GraphFieldValue): Array<ExternalField> {
  const kind = FIELD_TYPES[value.__typename];
  if (!kind) return [];
  const { optionId, iterationId, startDate, duration } = value;
  const field: ExternalField = {
    fieldId: value.field.id,
    name: value.field.name,
    type: kind[0],
    value: value[kind[1]] ?? null,
  };
  if (optionId !== undefined) field.optionId = optionId;
  if (iterationId !== undefined) field.iterationId = iterationId;
  if (startDate !== undefined) field.startDate = startDate;
  if (duration !== undefined) field.duration = duration;
  return [field];
}

function normalizeCommits(events: ReadonlyArray<GraphTimelineEvent>): Array<SnapshotCommit> {
  const found = new Map<string, SnapshotCommit>();
  for (const event of events) {
    const closer = event.closer?.__typename === "Commit" ? event.closer : undefined;
    const commit = event.__typename === "ReferencedEvent" ? event.commit : closer;
    if (!commit) continue;
    const closes =
      event.__typename === "ClosedEvent" || found.get(commit.oid)?.relation === "closes";
    found.set(commit.oid, {
      oid: commit.oid,
      url: commit.url,
      message: commit.messageHeadline,
      relation: closes ? "closes" : "references",
      date: event.createdAt,
    });
  }
  return [...found.values()];
}

function normalizeItem(item: GraphItem): ProviderItem {
  const { content } = item;
  const blockers = content.blockedBy?.nodes ?? [];
  const readable = blockers.filter((blocker) => blocker !== null);
  const cut = content.blockedBy?.pageInfo.hasNextPage ?? false;
  // A blocker that exists but cannot be read still counts, as an unknown one.
  const hidden = (content.blockedBy?.totalCount ?? 0) - readable.length;
  const parent = content.parent ? graphReference(content.parent) : null;
  return {
    itemId: item.id,
    type: item.type,
    archived: item.isArchived,
    updatedAt: content.updatedAt,
    createdAt: content.createdAt,
    fields: item.fieldValues.nodes.flatMap(normalizeField),
    nodeId: content.id,
    databaseId: content.databaseId ?? null,
    number: content.number ?? null,
    title: content.title,
    body: content.body,
    url: content.url ?? null,
    state: content.state ?? null,
    stateReason: content.stateReason ?? null,
    repository: content.repository?.nameWithOwner ?? null,
    repositoryId: content.repository?.id ?? null,
    milestone: content.milestone ?? null,
    labels: content.labels?.nodes ?? [],
    assignees: (content.assignees?.nodes ?? []).map((assignee) => assignee.login),
    pullRequests: content.closedByPullRequestsReferences?.nodes ?? [],
    commits: normalizeCommits(content.timelineItems?.nodes ?? []),
    parent,
    parentNodeId: parent?.nodeId ?? null,
    subIssuesTotal: content.subIssuesSummary?.total ?? 0,
    blockedBy: readable.map(graphReference),
    hiddenBlockers: cut ? 0 : hidden,
    truncated: cut ? ["blockedBy"] : [],
    relationsComplete: true,
  };
}

/** The part of the read-only provider that the golden cases use. */
export class GitHubProvider {
  readonly client: GitHubClient;

  constructor(client: GitHubClient) {
    this.client = client;
  }

  async #project(id: string): Promise<{ project: GraphProject; items: Array<GraphItem> }> {
    const items: Array<GraphItem> = [];
    let cursor: string | null = null;
    for (;;) {
      const answer: GraphAnswer = await this.client.graphql("query { node { id } }", {
        id,
        cursor,
      });
      const { node } = answer.data;
      if (!node) throw new GitHubError("not_found");
      items.push(...node.items.nodes);
      if (!node.items.pageInfo.hasNextPage) return { project: node, items };
      cursor = node.items.pageInfo.endCursor;
    }
  }

  /** REST is only used, in series, for an issue with more blockers than one page holds. */
  async syncProject(id: string): Promise<ProviderSnapshot> {
    const { project, items: raw } = await this.#project(id);
    const items = raw.map(normalizeItem);
    const errors: Array<string> = [];
    for (const item of items) {
      if (!item.truncated?.includes("blockedBy")) continue;
      const path = `/repos/${item.repository}/issues/${item.number}/dependencies/blocked_by`;
      try {
        item.blockedBy = (await this.client.list(path)).map(restReference);
      } catch (error) {
        const code = error instanceof GitHubError ? error.code : "unavailable";
        item.relationsComplete = false;
        errors.push(`dependências de ${item.repository}#${item.number}: ${code}`);
      }
    }
    return {
      origin: "github",
      project: {
        nodeId: project.id,
        title: project.title,
        url: project.url,
        closed: project.closed,
      },
      items,
      complete: errors.length === 0,
      errors,
      fetchedAt: FIXED_ISO,
    };
  }
}

const repositoryOf = (url: string | null | undefined): string =>
  /github\.com\/([^/]+\/[^/]+)\//.exec(url ?? "")?.[1] ?? "desconhecido";

/** Anything outside the authorized repositories becomes a hidden item, with no title or link. */
export function restrictRepositories(
  snapshot: ProviderSnapshot,
  allowed: ReadonlyArray<string>,
): ProviderSnapshot {
  if (allowed.length === 0) return snapshot;
  const isAllowed = (name: string | null | undefined) =>
    !name || allowed.includes(name.toLowerCase());
  const linked = <T extends { url?: string | null | undefined }>(list: ReadonlyArray<T> = []) =>
    list.filter((entry) => isAllowed(repositoryOf(entry.url)));
  const items = snapshot.items.map((item): ProviderItem => {
    if (!isAllowed(item.repository)) {
      return { itemId: item.itemId, type: "REDACTED", outOfScope: true };
    }
    const blockers = item.blockedBy ?? [];
    const blockedBy = blockers.filter((blocker) => isAllowed(blocker.repository));
    const parent = item.parent && isAllowed(item.parent.repository) ? item.parent : null;
    return {
      ...item,
      parent,
      parentNodeId: parent ? item.parentNodeId : null,
      parentHidden: !!item.parent && !parent,
      pullRequests: linked(item.pullRequests),
      commits: linked(item.commits),
      blockedBy,
      hiddenBlockers: (item.hiddenBlockers ?? 0) + blockers.length - blockedBy.length,
    };
  });
  const hiddenDetails =
    "A consulta contém falhas ou listas incompletas; detalhes omitidos pelo filtro de repositórios.";
  return { ...snapshot, items, errors: snapshot.errors.length > 0 ? [hiddenDetails] : [] };
}
