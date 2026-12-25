const API = "https://api.github.com";

export interface RequestOptions {
  method: "GET" | "POST";
  body?: string;
}
export type FetchStub = (url: string, options: RequestOptions) => Promise<Response>;

export class GitHubError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`GitHub: ${code}`);
    this.name = "GitHubError";
    this.code = code;
  }
}

export interface GraphReference {
  id: string;
  number: number;
  title: string;
  url: string;
  state: string | null;
  stateReason: string | null;
  updatedAt: string;
  repository: { id: string; nameWithOwner: string };
}

export interface GraphConnection<T> {
  totalCount: number;
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  nodes: Array<T>;
}

export interface GraphPullRequest {
  id: string;
  number: number;
  title: string;
  url: string;
  state: string;
  isDraft: boolean;
  mergedAt: string | null;
}

export interface GraphCommit {
  oid: string;
  url: string;
  messageHeadline: string;
}

export interface GraphTimelineEvent {
  __typename: string;
  createdAt: string;
  commit?: GraphCommit;
  closer?: GraphCommit & { __typename: string };
}

export interface GraphFieldValue {
  __typename: string;
  field: { id: string; name: string };
  text?: string;
  date?: string;
  number?: number;
  name?: string;
  title?: string;
  optionId?: string;
  iterationId?: string;
  startDate?: string;
  duration?: number;
}

export interface GraphContent {
  __typename: string;
  id: string;
  databaseId?: number;
  number?: number;
  title: string;
  body: string;
  url?: string;
  state?: string;
  stateReason?: string | null;
  isDraft?: boolean;
  createdAt: string;
  updatedAt: string;
  repository?: { id: string; nameWithOwner: string };
  labels?: GraphConnection<{ name: string; color: string }>;
  assignees?: GraphConnection<{ login: string }>;
  milestone?: {
    id: string;
    title: string;
    description: string;
    state: string;
    closedAt: string | null;
    dueOn: string | null;
    url: string;
    progressPercentage: number;
  } | null;
  parent?: GraphReference | null;
  subIssuesSummary?: { total: number };
  blockedBy?: GraphConnection<GraphReference | null>;
  closedByPullRequestsReferences?: GraphConnection<GraphPullRequest>;
  timelineItems?: GraphConnection<GraphTimelineEvent>;
}

export interface GraphItem {
  id: string;
  type: string;
  isArchived: boolean;
  updatedAt: string;
  fieldValues: GraphConnection<GraphFieldValue>;
  content: GraphContent;
}

export interface GraphProject {
  id: string;
  number: number;
  title: string;
  url: string;
  closed: boolean;
  updatedAt: string;
  items: GraphConnection<GraphItem>;
}

export interface GraphAnswer {
  data: { node: GraphProject | null };
}

export interface RestIssue {
  node_id: string;
  number: number;
  title: string;
  state: string;
  state_reason: string | null;
  updated_at: string;
  html_url: string;
  repository_url: string;
}

function errorCode(status: number): string {
  if (status === 401) return "auth";
  if (status === 403) return "permission";
  if (status === 404 || status === 410) return "not_found";
  if (status === 429) return "rate_limit";
  return status >= 500 ? "unavailable" : "bad_response";
}

/** The part of the read-only client that the golden cases use; it never reaches the network. */
export class GitHubClient {
  readonly fetch: FetchStub;

  constructor(fetch: FetchStub) {
    this.fetch = fetch;
  }

  async #send(path: string, options: RequestOptions): Promise<Response> {
    const response = await this.fetch(API + path, options);
    if (!response.ok) throw new GitHubError(errorCode(response.status));
    return response;
  }

  async list(path: string): Promise<Array<RestIssue>> {
    const response = await this.#send(path, { method: "GET" });
    return (await response.json()) as Array<RestIssue>;
  }

  async graphql(
    query: string,
    variables: { id: string; cursor: string | null },
  ): Promise<GraphAnswer> {
    const body = JSON.stringify({ query, variables });
    const response = await this.#send("/graphql", { method: "POST", body });
    return (await response.json()) as GraphAnswer;
  }
}
