import { canonicalizeJson } from "./canonical.ts";
import type { EvidenceInput } from "./ops.ts";
import type { DigestPort } from "./ports.ts";
import { redact } from "./redact.ts";
import type { AcceptanceRecord, HandoffCheckpoint, HermesNode, T3Link } from "./types.ts";

/** What T3 answered about one link. Only `absent` and `deleted` say that its target is gone. */
export interface LinkObservation {
  readonly linkId: string;
  readonly presence: "present" | "absent" | "unreachable";
  readonly deleted?: boolean | undefined;
  readonly status?: string | undefined;
}

/** A run that T3 started on its own under a thread that Hermes follows. */
export interface ChildRunObservation {
  readonly environment: string;
  /** The thread that the child runs in. */
  readonly threadId: string;
  readonly runId: string;
  readonly parentThreadId: string;
  readonly status?: string | undefined;
}

/** A handoff that T3 made itself: to another thread, or to another provider inside one thread. */
export interface HandoffObservation {
  readonly environment: string;
  readonly handoffId: string;
  readonly fromThreadId: string;
  readonly toThreadId: string;
  readonly at?: string | undefined;
}

/** Facts about sessions, and never what was said in them. */
export interface T3Observations {
  readonly links: ReadonlyArray<LinkObservation>;
  readonly childRuns: ReadonlyArray<ChildRunObservation>;
  readonly handoffs: ReadonlyArray<HandoffObservation>;
}

export interface ExternalChildRun extends ChildRunObservation {
  readonly key: string;
}
export interface UngovernedHandoff extends HandoffObservation {
  readonly key: string;
  readonly governance: "ungoverned";
}

export interface ChangedLink {
  readonly link: T3Link;
  readonly previousState: T3Link["state"];
}

export interface ReconciliationInput {
  readonly links: ReadonlyArray<T3Link>;
  readonly checkpoints: ReadonlyArray<HandoffCheckpoint>;
  readonly observations: T3Observations;
  /** The keys of what earlier reconciliations already recorded. */
  readonly knownKeys: ReadonlySet<string>;
  readonly now: string;
}

export interface Reconciliation {
  /** Every link that was given, in the same order. */
  readonly links: ReadonlyArray<T3Link>;
  readonly changedLinks: ReadonlyArray<ChangedLink>;
  readonly externalChildRuns: ReadonlyArray<ExternalChildRun>;
  readonly newExternalChildRuns: ReadonlyArray<ExternalChildRun>;
  readonly ungovernedHandoffs: ReadonlyArray<UngovernedHandoff>;
  readonly newUngovernedHandoffs: ReadonlyArray<UngovernedHandoff>;
  /** Every checkpoint that was given, in the same order. */
  readonly checkpoints: ReadonlyArray<HandoffCheckpoint>;
  /** The ones that got their handoff now. */
  readonly boundCheckpoints: ReadonlyArray<HandoffCheckpoint>;
  readonly hasChanges: boolean;
}

/** Cleaned as every stored text is, so a key that was recorded is found again. */
const keyOf = (...parts: ReadonlyArray<string>): string => redact(parts.join(":"));

/** An answer that never came is not an answer that the target is gone. */
function observedState(observation: LinkObservation | undefined): T3Link["state"] {
  if (observation === undefined || observation.presence === "unreachable") return "unavailable";
  return observation.presence === "absent" || observation.deleted ? "orphan" : "active";
}

/** Keeps what was last seen when nobody could look, and returns the same link if nothing moved. */
function observeLink(link: T3Link, observation: LinkObservation | undefined, now: string): T3Link {
  const state = observedState(observation);
  if (state === "unavailable") return link.state === state ? link : { ...link, state };
  const gone = observation?.deleted ? "deleted" : "absent";
  const status = state === "orphan" ? gone : observation?.status;
  const same = link.state === state && link.lastObservedStatus === status;
  if (same && link.lastObservedAt !== undefined) return link;
  return { ...link, state, lastObservedAt: now, lastObservedStatus: status };
}

