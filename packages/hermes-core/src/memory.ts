import { ancestors, descendants } from "./progress.ts";
import type { Decision, HermesDocument, HermesNode, HermesState } from "./types.ts";

type DocumentState = Pick<HermesState, "nodes" | "docs">;

export interface ContextualDocs {
  direct: Array<HermesDocument>;
  inherited: Array<HermesDocument>;
  children: Array<HermesDocument>;
  references: Array<HermesDocument>;
}

/** Each document appears once, under its closest relation. */
export function contextualDocs(s: DocumentState, projectId: string, id: string): ContextualDocs {
  const docs = s.docs.filter((doc) => doc.p === projectId);
  const seen = new Set<string>();
  const take = (test: (doc: HermesDocument) => boolean) => {
    const taken = docs.filter((doc) => !seen.has(doc.id) && test(doc));
    for (const doc of taken) seen.add(doc.id);
    return taken;
  };
  const up = new Set(ancestors(s, id).map((node) => node.id));
  up.delete(id);
  const down = new Set(descendants(s, id).map((node) => node.id));
  const direct = take((doc) => doc.nodes.includes(id));
  const inherited = take((doc) => doc.nodes.some((node) => up.has(node)));
  const children = take((doc) => doc.nodes.some((node) => down.has(node)));
  const refIds = new Set(direct.flatMap((doc) => doc.refs ?? []));
  return { direct, inherited, children, references: take((doc) => refIds.has(doc.id)) };
}

export interface DocumentQuery {
  text?: string;
  category?: string;
  source?: string;
  status?: string;
  author?: string | number;
  version?: string;
  node?: string;
  decision?: string;
  sort?: string;
}

export function searchDocs(
  s: Pick<HermesState, "nodes" | "docs" | "decisions">,
  projectId: string,
  query: DocumentQuery = {},
): Array<HermesDocument> {
  const { category, source, status, version, author = "", node, sort = "updated" } = query;
  const text = (query.text ?? "").trim().toLowerCase();
  const scope = node ? new Set([node, ...descendants(s, node).map((n) => n.id)]) : null;
  const chosen = query.decision ? s.decisions.find((d) => d.id === query.decision) : undefined;
  return s.docs
    .filter(
      (doc) =>
        doc.p === projectId &&
        (!text ||
          `${doc.title} ${doc.category} ${doc.content ?? ""}`.toLowerCase().includes(text)) &&
        (!category || doc.category === category) &&
        (!source || doc.source === source) &&
        (!status || doc.status === status) &&
        (!version || doc.version === version) &&
        (author === "" || String(doc.author) === String(author)) &&
        (!scope || doc.nodes.some((id) => scope.has(id))) &&
        (!chosen || chosen.doc === doc.id),
    )
    .sort((a, b) => {
      if (sort === "title") return a.title.localeCompare(b.title);
      if (sort === "category") return a.category.localeCompare(b.category);
      return b.updated.localeCompare(a.updated);
    });
}

export const RELATIONS = [
  "Substitui",
  "Foi substituída por",
  "Complementa",
  "Contradiz",
  "Depende de",
  "Deriva de",
];

export interface LineageEdge {
  from: string;
  type: string;
  to: string;
}

function lineageEdges(decision: Decision): Array<LineageEdge> {
  const edges: Array<LineageEdge> = [];
  if (decision.replaces) {
    edges.push({ from: decision.id, type: "Substitui", to: decision.replaces });
  }
  if (decision.supersededBy) {
    edges.push({ from: decision.id, type: "Foi substituída por", to: decision.supersededBy });
  }
  for (const relation of decision.relations ?? []) {
    edges.push({ from: decision.id, type: relation.type, to: relation.target });
  }
  return edges;
}

/** Follows the edges in both directions. */
export function lineage(s: Pick<HermesState, "decisions">, id: string): Array<LineageEdge> {
  const start = s.decisions.find((decision) => decision.id === id);
  if (!start) return [];
  const all = s.decisions.filter((decision) => decision.p === start.p).flatMap(lineageEdges);
  const reached = new Set([id]);
  for (let grew = true; grew;) {
    grew = false;
    for (const { from, to } of all) {
      if (reached.has(from) === reached.has(to)) continue;
      reached.add(from);
      reached.add(to);
      grew = true;
    }
  }
  return all.filter((edge) => reached.has(edge.from));
}

export interface DecisionImpact {
  nodes: Array<HermesNode>;
  docs: Array<HermesDocument>;
  requirements: Array<HermesDocument>;
}

export function impact(
  s: Pick<HermesState, "nodes" | "docs" | "decisions">,
  id: string,
): DecisionImpact {
  const decision = s.decisions.find((d) => d.id === id);
  if (!decision) return { nodes: [], docs: [], requirements: [] };
  const ids = new Set(decision.nodes);
  const docs = s.docs.filter(
    (doc) =>
      doc.p === decision.p && (doc.id === decision.doc || doc.nodes.some((node) => ids.has(node))),
  );
  return {
    nodes: s.nodes.filter((node) => ids.has(node.id)),
    docs,
    requirements: docs.filter((doc) =>
      ["Requisitos", "PRD", "Regras de negócio"].includes(doc.category),
    ),
  };
}
