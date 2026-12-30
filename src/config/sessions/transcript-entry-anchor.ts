import { isSameOpenClawAgentDatabasePath } from "../../state/openclaw-agent-db.paths.js";

/** Immutable transcript identity issued by the SQLite append transaction. */
export type TranscriptEntryAnchor = Readonly<{
  agentId: string;
  sessionId: string;
  sessionKey: string;
  storePath: string;
  generation: string;
  entryId: string;
  rawSeq: number;
  effectiveParentId: string | null;
  activeMessagePosition: number;
  idempotencyKey?: string;
}>;

/** Verify that a storage receipt belongs to the admitted writer's transcript. */
export function transcriptAnchorMatchesTarget(
  anchor: TranscriptEntryAnchor,
  target: Pick<TranscriptEntryAnchor, "agentId" | "sessionKey" | "sessionId">,
): boolean {
  return (
    anchor.agentId === target.agentId &&
    anchor.sessionKey === target.sessionKey &&
    anchor.sessionId === target.sessionId
  );
}

/** An assistant receipt must follow its user admission in the same durable history. */
export function isTranscriptTurnContinuation(
  admission: TranscriptTurnAdmission,
  terminal: TranscriptEntryAnchor,
): boolean {
  return (
    transcriptAnchorMatchesTarget(terminal, admission) &&
    terminal.storePath === admission.storePath &&
    terminal.generation === admission.generation &&
    terminal.rawSeq > admission.rawSeq
  );
}

export function sameTranscriptEntryAnchor(
  left: TranscriptEntryAnchor,
  right: TranscriptEntryAnchor | undefined,
): boolean {
  return (
    right !== undefined &&
    (
      [
        "agentId",
        "sessionId",
        "sessionKey",
        "generation",
        "entryId",
        "rawSeq",
        "effectiveParentId",
        "activeMessagePosition",
      ] as const
    ).every((field) => left[field] === right[field]) &&
    (left.storePath === right.storePath ||
      isSameOpenClawAgentDatabasePath(left.storePath, right.storePath))
  );
}

/** Current user row bound to one recorder-owned logical turn. */
export type TranscriptTurnAdmission = TranscriptEntryAnchor &
  Readonly<{
    logicalTurnId: string;
    role: "user";
  }>;

/** Capture only the scalar identity; message payloads have separate deep-copy ownership. */
export function snapshotTranscriptEntryAnchor(
  anchor: TranscriptEntryAnchor,
): TranscriptEntryAnchor {
  return {
    agentId: anchor.agentId,
    sessionId: anchor.sessionId,
    sessionKey: anchor.sessionKey,
    storePath: anchor.storePath,
    generation: anchor.generation,
    entryId: anchor.entryId,
    rawSeq: anchor.rawSeq,
    effectiveParentId: anchor.effectiveParentId,
    activeMessagePosition: anchor.activeMessagePosition,
    ...(Object.hasOwn(anchor, "idempotencyKey") ? { idempotencyKey: anchor.idempotencyKey } : {}),
  };
}

export function snapshotTranscriptTurnAdmission(
  admission: TranscriptTurnAdmission,
): TranscriptTurnAdmission {
  return {
    ...snapshotTranscriptEntryAnchor(admission),
    logicalTurnId: admission.logicalTurnId,
    role: admission.role,
  };
}

/** Exact accepted transcript range, inclusive of admission and terminal. */
export type TranscriptTurnBoundary = Readonly<{
  admission: TranscriptTurnAdmission;
  terminal: TranscriptEntryAnchor;
}>;
