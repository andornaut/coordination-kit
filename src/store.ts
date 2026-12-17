// @andornaut/coordination-kit/build/store: the file journal, its message lifecycle, wakes, the
// registry writer fence, imported requests, work records, and questions, holds and
// decisions.
export type { StoreServiceContext } from "./store/context.ts";
export type { AppendResult, VerifyResult } from "./store/db.ts";
export { Store, type StoreContext, storePath, storeRoot } from "./store/db.ts";
export { type CodexQuestion, dependentQuestions } from "./store/decisions/codexQuestions.ts";
export {
  appendDecisionLine,
  decisionLine,
  type DecisionLineInput,
  fileDecisionNumbers,
  mainWorkFile,
  type WorkFileTarget,
} from "./store/decisions/decisionLine.ts";
export {
  type AnswerInput,
  answerQuestion,
  type AnswerResult,
  cancelQuestion,
  type CoveringHold,
  type DecisionRow,
  HOLD_STATES,
  type HoldCover,
  type HoldLookup,
  type HoldResult,
  holdScope,
  type HoldState,
  type HoldView,
  listDecisions,
  listHolds,
  listQuestions,
  normalizeOptions,
  type OpenInput,
  openQuestion,
  publicText,
  QUESTION_STATES,
  questionHoldGuard,
  type QuestionOption,
  type QuestionResult,
  type QuestionState,
  type QuestionView,
  RECORD_ID,
  releaseHold,
  setHold,
  storeHolds,
} from "./store/decisions/questions.ts";
export {
  type AnswerContext,
  type AnswerOutput,
  type HoldOutput,
  type QuestionOutput,
  storeDecisionList,
  storeHoldList,
  storeHoldRelease,
  storeHoldSet,
  storeQuestionAnswer,
  storeQuestionCancel,
  storeQuestionList,
  storeQuestionOpen,
} from "./store/decisions/questionService.ts";
export { canonicalJson, eventHash } from "./store/eventCodec.ts";
export { storeRebuild } from "./store/maintenance/rebuild.ts";
export {
  type CloseInput,
  closeMessage,
  type HistoryEntry,
  type InboxResult,
  MAX_BODY_BYTES,
  MESSAGE_KINDS,
  messageHistory,
  messageStatus,
  messageWithBody,
  readInbox,
  recipientMessages,
  type SendInput,
  sendMessage,
  type SendResult,
  type WriteResult,
} from "./store/messages/messages.ts";
export { derivedId, type Notice, storeNotice } from "./store/messages/notices.ts";
export {
  reportWakeFailures,
  WAKE_FAILURE_REPORT,
  WAKE_FAILURE_THRESHOLD,
  wakeFailureReportId,
  workspaceCoordinator,
} from "./store/messages/recovery.ts";
export {
  storeDone,
  storeHistory,
  storeInbox,
  storePeek,
  storePeekMessage,
  storeSend,
  storeStatus,
} from "./store/messages/service.ts";
export {
  NO_STORE_GUARD,
  type StoreWakeGuard,
  type WakeContext,
  type WakePorts,
  wakeRecipient,
  type WakeResult,
  wakeState,
  type WakeStatus,
} from "./store/messages/wake.ts";
export { PROJECTIONS } from "./store/projections.ts";
export { DELIVERY_PROJECTION } from "./store/projections/delivery.ts";
export { handoffHoldId, HANDOFFS_PROJECTION } from "./store/projections/handoffs.ts";
export { MESSAGES_PROJECTION } from "./store/projections/messages.ts";
export { QUESTIONS_PROJECTION } from "./store/projections/questions.ts";
export { REQUESTS_PROJECTION } from "./store/projections/requests.ts";
export { WORK_KINDS, WORK_PROJECTION } from "./store/projections/work.ts";
export { SECRET_SHAPES, secretShape } from "./store/secrets.ts";
export {
  HANDOFF_STATES,
  HANDOFF_TRANSITIONS,
  handoffHolds,
  type HandoffMove,
  type HandoffResult,
  type HandoffRoleView,
  type HandoffState,
  type HandoffView,
  latestHandoff,
  moveHandoff,
  OPEN_HANDOFF_STATES,
  openHandoff,
  openHandoffsFor,
  readHandoff,
  readyHandoff,
  recordSession,
  requireHandoff,
} from "./store/sessions/handoffs.ts";
export {
  type CallerOptions,
  COORDINATION_STORE_ACTOR,
  COORDINATION_STORE_ROLE,
  DELIVERY_KIT_ACTOR,
  DELIVERY_KIT_ROLE,
  NATIVE_ID_VARIABLES,
  resolveCaller,
} from "./store/sessions/identity.ts";
export {
  type HandoffMoveOutput,
  type HandoffOutput,
  type HandoffTargetOutput,
  type JoinOutput,
  type SessionOutput,
  storeHandoffMove,
  storeHandoffOpen,
  storeHandoffReady,
  storeHandoffShow,
  storeJoin,
} from "./store/sessions/service.ts";
export {
  type Actor,
  type CodexQuestionInput,
  type EventInput,
  GENESIS,
  type Json,
  type JsonObject,
  type LegacyOrigin,
  MESSAGE_STATES,
  type MessageIntent,
  type MessageLink,
  type MessageState,
  type MessageView,
  type NativeQuestionIdentity,
  type Projection,
  STORE_SCHEMA,
  type StoredEvent,
  StoreError,
  type WakeGuard,
  type WakeOutcome,
  type WorkRef,
} from "./store/types.ts";
export { readRequests, type RequestRecord } from "./store/work-records/requests.ts";
export {
  blockWork,
  FINISH_STATUSES,
  type FinishInput,
  type FinishStatus,
  finishWork,
  readWorkRecord,
  readWorkRecords,
  readyWork,
  recordEvidence,
  startWork,
  unblockWork,
  WORK_STAGES,
  type WorkEvidence,
  workHistory,
  type WorkRecord,
  type WorkStage,
  type WorkState,
} from "./store/work-records/work.ts";
