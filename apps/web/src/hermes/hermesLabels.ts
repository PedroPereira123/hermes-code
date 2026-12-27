import { type Msg, msg } from "gt-react";

import type { HermesOption } from "./HermesFormControls";
import type { MessageResolver } from "../i18n/messages";
import type { HermesOutput, HermesUiError } from "./hermesRpc";

type Roadmap = HermesOutput<"roadmapGet">;
type Node = Roadmap["nodes"][number]["record"];
type Message = string | Msg;

export const EXECUTION_LABELS: Record<Node["execution"], Message> = {
  not_started: msg({ context: "work execution state" })`Not started`,
  in_progress: msg({ context: "work execution state" })`In progress`,
  executed: msg({ context: "work execution state" })`Executed`,
  cancelled: msg({ context: "work execution state" })`Cancelled`,
};

export const REVIEW_LABELS: Record<Node["review"], Message> = {
  not_requested: msg({ context: "review state" })`Review not requested`,
  awaiting: msg({ context: "review state" })`Awaiting review`,
  in_review: msg({ context: "review state" })`In review`,
  approved: msg({ context: "review state" })`Review approved`,
  changes_requested: msg({ context: "review state" })`Changes requested`,
};

export const APPROVAL_LABELS: Record<Node["approval"], Message> = {
  not_required: msg({ context: "approval state" })`Approval not required`,
  awaiting: msg({ context: "approval state" })`Awaiting approval`,
  approved: msg({ context: "approval state" })`Approved`,
  rejected: msg({ context: "approval state" })`Rejected`,
};

export const FORMAL_STATE_LABELS: Record<Roadmap["progress"]["formalState"], Message> = {
  empty: msg({ context: "formal completion state" })`No activities`,
  cancelled: msg({ context: "formal completion state" })`Formally cancelled`,
  open: msg({ context: "formal completion state" })`Formally open`,
  awaiting_approval: msg({ context: "formal completion state" })`Awaiting formal approval`,
  rejected: msg({ context: "formal completion state" })`Formally rejected`,
  complete: msg({ context: "formal completion state" })`Formally complete`,
};

export const LINK_STATE_LABELS: Record<Roadmap["linkState"], Message> = {
  active: msg({ context: "state of a project's link" })`Link active`,
  orphan: msg({ context: "state of a project's link" })`Link orphaned`,
  unavailable: msg({ context: "state of a project's link" })`Link unavailable`,
};

type T3Link = HermesOutput<"linksList">["links"][number]["record"];

export const T3_TARGET_KIND_LABELS: Record<T3Link["targetKind"], Message> = {
  thread: msg({ context: "kind of T3 session" })`Thread`,
  run: msg({ context: "kind of T3 session" })`Run`,
  child_run: msg({ context: "kind of T3 session" })`Child run`,
  worktree: msg({ context: "kind of T3 session" })`Worktree`,
};

export const T3_LINK_ROLE_LABELS: Record<T3Link["role"], Message> = {
  primary: msg({ context: "role of a link among those of an activity" })`Primary`,
  additional: msg({ context: "role of a link among those of an activity" })`Additional`,
};

export const DISPATCH_OUTCOME_LABELS: Record<
  HermesOutput<"linksReconcile">["dispatches"][number]["outcome"],
  Message
> = {
  accepted: msg`T3 accepted the message, so its reservation was closed`,
  not_found: msg`T3 has no record of the message, so its reservation was released`,
  unavailable: msg`T3 could not answer, so the reservation stays`,
};

export const INVALIDATION_CAUSE_LABELS: Record<
  keyof HermesOutput<"fatigueGet">["invalidationsByCause"],
  Message
> = {
  material_edit: msg`Edit of the delivered content`,
  criterion_regression: msg`Change of the acceptance criteria`,
  group_scope_change: msg`Change of a group's scope`,
  sync_change: msg`Change that came from a sync`,
  other: msg({ context: "cause of a lost approval" })`Other`,
};

export const DECISION_STATUS_LABELS: Record<
  Roadmap["decisions"][number]["record"]["status"],
  Message
> = {
  Proposta: msg({ context: "decision status" })`Proposed`,
  "Em análise": msg({ context: "decision status" })`Under analysis`,
  Aprovada: msg({ context: "decision status" })`Approved`,
  Rejeitada: msg({ context: "decision status" })`Rejected`,
  Substituída: msg({ context: "decision status" })`Superseded`,
};