/** A link hides a run only when it names exactly that run, and when its target is still there. */
function isLinked(links: ReadonlyArray<T3Link>, run: ChildRunObservation): boolean {
  return links.some((link) => {
    if (link.environment !== run.environment || link.state === "orphan") return false;
    const { targetKind, externalId, parentThreadId } = link;
    if (targetKind === "thread") return externalId === run.threadId;
    if (targetKind === "run") return externalId === run.runId && parentThreadId === run.threadId;
    if (targetKind !== "child_run" || parentThreadId !== run.parentThreadId) return false;
    return externalId === run.runId || externalId === run.threadId;
  });
}

const handoffKey = ({ environment, fromThreadId, handoffId }: HandoffObservation): string =>
  keyOf("t3-handoff", environment, fromThreadId, handoffId);

/** Several runs may carry one handoff. It still happened once, at the earliest time they say. */
function uniqueHandoffs(handoffs: ReadonlyArray<HandoffObservation>): Array<HandoffObservation> {
  const unique = new Map<string, HandoffObservation>();
  for (const handoff of handoffs) {
    const key = handoffKey(handoff);
    const known = unique.get(key);
    const at = Date.parse(handoff.at ?? "");
    if (known === undefined) unique.set(key, handoff);
    else if (!Number.isNaN(at) && !(Date.parse(known.at ?? "") <= at)) {
      unique.set(key, { ...known, at: handoff.at });
    }
  }
  return [...unique.values()];
}

const distance = (a: string | undefined, b: string): number =>
  a === undefined ? 0 : Math.abs(Date.parse(a) - Date.parse(b));

const sameThreads = (handoff: HandoffObservation, checkpoint: HandoffCheckpoint): boolean =>
  handoff.environment === checkpoint.environment &&
  handoff.fromThreadId === checkpoint.fromThreadId &&
  handoff.toThreadId === checkpoint.toThreadId;

/**
 * Each checkpoint governs one handoff between its two threads: the nearest one in time when it is
 * first seen, and only that one from then on. It never covers a later handoff of the same pair,
 * even after T3 forgot the one that it governed.
 */
function matchHandoffs(
  handoffs: ReadonlyArray<HandoffObservation>,
  checkpoints: ReadonlyArray<HandoffCheckpoint>,
  knownKeys: ReadonlySet<string>,
) {
  const open = [...handoffs];
  for (const checkpoint of checkpoints) {
    // Compared as it was stored, which is after `redact`.
    const governed = open.findIndex(
      (handoff) =>
        sameThreads(handoff, checkpoint) &&
        redact(handoff.handoffId) === checkpoint.observedHandoffId,
    );
    if (governed !== -1) open.splice(governed, 1);
  }
  const boundCheckpoints: Array<HandoffCheckpoint> = [];
  const matched = checkpoints.map((checkpoint) => {
    if (checkpoint.observedHandoffId !== undefined) return checkpoint;
    const [nearest] = open
      .filter((handoff) => sameThreads(handoff, checkpoint) && !knownKeys.has(handoffKey(handoff)))
      .sort((a, b) => distance(a.at, checkpoint.at) - distance(b.at, checkpoint.at));
    if (nearest === undefined) return checkpoint;
    open.splice(open.indexOf(nearest), 1);
    const bound = { ...checkpoint, observedHandoffId: redact(nearest.handoffId) };
    boundCheckpoints.push(bound);
    return bound;
  });
  return { ungoverned: open, checkpoints: matched, boundCheckpoints };
}

function uniqueByKey<T extends { readonly key: string }>(items: ReadonlyArray<T>): Array<T> {
  return [...new Map(items.map((item) => [item.key, item])).values()];
}

/**
 * Compares what Hermes refers to with what T3 answered. It returns references and warnings only:
 * no session that ends, disappears, or hands over ever moves the work or the acceptance of a node.
 */
