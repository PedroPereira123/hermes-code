import type { GitHubSnapshot, SnapshotItem } from "../../src/sync.ts";
import { FIXED_ISO } from "./testPorts.ts";

const status = (value: string) => [
  { fieldId: "DEMO_STATUS", name: "Status", type: "single_select", value },
];

const item = (
  number: number,
  repository: string,
  title: string,
  extra: Partial<SnapshotItem> = {},
): SnapshotItem => ({
  itemId: `DEMO_ITEM_${number}`,
  type: "ISSUE",
  archived: false,
  createdAt: "2026-11-20T10:00:00Z",
  updatedAt: "2026-11-30T10:00:00Z",
  fields: [],
  body: "",
  labels: [],
  commits: [],
  subIssuesTotal: 0,
  relationsComplete: true,
  nodeId: `DEMO_ISSUE_${number}`,
  databaseId: 9000 + number,
  number,
  title,
  url: null,
  state: "OPEN",
  stateReason: null,
  repository,
  repositoryId: `DEMO_REPO_${repository}`,
  milestone: null,
  assignees: [],
  pullRequests: [],
  parentNodeId: null,
  blockedBy: [],
  ...extra,
});

/** A fictional snapshot, in the format that the real provider produces. */
export const demoSnapshot = (): GitHubSnapshot => ({
  origin: "demo",
  complete: true,
  errors: [],
  fetchedAt: FIXED_ISO,
  project: {
    nodeId: "DEMO_PROJECT_1",
    title: "Farol · importação demo",
    url: null,
    closed: false,
  },
  items: [
    item(1, "demo/web", "Painel de acompanhamento", {
      fields: [
        ...status("In Progress"),
        { fieldId: "DEMO_PTS", name: "Pontos", type: "number", value: 8 },
      ],
      milestone: {
        id: "DEMO_MS_1",
        title: "Entrega demonstrativa",
        state: "OPEN",
        dueOn: "2026-12-15T00:00:00Z",
        url: null,
      },
      subIssuesTotal: 2,
      labels: [{ name: "demonstração", color: "7cbaf3" }],
      body: "## Objetivo\n\nDar visão do andamento **fictício** do projeto.\n\n## Requisitos\n\n- Mostrar o estado de cada entrega\n- Indicar o que espera outra tarefa",
    }),
    item(2, "demo/api", "Contrato de leitura", {
      parentNodeId: "DEMO_ISSUE_1",
      state: "CLOSED",
      stateReason: "COMPLETED",
      fields: status("Done"),
      body: "Definir o formato **fictício** dos dados lidos.",
    }),
    item(3, "demo/web", "Tela de resumo", {
      parentNodeId: "DEMO_ISSUE_1",
      fields: status("Todo"),
      blockedBy: [{ nodeId: "DEMO_ISSUE_2", ref: "demo/api#2" }],
    }),
    item(4, "demo/api", "Revisar limites", {
      fields: status("Triagem"),
      blockedBy: [
        {
          nodeId: "DEMO_FORA",
          ref: "demo/lib#7",
          title: "Publicar biblioteca de limites",
          state: "OPEN",
        },
      ],
    }),
    {
      itemId: "DEMO_ITEM_5",
      type: "DRAFT_ISSUE",
      archived: false,
      updatedAt: "2026-11-30T10:00:00Z",
      fields: [],
      body: "Anotação fictícia ainda sem Issue.",
      relationsComplete: true,
      nodeId: "DEMO_DRAFT_1",
      title: "Ideia ainda sem Issue",
      parentNodeId: null,
      blockedBy: [],
      pullRequests: [],
      assignees: [],
    },
  ],
});
