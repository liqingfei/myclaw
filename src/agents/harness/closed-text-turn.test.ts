import { expect, it, vi } from "vitest";
import { bindClosedTextTurn, type TextRow } from "./closed-text-turn.js";

const scope = {
  agentId: "alpha",
  sessionKey: "agent:alpha:main",
  sessionId: "s",
  provider: "p",
  modelId: "m",
  runId: "r",
};
const anchorTarget = { ...scope, storePath: "store", generation: "g" };
function assistantAnchor() {
  return {
    ...anchorTarget,
    entryId: "a",
    rawSeq: 2,
    activeMessagePosition: 1,
    effectiveParentId: "u",
  };
}
function fixture() {
  const user = {
    ...anchorTarget,
    entryId: "u",
    logicalTurnId: "logical",
    role: "user" as const,
    rawSeq: 1,
    activeMessagePosition: 0,
    effectiveParentId: null,
  };
  const ctrl = new AbortController();
  const release = vi.fn();
  const carrier = { open: vi.fn(), assertCurrent: vi.fn() };
  const bind = vi.fn(() => ({ signal: ctrl.signal, assertCurrent: vi.fn(), release }));
  const source = vi.fn();
  const append = vi.fn(async (message: TextRow, check: () => void) => {
    check();
    return {
      appended: true,
      message,
      messageId: "a",
      anchor: assistantAnchor(),
    };
  });
  const ports = { admission: () => user, bind, source, carrier, append };
  const { capability: cap, release: close } = bindClosedTextTurn(scope, ports);
  const authorize = () => {
    cap.open("sdk", false);
    return cap.authorize("m", "req");
  };
  return { user, ctrl, release, bind, source, append, ports, cap, close, authorize };
}
it("binds one actual model per query and releases exactly once", async () => {
  const t = fixture();
  expect(() => t.cap.authorize("m", "req")).toThrow();
  await expect(t.cap.commit("text")).rejects.toThrow();
  t.cap.open("sdk", true);
  expect(() => t.cap.open("sdk", true)).toThrow();
  expect(() => t.cap.authorize("other", "req")).toThrow();
  const lease = t.cap.authorize("m", "req");
  expect(() => t.cap.authorize("m", "other")).toThrow();
  expect(t.bind).toHaveBeenCalledOnce();
  const first = t.cap.commit("text");
  await expect(t.cap.commit("text")).rejects.toThrow();
  await expect(first).resolves.toEqual({ appended: true, messageId: "a" });
  expect(t.append).toHaveBeenCalledOnce();
  expect(t.append.mock.calls[0]?.[0]).toMatchObject({
    role: "assistant",
    provider: "p",
    model: "m",
    idempotencyKey: "harness-text:logical",
  });
  lease.release();
  t.close();
  expect(t.release).toHaveBeenCalledOnce();
  expect(() => lease.assertCurrent()).toThrow();
});
it.each([
  "entryId",
  "logicalTurnId",
  "agentId",
  "sessionKey",
  "sessionId",
  "storePath",
  "generation",
] as const)("rejects a changed user %s before persistence", async (key) => {
  const t = fixture();
  t.authorize();
  t.user[key] = "other";
  await expect(t.cap.commit("text")).rejects.toThrow();
  expect(t.append).not.toHaveBeenCalled();
  t.close();
});
it("rejects another user row at the same chat key before acquiring a lease", () => {
  const t = fixture();
  t.user.rawSeq++;
  expect(t.authorize).toThrow();
  expect(t.bind).not.toHaveBeenCalled();
  t.close();
});
it.each(["before", "preparation", "receipt"])("observes revocation at %s", async (point) => {
  const t = fixture();
  const lease = t.authorize();
  if (point === "before") {
    t.ctrl.abort();
  }
  t.append.mockImplementation(async (message, check) => {
    if (point === "preparation") {
      t.ctrl.abort();
    }
    check();
    t.ctrl.abort();
    return {
      appended: true,
      message,
      messageId: "a",
      anchor: assistantAnchor(),
    };
  });
  await expect(t.cap.commit("text")).rejects.toThrow();
  expect(lease.signal.aborted).toBe(true);
  t.close();
  expect(t.release).toHaveBeenCalledOnce();
});
it.each([
  "messageId",
  "sessionId",
  "agentId",
  "sessionKey",
  "storePath",
  "generation",
  "rawSeq",
  "model",
  "provider",
  "text",
] as const)("rejects conflicting host receipt %s", async (key) => {
  const t = fixture();
  t.authorize();
  t.append.mockImplementation(async (message) => {
    const anchor = assistantAnchor();
    if (
      key === "sessionId" ||
      key === "agentId" ||
      key === "sessionKey" ||
      key === "storePath" ||
      key === "generation"
    ) {
      anchor[key] = "other";
    }
    if (key === "rawSeq") {
      anchor.rawSeq = t.user.rawSeq;
    }
    if (key === "model" || key === "provider") {
      message[key] = "other";
    }
    if (key === "text") {
      message.content[0].text = "other";
    }
    return { appended: false, message, messageId: key === "messageId" ? "other" : "a", anchor };
  });
  await expect(t.cap.commit("text")).rejects.toThrow();
  await expect(t.cap.commit("text")).rejects.toThrow();
  expect(t.append).toHaveBeenCalledOnce();
  t.close();
});
it("denies stale host and carrier without binding", () => {
  for (const side of ["source", "carrier"]) {
    const t = fixture();
    const check = side === "source" ? t.source : t.ports.carrier.assertCurrent;
    check.mockImplementation(() => {
      throw new Error("stale");
    });
    expect(t.authorize).toThrow();
    expect(t.bind).not.toHaveBeenCalled();
    t.close();
  }
});
