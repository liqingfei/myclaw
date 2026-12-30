import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { createQoderSessionLedger } from "./qoder-session-ledger.js";

const scope = {
  agentId: "main",
  sessionId: "session",
  sessionKey: "agent:main:one",
  provider: "qoderharness",
  modelId: "mode-" + "a".repeat(32),
  runId: "r1",
};
const owner = { accountId: "account", epoch: 1, projectKey: "project" };
const target = {
  agentId: scope.agentId,
  sessionId: scope.sessionId,
  sessionKey: scope.sessionKey,
  storePath: "/fixture/agent.sqlite",
  generation: "g1",
};
function turn(position: number) {
  const user = {
    ...target,
    role: "user" as const,
    logicalTurnId: "turn-" + position,
    entryId: "user-" + position,
    effectiveParentId: position ? "answer-" + (position - 2) : null,
    rawSeq: position + 10,
    activeMessagePosition: position,
  };
  const head = {
    ...target,
    entryId: "answer-" + position,
    effectiveParentId: user.entryId,
    rawSeq: user.rawSeq + 1,
    activeMessagePosition: position + 1,
    idempotencyKey: "harness-text:" + user.logicalTurnId,
  };
  return { user, head };
}
const first = turn(0);
const next = turn(2);
const entries = [{ type: "fixture", uuid: "one", data: { text: "opaque" } }];
const current = () => {};

it("restores ordered SDK entries and the exact assistant anchor across owners of the same handle", () => {
  using db = new DatabaseSync(":memory:");
  const initial = createQoderSessionLedger(db).begin(scope, first.user, owner);
  expect(initial.previous).toBeUndefined();
  expect(initial.load()).toBeNull();
  initial.publish(entries, first.head, current);
  const ledger = createQoderSessionLedger(db);
  const resumed = ledger.begin({ ...scope, runId: "r2" }, next.user, owner);
  expect(resumed.previous).toEqual({
    ...owner,
    modelId: scope.modelId,
    head: first.head,
    workerSession: initial.workerSession,
  });
  expect(resumed.load()).toEqual(entries);
  const extra = [{ type: "fixture", uuid: "two" }];
  resumed.publish(extra, next.head, current);
  expect(ledger.begin(scope, turn(4).user, owner).load()).toEqual([...entries, ...extra]);
});

it("rejects a missing or mismatched binding without starting a different native thread", () => {
  using db = new DatabaseSync(":memory:");
  const ledger = createQoderSessionLedger(db);
  expect(() => ledger.begin(scope, next.user, owner)).toThrow();
  const initial = ledger.begin(scope, first.user, owner);
  initial.load();
  initial.publish(entries, first.head, current);
  for (const change of [
    { accountId: "different" },
    { epoch: 2 },
    { projectKey: "different" },
    { workerSession: "different" },
  ]) {
    expect(() => ledger.begin(scope, next.user, { ...owner, ...change })).toThrow();
  }
  for (const change of [
    { effectiveParentId: null },
    { generation: "other" },
    { storePath: "/fixture/other.sqlite" },
    { activeMessagePosition: 4 },
    { rawSeq: first.head.rawSeq },
  ]) {
    expect(() => ledger.begin(scope, { ...next.user, ...change }, owner)).toThrow();
  }
  expect(() => ledger.begin({ ...scope, modelId: "other" }, next.user, owner)).toThrow();
});

it("rejects stale publications and rolls back a retirement before commit", () => {
  using db = new DatabaseSync(":memory:");
  const ledger = createQoderSessionLedger(db);
  const initial = ledger.begin(scope, first.user, owner);
  const stale = ledger.begin(scope, first.user, owner);
  initial.load();
  stale.load();
  initial.publish(entries, first.head, current);
  expect(() => stale.publish(entries, first.head, current)).toThrow();
  const pending = ledger.begin(scope, next.user, owner);
  pending.load();
  expect(() =>
    pending.publish(entries, next.head, () => {
      throw new Error("retired");
    }),
  ).toThrow("retired");
  expect(ledger.begin(scope, next.user, owner).load()).toEqual(entries);
  expect(db.isTransaction).toBe(false);
});

it("allows one resumed publication per head and rejects reuse of its native thread", () => {
  using db = new DatabaseSync(":memory:");
  const ledger = createQoderSessionLedger(db);
  const initial = ledger.begin(scope, first.user, owner);
  initial.load();
  initial.publish(entries, first.head, current);
  const left = ledger.begin(scope, next.user, owner);
  const right = ledger.begin(scope, next.user, owner);
  left.load();
  right.load();
  const extra = [{ type: "fixture", uuid: "winner" }];
  left.publish(extra, next.head, current);
  expect(() => right.publish(entries, next.head, current)).toThrow();
  const other = { sessionId: "another", sessionKey: "agent:main:another" };
  expect(() =>
    ledger.begin(
      { ...scope, ...other },
      { ...first.user, ...other },
      { ...owner, workerSession: initial.workerSession },
    ),
  ).toThrow();
  expect(ledger.begin(scope, turn(4).user, owner).load()).toEqual([...entries, ...extra]);
});

it("never advances on a wrong assistant parent or an incomplete serialized mirror", () => {
  using db = new DatabaseSync(":memory:");
  const ledger = createQoderSessionLedger(db);
  const wrong = ledger.begin(scope, first.user, owner);
  wrong.load();
  const unrelated = { ...first.head, effectiveParentId: "other" };
  expect(() => wrong.publish(entries, unrelated, current)).toThrow();
  const incomplete = ledger.begin(scope, first.user, owner);
  incomplete.load();
  expect(() => incomplete.publish(Array(1), first.head, current)).toThrow();
  expect(ledger.begin(scope, first.user, owner).load()).toBeNull();
});