export function reconcileObservations(input: ReconciliationInput): Reconciliation {
  const { observations, knownKeys, now } = input;
  const byLink = new Map(observations.links.map((item) => [item.linkId, item]));
  const links = input.links.map((link) => observeLink(link, byLink.get(link.id), now));
  const changedLinks = links.flatMap((link, index) => {
    const before = input.links[index];
    return before === undefined || before === link ? [] : [{ link, previousState: before.state }];
  });
  const externalChildRuns = uniqueByKey(
    observations.childRuns
      .filter((run) => !isLinked(links, run))
      .map((run) => ({
        ...run,
        key: keyOf("t3-child-run", run.environment, run.threadId, run.runId),
      })),
  );
  const { ungoverned, checkpoints, boundCheckpoints } = matchHandoffs(
    uniqueHandoffs(observations.handoffs),
    input.checkpoints,
    knownKeys,
  );
  const ungovernedHandoffs = ungoverned.map((handoff) => ({
    ...handoff,
    key: handoffKey(handoff),
    governance: "ungoverned" as const,
  }));
  const newExternalChildRuns = externalChildRuns.filter(({ key }) => !knownKeys.has(key));
  const newUngovernedHandoffs = ungovernedHandoffs.filter(({ key }) => !knownKeys.has(key));
  return {
    links,
    changedLinks,
    externalChildRuns,
    newExternalChildRuns,
    ungovernedHandoffs,
    newUngovernedHandoffs,
    checkpoints,
    boundCheckpoints,
    hasChanges: [changedLinks, newExternalChildRuns, newUngovernedHandoffs, boundCheckpoints].some(
      (found) => found.length > 0,
    ),
  };
}

const TARGET_LABEL: Readonly<Record<T3Link["targetKind"], string>> = {
  thread: "Conversa",
  run: "Execução",
  child_run: "Execução filha",
  worktree: "Worktree",
};

const candidate = (
  source: T3Link | HandoffCheckpoint,
  facts: { readonly title: string; readonly target: string; readonly seenAt: string },
  digest: DigestPort,
): Omit<EvidenceInput, "p" | "node"> => ({
  type: "Artefato produzido",
  title: facts.title,
  origin: `T3 Code · ${source.provenance}`,
  author: source.by,
  // Everything that matters is copied here, so it stays readable after its source is gone.
  ref: [
    `${source.environment}/${facts.target}`,
    `observado em ${facts.seenAt}`,
    `SHA-256 ${digest.sha256Hex(canonicalizeJson(source))}`,
  ].join(" · "),
  verification: "declared",
  submitted: false,
});

/** Evidence that a session exists or existed. It is never submitted, so it accepts nothing. */
export function linkEvidence(link: T3Link, digest: DigestPort): Omit<EvidenceInput, "p" | "node"> {
  const { targetKind, externalId, lastObservedAt, lastObservedStatus, createdAt, state } = link;
  return {
    ...candidate(
      link,
      {
        title: `${TARGET_LABEL[targetKind]} do T3 · ${externalId}`,
        target: `${targetKind}/${externalId}`,
        seenAt: lastObservedAt ?? createdAt,
      },
      digest,
    ),
    externalState: lastObservedStatus ?? state,
  };
}

/** Evidence that a governed handoff was made, and not that anybody accepted what it handed over. */
export function handoffEvidence(
  checkpoint: HandoffCheckpoint,
  digest: DigestPort,
): Omit<EvidenceInput, "p" | "node"> {
  const { observedHandoffId: _observed, ...immutable } = checkpoint;
  const { id, fromThreadId, toThreadId, at, governance } = immutable;
  return {
    ...candidate(
      immutable,
      {
        title: `Handoff governado · ${fromThreadId} → ${toThreadId}`,
        target: `handoff/${id}`,
        seenAt: at,
      },
      digest,
    ),
    externalState: governance,
  };
}

export type InvalidationCause =
  | "material_edit"
  | "criterion_regression"
  | "group_scope_change"
  | "sync_change"
  | "other";

const SYNC_REASONS: ReadonlyArray<string> = [
  "Issue reaberta no GitHub",
  "Título ou descrição alterados no GitHub",
  "A execução mudou na origem",
];
const EVIDENCE_REASONS: ReadonlyArray<string> = ["Evidência acrescentada", "Evidência excluída"];

