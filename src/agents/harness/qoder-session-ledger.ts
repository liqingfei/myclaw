import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  TranscriptEntryAnchor,
  TranscriptTurnAdmission,
} from "../../config/sessions/transcript-entry-anchor.js";
import type { ClosedSession, TextScope } from "./closed-text-turn.js";

type Entries = Parameters<ClosedSession["publish"]>[0];
type Identity = Readonly<{
  accountId: string;
  epoch: number;
  projectKey: string;
  workerSession?: string;
}>;

function check(condition: unknown): asserts condition {
  if (!condition) {
    throw new Error("Qoder session ledger conflict");
  }
}

function validEntries(value: unknown): value is Entries {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (entry: unknown) =>
        !!entry &&
        typeof entry === "object" &&
        !Array.isArray(entry) &&
        "type" in entry &&
        typeof entry.type === "string" &&
        !!entry.type.trim(),
    )
  );
}

/**
 * Worker-side storage primitive for an exclusively owned, dedicated SQLite
 * handle. The caller owns its lifecycle and all authority. This is an SDK
 * mirror, never a source of canonical transcript rows or execution leases.
 */
export function createQoderSessionLedger(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS qoder_sdk_turns (
      agent TEXT NOT NULL, session TEXT NOT NULL, revision INTEGER NOT NULL,
      owner TEXT NOT NULL, worker TEXT NOT NULL,
      entry TEXT NOT NULL, parent TEXT NOT NULL, seq INTEGER NOT NULL,
      position INTEGER NOT NULL, idempotency TEXT,
      entries TEXT NOT NULL CHECK(json_valid(entries)),
      PRIMARY KEY(agent, session, revision),
      UNIQUE(worker, revision)
    ) STRICT
  `);
  // Select metadata only until the caller has acquired the input lease.
  const latest = db.prepare(`
    SELECT revision, owner, worker, entry, parent, seq, position, idempotency
    FROM qoder_sdk_turns WHERE agent = ? AND session = ? ORDER BY revision DESC LIMIT 1
  `);
  const history = db.prepare(`
    SELECT revision, owner, worker, entries FROM qoder_sdk_turns
    WHERE agent = ? AND session = ? ORDER BY revision
  `);
  const boundThread = db.prepare("SELECT 1 FROM qoder_sdk_turns WHERE worker = ? LIMIT 1");
  // Append-only CAS. Writers that observed the same head compete for the
  // same revision. Neither a stale turn nor a reused thread can overwrite it.
  const append = db.prepare(`
    INSERT INTO qoder_sdk_turns
    (agent, session, revision, owner, worker, entry, parent, seq, position, idempotency, entries)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
  `);
  return {
    begin(scope: TextScope, user: TranscriptTurnAdmission, identity: Identity) {
      const { agentId, sessionId, sessionKey, modelId } = scope;
      const { accountId, epoch, projectKey } = identity;
      const { storePath, generation, entryId, rawSeq, activeMessagePosition } = user;
      check(
        scope.provider === "qoderharness" && user.role === "user" &&
        user.agentId === agentId && user.sessionId === sessionId && user.sessionKey === sessionKey &&
        [agentId, sessionId, sessionKey, modelId, accountId, projectKey, storePath, generation, entryId]
          .every((value) => typeof value === "string" && value.trim()) &&
        Number.isSafeInteger(epoch) && epoch >= 0 && Number.isSafeInteger(rawSeq) &&
        Number.isSafeInteger(activeMessagePosition),
      );
      const target = { agentId, sessionId, sessionKey, storePath, generation };
      const owner = JSON.stringify([sessionKey, storePath, generation, accountId, epoch, modelId, projectKey]);
      const prior = latest.get(agentId, sessionId);
      const revision = prior ? prior.revision : 0;
      const workerSession = identity.workerSession ?? (prior ? prior.worker : randomUUID());
      check(typeof revision === "number" && typeof workerSession === "string" && workerSession.trim());
      let head: TranscriptEntryAnchor | undefined;
      if (prior) {
        check(
          prior.owner === owner && prior.worker === workerSession &&
          typeof prior.entry === "string" && prior.entry === user.effectiveParentId &&
          typeof prior.parent === "string" && typeof prior.seq === "number" && prior.seq < rawSeq &&
          typeof prior.position === "number" && prior.position + 1 === activeMessagePosition &&
          (prior.idempotency === null || typeof prior.idempotency === "string"),
        );
        head = Object.freeze({
          ...target,
          entryId: prior.entry,
          effectiveParentId: prior.parent,
          rawSeq: prior.seq,
          activeMessagePosition: prior.position,
          ...(prior.idempotency === null ? {} : { idempotencyKey: prior.idempotency }),
        });
      } else {
        check(user.effectiveParentId === null && activeMessagePosition === 0);
        check(!boundThread.get(workerSession));
      }
      let loaded = false;
      let attempted = false;
      return {
        previous: head
          ? Object.freeze({ accountId, epoch, modelId, projectKey, workerSession, head })
          : undefined,
        workerSession,
        load(): Entries | null {
          check(!loaded);
          const rows = history.all(agentId, sessionId);
          check(rows.length === revision);
          const result = rows.flatMap((row, index) => {
            check(
              row.revision === index + 1 && row.owner === owner &&
              row.worker === workerSession && typeof row.entries === "string",
            );
            const entries: unknown = JSON.parse(row.entries);
            check(validEntries(entries));
            return entries;
          });
          loaded = true;
          return revision === 0 ? null : result;
        },
        publish(entries: Entries, terminal: TranscriptEntryAnchor, assertCurrent: () => void) {
          check(loaded && !attempted);
          attempted = true;
          check(
            terminal.agentId === agentId && terminal.sessionId === sessionId &&
            terminal.sessionKey === sessionKey && terminal.storePath === storePath &&
            terminal.generation === generation && terminal.effectiveParentId === entryId &&
            terminal.entryId.trim() && terminal.entryId !== entryId &&
            Number.isSafeInteger(terminal.rawSeq) && terminal.rawSeq > rawSeq &&
            terminal.activeMessagePosition === activeMessagePosition + 1,
          );
          const payload = JSON.stringify(entries);
          // Validate what will actually be persisted, including holes serialized as null.
          check(validEntries(JSON.parse(payload)));
          db.exec("BEGIN IMMEDIATE");
          try {
            const live = latest.get(agentId, sessionId);
            check(
              prior
                ? live &&
                    live.revision === revision &&
                    live.owner === owner &&
                    live.worker === workerSession &&
                    live.entry === prior.entry &&
                    live.parent === prior.parent &&
                    live.seq === prior.seq &&
                    live.position === prior.position &&
                    live.idempotency === prior.idempotency
                : !live,
            );
            const inserted = append.run(
              agentId, sessionId, revision + 1, owner, workerSession,
              terminal.entryId, entryId, terminal.rawSeq, terminal.activeMessagePosition,
              terminal.idempotencyKey ?? null, payload,
            );
            check(inserted.changes === 1);
            assertCurrent();
            db.exec("COMMIT");
          } catch (error) {
            if (db.isTransaction) {
              db.exec("ROLLBACK");
            }
            throw error;
          }
        },
      };
    },
  };
}
