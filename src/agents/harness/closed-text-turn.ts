import {
  isTranscriptTurnContinuation,
  sameTranscriptEntryAnchor,
  snapshotTranscriptTurnAdmission,
  transcriptAnchorMatchesTarget,
  type TranscriptEntryAnchor,
  type TranscriptTurnAdmission,
} from "../../config/sessions/transcript-entry-anchor.js";

// Host-internal only. Do not export through the plugin SDK.
export type TextScope = Readonly<{
  runId: string;
  sessionKey: string;
  sessionId: string;
  agentId: string;
  provider: string;
  modelId: string;
}>;
type Lease = Readonly<{ signal: AbortSignal; assertCurrent(): void; release(): void }>;
export type ClosedCarrier = Readonly<{
  assertCurrent(): void;
  open(sessionId: string, resumed: boolean): unknown;
}>;
export type TextRow = {
  role: "assistant";
  provider: string;
  model: string;
  timestamp: number;
  idempotencyKey: string;
  content: [{ type: "text"; text: string }];
};
type Receipt = {
  appended: boolean;
  messageId: string;
  message: TextRow;
  anchor?: TranscriptEntryAnchor;
};
function check(value: unknown): asserts value {
  if (!value) {
    throw new Error("Closed text turn authority lost");
  }
}

// Identity, destination, and both privileged operations remain in the host.
// Only the selected transport, a one-shot model lease and a text sink escape.
export function bindClosedTextTurn(
  scope: TextScope,
  ports: {
    source(): void;
    admission(): TranscriptTurnAdmission | undefined;
    carrier: ClosedCarrier;
    bind(): Lease | undefined;
    append(message: TextRow, assertCurrent: () => void): Promise<Receipt>;
  },
) {
  const fixed = Object.freeze({ ...scope });
  const admitted = ports.admission();
  check(admitted);
  const receipt = Object.freeze(snapshotTranscriptTurnAdmission(admitted));
  check(Object.values(fixed).every((v) => typeof v === "string" && v.trim()));
  check(
    receipt.entryId &&
      receipt.logicalTurnId &&
      receipt.role === "user" &&
      receipt.storePath &&
      receipt.generation &&
      transcriptAnchorMatchesTarget(receipt, fixed),
  );
  let opened = false,
    claimed = false,
    released = false,
    attempted = false;
  let lease: Lease | undefined;
  const ended = new AbortController();
  function current() {
    check(!released);
    ports.source();
    ports.carrier.assertCurrent();
    const r = ports.admission();
    check(
      r &&
        r.role === receipt.role &&
        r.logicalTurnId === receipt.logicalTurnId &&
        r.storePath === receipt.storePath &&
        sameTranscriptEntryAnchor(receipt, r),
    );
    lease?.signal.throwIfAborted();
    lease?.assertCurrent();
  }
  current();
  function release() {
    if (released) {
      return;
    }
    released = true;
    try {
      lease?.release();
    } finally {
      ended.abort();
    }
  }
  const capability = Object.freeze({
    ...fixed,
    protocol: "host-text-v1" as const,
    assertCurrent: current,
    open(id: string, resume: boolean) {
      current();
      check(!opened && typeof id === "string" && id.trim() && typeof resume === "boolean");
      opened = true;
      return ports.carrier.open(id, resume);
    },
    authorize(model: string, request: string) {
      current();
      check(
        opened &&
          !claimed &&
          model === fixed.modelId &&
          typeof request === "string" &&
          request.trim(),
      );
      claimed = true;
      try {
        // The stock binder returns undefined only without an operator source.
        lease = ports.bind();
        current();
        return Object.freeze({
          signal: lease ? AbortSignal.any([lease.signal, ended.signal]) : ended.signal,
          assertCurrent: current,
          release,
        });
      } catch (error) {
        release();
        throw error;
      }
    },
    async commit(text: string) {
      current();
      check(claimed && !attempted && typeof text === "string" && text.trim());
      attempted = true;
      const key = "harness-text:" + receipt.logicalTurnId;
      const saved = await ports.append(
        {
          role: "assistant",
          provider: fixed.provider,
          model: fixed.modelId,
          timestamp: Date.now(),
          idempotencyKey: key,
          content: [{ type: "text", text }],
        },
        current,
      );
      current();
      const row = saved.message;
      check(
        saved.messageId &&
          saved.anchor?.entryId === saved.messageId &&
          isTranscriptTurnContinuation(receipt, saved.anchor) &&
          typeof saved.appended === "boolean" &&
          row.role === "assistant" &&
          row.model === fixed.modelId &&
          row.provider === fixed.provider &&
          row.content.length === 1 &&
          row.content[0].type === "text" &&
          row.content[0].text === text,
      );
      return { messageId: saved.messageId, appended: saved.appended };
    },
  });
  return { capability, release };
}