/** Reads the fixed texts that `invalidateAcceptance` receives. An unknown one is never guessed. */
function causeOf(reason: string): InvalidationCause {
  // A group repeats the reason of its child after this prefix, so the prefix decides.
  if (reason.startsWith("Escopo alterado em ")) return "group_scope_change";
  if (SYNC_REASONS.includes(reason)) return "sync_change";
  // A criterion that is no longer met tells more than an edit of the same moment.
  if (reason === "Critério regredido" || reason.includes("regressão de critério")) {
    return "criterion_regression";
  }
  // Submitted evidence is part of what was accepted, as the title and the description are.
  if (reason.startsWith("Conteúdo alterado: ") || EVIDENCE_REASONS.includes(reason)) {
    return "material_edit";
  }
  return "other";
}

export interface NodeFatigue {
  readonly node: string;
  readonly title: string;
  readonly invalidations: number;
  readonly reapprovals: number;
  readonly deliveries: number;
  readonly reviewStale: boolean;
}

export interface ReapprovalFatigue {
  readonly invalidationsTotal: number;
  readonly invalidationsByCause: Readonly<Record<InvalidationCause, number>>;
  readonly reapprovalCycles: number;
  readonly nodesWithReapproval: number;
  readonly staleReviewWarnings: number;
  readonly maxDeliveriesOnNode: number;
  readonly avgDeliveriesPerAcceptedNode: number;
  readonly perNode: ReadonlyArray<NodeFatigue>;
}

/**
 * An approval that was invalidated had to be granted first. So every one after the first is a
 * repeated approval, and so is one that stands now after an earlier one was lost.
 */
function reapprovalsOf(node: HermesNode, history: ReadonlyArray<AcceptanceRecord>): number {
  const lost = history.filter(({ approval }) => approval === "approved").length;
  if (lost === 0) return 0;
  return node.approval === "approved" ? lost : lost - 1;
}

const sum = (values: ReadonlyArray<number>): number => values.reduce((a, b) => a + b, 0);

/** How often people had to accept the same work again. It measures the rule and changes nothing. */
export function computeReapprovalFatigue(
  state: { readonly nodes: ReadonlyArray<HermesNode> },
  deliveryLineageCounts: ReadonlyMap<string, number>,
): ReapprovalFatigue {
  const byCause: Record<InvalidationCause, number> = {
    material_edit: 0,
    criterion_regression: 0,
    group_scope_change: 0,
    sync_change: 0,
    other: 0,
  };
  const nodes = state.nodes.map((node) => {
    const history = node.acceptanceHistory ?? [];
    for (const { reason } of history) byCause[causeOf(reason)] += 1;
    return {
      accepted: node.approval === "approved",
      fatigue: {
        node: node.id,
        title: node.title,
        invalidations: history.length,
        reapprovals: reapprovalsOf(node, history),
        deliveries: deliveryLineageCounts.get(node.id) ?? 0,
        reviewStale: Boolean(node.reviewStale),
      },
    };
  });
  const all = nodes.map(({ fatigue }) => fatigue);
  const accepted = nodes.filter((item) => item.accepted).map(({ fatigue }) => fatigue.deliveries);
  const average = accepted.length === 0 ? 0 : sum(accepted) / accepted.length;
  return {
    invalidationsTotal: sum(all.map((item) => item.invalidations)),
    invalidationsByCause: byCause,
    reapprovalCycles: sum(all.map((item) => item.reapprovals)),
    nodesWithReapproval: all.filter((item) => item.reapprovals > 0).length,
    staleReviewWarnings: all.filter((item) => item.reviewStale).length,
    maxDeliveriesOnNode: Math.max(0, ...all.map((item) => item.deliveries)),
    avgDeliveriesPerAcceptedNode: Math.round(average * 100) / 100,
    perNode: all
      .filter((item) => item.invalidations > 0 || item.deliveries > 1 || item.reviewStale)
      .sort((a, b) => b.invalidations - a.invalidations || (a.node < b.node ? -1 : 1)),
  };
}