export const REQUEST_STATUS_LABELS: Record<
  Roadmap["approvals"][number]["record"]["status"],
  Message
> = {
  "Aguardando aprovação": msg({ context: "approval request status" })`Awaiting approval`,
  "Revisão solicitada": msg({ context: "approval request status" })`Revision requested`,
  Aprovada: msg({ context: "approval request status" })`Approved`,
  Rejeitada: msg({ context: "approval request status" })`Rejected`,
};

export const VERIFICATION_LABELS: Record<
  Roadmap["evidence"][number]["record"]["verification"],
  Message
> = {
  declared: msg({ context: "evidence verification" })`Declared`,
  imported: msg({ context: "evidence verification" })`Imported`,
  verified: msg({ context: "evidence verification" })`Verified`,
};

export const EVENT_NATURE_LABELS: Record<
  HermesOutput<"eventsList">["events"][number]["nature"],
  Message
> = {
  fact: msg({ context: "nature of a history event" })`Fact`,
  agent_claim: msg({ context: "nature of a history event" })`Agent claim`,
  ai_suggestion: msg({ context: "nature of a history event" })`AI suggestion`,
  human_decision: msg({ context: "nature of a history event" })`Human decision`,
  sync: msg({ context: "nature of a history event" })`Sync`,
  evidence_import: msg({ context: "nature of a history event" })`Evidence import`,
  operation: msg({ context: "nature of a history event" })`Operation`,
  external_change: msg({ context: "nature of a history event" })`External change`,
};

/** The stored values are Portuguese and the server accepts no others. */
export const APPROVAL_KIND_LABELS: Record<string, Message> = {
  "Aprovação de entrega": msg({ context: "kind of approval request" })`Delivery approval`,
  "Mudança de escopo": msg({ context: "kind of approval request" })`Scope change`,
  "Decisão arquitetural": msg({ context: "kind of approval request" })`Architecture decision`,
  "Resolução de inconsistência": msg({
    context: "kind of approval request",
  })`Inconsistency resolution`,
  "Alteração de prioridade": msg({ context: "kind of approval request" })`Priority change`,
  "Mudança de planejamento": msg({ context: "kind of approval request" })`Planning change`,
  "Aceite de risco": msg({ context: "kind of approval request" })`Risk acceptance`,
  "Autorização de operação externa": msg({
    context: "kind of approval request",
  })`External operation authorization`,
};

/** The stored values are Portuguese and the server accepts no others. */
export const EVIDENCE_TYPE_LABELS: Record<string, Message> = {
  Commit: msg({ context: "type of evidence" })`Commit`,
  "Pull Request": msg({ context: "type of evidence" })`Pull request`,
  "Teste automatizado": msg({ context: "type of evidence" })`Automated test`,
  "Relatório de auditoria": msg({ context: "type of evidence" })`Audit report`,
  Documento: msg({ context: "type of evidence" })`Document`,
  "Captura de tela": msg({ context: "type of evidence" })`Screenshot`,
  "Artefato produzido": msg({ context: "type of evidence" })`Produced artifact`,
  "Aprovação humana": msg({ context: "type of evidence" })`Human approval`,
  "Resultado de validação": msg({ context: "type of evidence" })`Validation result`,
};

export const BRIEFING_PROFILE_LABELS: Record<HermesOutput<"contextPreview">["profile"], Message> = {
  briefing: msg({ context: "kind of briefing" })`Briefing`,
  execution: msg({ context: "kind of briefing" })`Execution`,
  audit: msg({ context: "kind of briefing" })`Audit`,
  full: msg({ context: "kind of briefing" })`Full`,
};

export const BRIEFING_CATEGORY_LABELS: Record<
  HermesOutput<"contextPreview">["omittedCategories"][number],
  Message
> = {
  overview: msg`Overview, goals, and scope`,
  progress: msg`Progress, pending work, and dependencies`,
  requirements: msg`Requirements, acceptance criteria, and rules`,
  decisions: msg`Decisions and open questions`,
  evidence: msg`Evidence and audits`,
  content: msg`Issues, documentation, and references`,
  history: msg({ context: "category of a briefing" })`History`,
};

