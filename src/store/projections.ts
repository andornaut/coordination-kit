// Projections are derived from events each time a store opens its journal.
// Each projection has one applier per event kind.
// Kinds without an applier are stored and chained but project nothing, so a later projection can
// add appliers for existing kinds and pick them up on the next open.
import { QUESTION_CODEX_PROJECTION } from "./projections/codexQuestions.ts";
import { MESSAGES_PROJECTION } from "./projections/messages.ts";
import { MESSAGE_WAKE_PROJECTION } from "./projections/messageWake.ts";
import { QUESTIONS_PROJECTION } from "./projections/questions.ts";
import { SESSIONS_PROJECTION } from "./projections/sessions.ts";
import { WORK_PROJECTION } from "./projections/work.ts";
import type { Projection } from "./types.ts";

/** Every projection, in apply order. */
export const PROJECTIONS: readonly Projection[] = [
  MESSAGES_PROJECTION,
  MESSAGE_WAKE_PROJECTION,
  QUESTIONS_PROJECTION,
  QUESTION_CODEX_PROJECTION,
  WORK_PROJECTION,
  SESSIONS_PROJECTION,
];
