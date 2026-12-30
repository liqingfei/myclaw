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
type InputScope = Readonly<
  TextScope & {
    accountId: string;
    epoch: number;
    workerSession: string;
    resumed: boolean;
    profile: "single-main-text-v1";
  }
>;
type InputAuthority = Readonly<{
  accountId: string;
  epoch: number;
  acquire(scope: InputScope): Lease &
    Readonly<{ scope: InputScope; expiresAt: number; isBound(transport: unknown): boolean }>;
}>;
type MirrorEntry = { type: string; [key: string]: unknown };
type MirrorKey = { projectKey: string; sessionId: string; subpath?: string };
export type ClosedSession = Readonly<{
  projectKey: string;
  workerSession: string;
  resumed: boolean;
  load(): Promise<MirrorEntry[] | null>;
  open(id: string, resume: boolean, readHistory: () => MirrorEntry[]): unknown;
  publish(entries: MirrorEntry[], terminal: TranscriptEntryAnchor, check: () => void): Promise<void>;
}>;
export type ClosedCarrier = Readonly<{
  sessionStore?: ClosedSession;
  release?(): void;
  // Only a host-issued carrier can supply this. Never infer isolation from
  // the selected model, the plugin's manifest or the absence of tools.
  inputAuthority?: InputAuthority;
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
      try {
        ports.carrier.release?.();
      } finally {
        ended.abort();
      }
    }
  }
  const session = ports.carrier.sessionStore;
  let terminal: TranscriptEntryAnchor | undefined;
  let loading = false;
  let loaded = false;
  let published = false;
  function checkKey(key: MirrorKey) {
    current();
    check(session && key.projectKey === session.projectKey &&
      key.sessionId === session.workerSession && key.subpath === undefined);
  }
  const sessionStore = session && Object.freeze({
    projectKey: session.projectKey,
    workerSession: session.workerSession,
    resumed: session.resumed,
    store: Object.freeze({
      async load(key: MirrorKey) {
        checkKey(key);
        check(!loading && !opened);
        loading = true;
        const rows = await session.load();
        current();
        loaded = true;
        return rows;
      },
      async append(key: MirrorKey, rows: MirrorEntry[]) {
        checkKey(key);
        check(terminal && !published && Array.isArray(rows) && rows.length);
        published = true;
        await session.publish(structuredClone(rows), terminal, current);
        current();
      },
    }),
    open(id: string, resume: boolean, readHistory: () => MirrorEntry[]) {
      current();
      check(!opened && loaded && id === session.workerSession && resume === session.resumed);
      opened = true;
      return session.open(id, resume, readHistory);
    },
  });
  const capability = Object.freeze({
    ...fixed,
    ...(sessionStore && { sessionStore }),
    protocol: "host-text-v1" as const,
    ...(ports.carrier.inputAuthority && { inputAuthority: ports.carrier.inputAuthority }),
    assertCurrent: current,
    open(id: string, resume: boolean) {
      current();
      check(!session && !opened && typeof id === "string" && id.trim() && typeof resume === "boolean");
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
      if (session) {
        check(saved.anchor.effectiveParentId === receipt.entryId);
        terminal = Object.freeze({ ...saved.anchor });
      }
      return { messageId: saved.messageId, appended: saved.appended };
    },
  });
  return { capability, release };
}