export const BRIEFING_REFUSALS: Record<
  NonNullable<Extract<HermesUiError, { readonly kind: "validation" }>["refusal"]>,
  Message
> = {
  limit_too_small: msg`The character limit is too small for the required notices. Raise it and generate the preview again.`,
  residual_secret: msg`The text still looks like it holds a secret after the automatic removal, so it was not shown. Remove the secret from the project and generate the preview again.`,
};

type MemorySource = HermesOutput<"memorySourcesList">["sources"][number]["record"];

export const SOURCE_STATE_LABELS: Record<MemorySource["state"], Message> = {
  authorized: msg({ context: "state of a memory source" })`Authorized`,
  revoked: msg({ context: "state of a memory source" })`Revoked`,
};

export const SOURCE_AVAILABILITY_LABELS: Record<MemorySource["availability"], Message> = {
  unchecked: msg({ context: "availability of a memory source" })`Not checked yet`,
  available: msg({ context: "availability of a memory source" })`Available`,
  unavailable: msg({ context: "availability of a memory source" })`Unavailable`,
};

/** Keyed by the server's code. `residual_secret` is followed by the names of what was found. */
export const SOURCE_REASON_LABELS: Record<string, Message> = {
  source_reader_missing: msg`This server cannot read memory sources`,
  source_root_not_configured: msg`Reading memory sources is not set up on this server`,
  unsafe_path: msg`The name or path is not accepted`,
  not_found: msg`Not found`,
  path_mismatch: msg`The path leads somewhere else, such as through a link`,
  not_directory: msg`The source is not a folder`,
  not_synthetic: msg`The vault is not marked as synthetic, so Hermes does not read it`,
  hard_link: msg`The file also has another name elsewhere on the disk`,
  too_large: msg`The file is larger than the limit`,
  read_failed: msg`It could not be read`,
  changed_during_read: msg`It changed while it was being read`,
  unsupported_type: msg`Only Markdown files are read`,
  hidden_entry: msg`Hidden files and folders are not read`,
  not_utf8_text: msg`The file is not UTF-8 text`,
  limit_files: msg`The limit of files was reached`,
  limit_bytes: msg`The limit of total size was reached`,
  limit_depth: msg`The folder is nested too deeply`,
  residual_secret: msg`The file seems to hold a credential, so Hermes left it out`,
  restored_requires_authorization: msg`Restored from a backup, so it needs a new authorization`,
};

export const ERROR_HEADINGS: Record<HermesUiError["kind"], Message> = {
  unavailable: msg`Hermes is unavailable`,
  conflict: msg`The project changed since you opened it`,
  lineage: msg`The project was restored since you opened it`,
  authorization: msg`Hermes refused this action`,
  validation: msg`Hermes refused these values`,
  not_found: msg`This record no longer exists`,
  unknown: msg`Hermes could not complete this action`,
};

export const ERROR_EXPLANATIONS: Record<HermesUiError["kind"], Message> = {
  unavailable: msg`Hermes could not answer this request, so your last action may not have been saved. Reload the project before trying again.`,
  conflict: msg`Your action was not saved, so nobody's work was overwritten. Reload the latest project state and try again.`,
  lineage: msg`A backup restore started a new lineage, so actions prepared before it are refused. Reload the latest project state and try again.`,
  authorization: msg`This session is not allowed to do it, or the record does not accept this change in its current state. Nothing was saved.`,
  validation: msg`A field is missing or has a value the server does not accept. Review the form and try again. Nothing was saved.`,
  not_found: msg`It may have been removed in another window. Reload the project to see its current state.`,
  unknown: msg`An unexpected error happened. Reload the project to check its current state before trying again.`,
};

/** A table of messages as the options of a select, in the table's order. */
export const optionsFrom = (
  labels: Readonly<Record<string, Message>>,
  resolve: MessageResolver,
): ReadonlyArray<HermesOption> =>
  Object.entries(labels).map(([value, entry]) => ({ value, text: resolve(entry) }));

/** The message for a stored value, or the value itself when this panel does not know it. */
export const labelFor = (
  labels: Readonly<Record<string, Message>>,
  value: string,
  resolve: MessageResolver,
) => (Object.hasOwn(labels, value) ? resolve(labels[value] ?? value) : value);
