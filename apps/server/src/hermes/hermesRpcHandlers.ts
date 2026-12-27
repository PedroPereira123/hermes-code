import { HERMES_WS_METHODS } from "@t3tools/contracts/hermesRpc";

import type { HermesSession } from "./authorize.ts";
import type { HermesService } from "./HermesService.ts";
import type { ObserveT3 } from "./hermesT3Observer.ts";
import type { ObserveT4 } from "./hermesT4Observer.ts";
import type { DispatchToThread } from "./hermesThreadDispatch.ts";

/**
 * Hands each call to the service with the session that made it, which no input can name. Without
 * `dispatchToThread`, a briefing can only be exported. Without `observeT3`, every link is
 * unavailable, and an unfinished send stays reserved.
 */
export const makeHermesRpcHandlers = (
  hermes: HermesService["Service"],
  session: HermesSession,
  dispatchToThread?: DispatchToThread,
  observeT3?: ObserveT3,
  observeT4?: ObserveT4,
) => {
  type Input<Method extends keyof typeof hermes> = Parameters<(typeof hermes)[Method]>[1];
  return {
    [HERMES_WS_METHODS.projectsList]: (input: Input<"projectsList">) =>
      hermes.projectsList(session, input),
    [HERMES_WS_METHODS.projectsGet]: (input: Input<"projectsGet">) =>
      hermes.projectsGet(session, input),
    [HERMES_WS_METHODS.roadmapGet]: (input: Input<"roadmapGet">) =>
      hermes.roadmapGet(session, input),
    [HERMES_WS_METHODS.nodesGet]: (input: Input<"nodesGet">) => hermes.nodesGet(session, input),
    [HERMES_WS_METHODS.eventsList]: (input: Input<"eventsList">) =>
      hermes.eventsList(session, input),
    [HERMES_WS_METHODS.snapshotsList]: (input: Input<"snapshotsList">) =>
      hermes.snapshotsList(session, input),
    [HERMES_WS_METHODS.backupVerify]: (input: Input<"backupVerify">) =>
      hermes.backupVerify(session, input),
    [HERMES_WS_METHODS.contextPreview]: (input: Input<"contextPreview">) =>
      hermes.contextPreview(session, input),
    [HERMES_WS_METHODS.contextManifests]: (input: Input<"contextManifests">) =>
      hermes.contextManifests(session, input),
    [HERMES_WS_METHODS.linksList]: (input: Input<"linksList">) => hermes.linksList(session, input),
    [HERMES_WS_METHODS.handoffsList]: (input: Input<"handoffsList">) =>
      hermes.handoffsList(session, input),
    [HERMES_WS_METHODS.fatigueGet]: (input: Input<"fatigueGet">) =>
      hermes.fatigueGet(session, input),
    [HERMES_WS_METHODS.gitEvidenceList]: (input: Input<"gitEvidenceList">) =>
      hermes.gitEvidenceList(session, input),
    [HERMES_WS_METHODS.ciEvidenceList]: (input: Input<"ciEvidenceList">) =>
      hermes.ciEvidenceList(session, input),
    [HERMES_WS_METHODS.terminalEvidenceList]: (input: Input<"terminalEvidenceList">) =>
      hermes.terminalEvidenceList(session, input),
    [HERMES_WS_METHODS.runtimePolicyGet]: (input: Input<"runtimePolicyGet">) =>
      hermes.runtimePolicyGet(session, input),
    [HERMES_WS_METHODS.capabilitiesList]: (input: Input<"capabilitiesList">) =>
      hermes.capabilitiesList(session, input),
    [HERMES_WS_METHODS.interruptedApprovalsList]: (input: Input<"interruptedApprovalsList">) =>
      hermes.interruptedApprovalsList(session, input),
    [HERMES_WS_METHODS.memorySourcesList]: (input: Input<"memorySourcesList">) =>
      hermes.memorySourcesList(session, input),
    [HERMES_WS_METHODS.projectsCreate]: (input: Input<"projectsCreate">) =>
      hermes.projectsCreate(session, input),
    [HERMES_WS_METHODS.projectsUpdate]: (input: Input<"projectsUpdate">) =>
      hermes.projectsUpdate(session, input),
    [HERMES_WS_METHODS.projectsDelete]: (input: Input<"projectsDelete">) =>
      hermes.projectsDelete(session, input),
    [HERMES_WS_METHODS.nodesCreate]: (input: Input<"nodesCreate">) =>
      hermes.nodesCreate(session, input),
    [HERMES_WS_METHODS.nodesUpdate]: (input: Input<"nodesUpdate">) =>
      hermes.nodesUpdate(session, input),
    [HERMES_WS_METHODS.nodesDelete]: (input: Input<"nodesDelete">) =>
      hermes.nodesDelete(session, input),
    [HERMES_WS_METHODS.dependenciesCreate]: (input: Input<"dependenciesCreate">) =>
      hermes.dependenciesCreate(session, input),
    [HERMES_WS_METHODS.dependenciesDelete]: (input: Input<"dependenciesDelete">) =>
      hermes.dependenciesDelete(session, input),
    [HERMES_WS_METHODS.milestonesCreate]: (input: Input<"milestonesCreate">) =>
      hermes.milestonesCreate(session, input),
    [HERMES_WS_METHODS.milestonesUpdate]: (input: Input<"milestonesUpdate">) =>
      hermes.milestonesUpdate(session, input),
    [HERMES_WS_METHODS.milestonesDelete]: (input: Input<"milestonesDelete">) =>
      hermes.milestonesDelete(session, input),
    [HERMES_WS_METHODS.approvalsCreate]: (input: Input<"approvalsCreate">) =>
      hermes.approvalsCreate(session, input),
    [HERMES_WS_METHODS.approvalsDecide]: (input: Input<"approvalsDecide">) =>
      hermes.approvalsDecide(session, input, undefined, observeT4),
    [HERMES_WS_METHODS.decisionsCreate]: (input: Input<"decisionsCreate">) =>
      hermes.decisionsCreate(session, input, undefined, observeT4),
    [HERMES_WS_METHODS.decisionsUpdate]: (input: Input<"decisionsUpdate">) =>
      hermes.decisionsUpdate(session, input, undefined, observeT4),
    [HERMES_WS_METHODS.evidenceCreate]: (input: Input<"evidenceCreate">) =>
      hermes.evidenceCreate(session, input),
    [HERMES_WS_METHODS.evidenceVerify]: (input: Input<"evidenceVerify">) =>
      hermes.evidenceVerify(session, input),
    [HERMES_WS_METHODS.evidenceDelete]: (input: Input<"evidenceDelete">) =>
      hermes.evidenceDelete(session, input),
    [HERMES_WS_METHODS.snapshotsCreate]: (input: Input<"snapshotsCreate">) =>
      hermes.snapshotsCreate(session, input),
    [HERMES_WS_METHODS.backupCreate]: (input: Input<"backupCreate">) =>
      hermes.backupCreate(session, input),
    [HERMES_WS_METHODS.backupRestore]: (input: Input<"backupRestore">) =>
      hermes.backupRestore(session, input),
    [HERMES_WS_METHODS.contextSend]: (input: Input<"contextSend">) =>
      hermes.contextSend(session, input, dispatchToThread, observeT4),
    [HERMES_WS_METHODS.linksCreate]: (input: Input<"linksCreate">) =>
      hermes.linksCreate(session, input),
    [HERMES_WS_METHODS.linksDelete]: (input: Input<"linksDelete">) =>
      hermes.linksDelete(session, input),
    [HERMES_WS_METHODS.linksReconcile]: (input: Input<"linksReconcile">) =>
      hermes.linksReconcile(session, input, observeT3, observeT4),
    [HERMES_WS_METHODS.linksCaptureEvidence]: (input: Input<"linksCaptureEvidence">) =>
      hermes.linksCaptureEvidence(session, input),
    [HERMES_WS_METHODS.handoffsCreate]: (input: Input<"handoffsCreate">) =>
      hermes.handoffsCreate(session, input),
    [HERMES_WS_METHODS.memorySourcesAuthorize]: (input: Input<"memorySourcesAuthorize">) =>
      hermes.memorySourcesAuthorize(session, input),
    [HERMES_WS_METHODS.memorySourcesRevoke]: (input: Input<"memorySourcesRevoke">) =>
      hermes.memorySourcesRevoke(session, input),
    [HERMES_WS_METHODS.memorySourcesObserve]: (input: Input<"memorySourcesObserve">) =>
      hermes.memorySourcesObserve(session, input),
  };
};
