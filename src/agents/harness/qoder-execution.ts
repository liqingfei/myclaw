import type { TranscriptEntryAnchor, TranscriptTurnAdmission } from "../../config/sessions/transcript-entry-anchor.js";
import { attachClosedTextCarrier } from "./closed-text-dispatch.js";
import type { ClosedCarrier, ClosedSession, TextScope } from "./closed-text-turn.js";
import { getRegisteredAgentHarness } from "./registry.js";

const owner = "qoderharness";
type Binding = Readonly<{
  accountId: string;
  epoch: number;
  modelId: string;
  projectKey: string;
  workerSession: string;
  head: TranscriptEntryAnchor;
}>;

// Only a trusted host supervisor may supply this service. reserve must serialize
// the session, enforce the input lease before load, and compare the Worker
// mirror with its own observations before atomically publishing a new binding.
type Reservation = Readonly<{
  inputAuthority: NonNullable<ClosedCarrier["inputAuthority"]>;
  previous?: Binding;
  sessionStore: ClosedSession;
  assertCurrent(): void;
  release(): void;
}>;

export type QoderExecutionSupervisor = (scope: TextScope, user: TranscriptTurnAdmission) => Reservation;

export function installQoderExecution(reserve: QoderExecutionSupervisor, assertLive?: () => void) {
  const registered = getRegisteredAgentHarness(owner);
  if (registered?.ownerPluginId !== owner || registered.harness.id !== owner) {
    throw new Error("Qoder execution owner unavailable");
  }
  const { harness } = registered;
  function current() {
    assertLive?.();
    const live = getRegisteredAgentHarness(owner);
    if (live?.harness !== harness || live.ownerPluginId !== owner) {
      throw new Error("Qoder execution owner retired");
    }
  }
  return attachClosedTextCarrier(harness, owner, (scope, user) => {
    current();
    if (scope.provider !== owner || !/^mode-[a-f0-9]{32}$/.test(scope.modelId) ||
        user.agentId !== scope.agentId || user.sessionKey !== scope.sessionKey ||
        user.sessionId !== scope.sessionId || user.role !== "user") {
      throw new Error("Qoder execution target mismatch");
    }
    const ticket = reserve(scope, user);
    try {
      const { previous, inputAuthority, sessionStore } = ticket;
      const head = previous?.head;
      if (!Object.isFrozen(sessionStore) || !Object.isFrozen(inputAuthority) ||
          sessionStore.resumed !== Boolean(previous) ||
          (previous ? (
            previous.accountId !== inputAuthority.accountId || previous.epoch !== inputAuthority.epoch ||
            previous.modelId !== scope.modelId || previous.projectKey !== sessionStore.projectKey ||
            previous.workerSession !== sessionStore.workerSession ||
            !head || head.storePath !== user.storePath || head.generation !== user.generation ||
            head.agentId !== user.agentId || head.sessionKey !== user.sessionKey ||
            head.sessionId !== user.sessionId || head.entryId !== user.effectiveParentId ||
            head.rawSeq >= user.rawSeq || head.activeMessagePosition + 1 !== user.activeMessagePosition
          ) : user.effectiveParentId !== null || user.activeMessagePosition !== 0)) {
        throw new Error("Qoder session binding mismatch");
      }
      return {
        inputAuthority,
        sessionStore,
        assertCurrent() {
          current();
          ticket.assertCurrent();
        },
        release: () => ticket.release(),
        open() {
          throw new Error("Qoder persistent session required");
        },
      };
    } catch (error) {
      ticket.release();
      throw error;
    }
  });
}
