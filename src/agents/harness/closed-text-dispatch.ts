import type { EmbeddedRunAttemptInternalParams } from "../embedded-agent-runner/run/internal-params.js";
import type { TranscriptTurnAdmission } from "../../config/sessions/transcript-entry-anchor.js";
import { bindClosedTextTurn, type TextScope, type ClosedCarrier } from "./closed-text-turn.js";
import { bindHarnessModelExecution } from "./host-source-authority.js";
import type { AgentHarness, AgentHarnessAttemptParamsV2 } from "./types.js";

// Private host composition point. No plugin registration, manifest, config or
// RPC field is a grant. Without a host-owned carrier the stock check still runs.
type Issuer = (scope: TextScope, admission: TranscriptTurnAdmission) => ClosedCarrier | undefined;
const carriers = new WeakMap<
  AgentHarness,
  { owner: string; issue: Issuer; stop: AbortController }
>();
export function attachClosedTextCarrier(harness: AgentHarness, owner: string, issue: Issuer) {
  if (!owner || carriers.has(harness)) {
    throw new Error("Invalid closed text registration");
  }
  const grant = { owner, issue, stop: new AbortController() };
  carriers.set(harness, grant);
  return () => {
    if (carriers.get(harness) === grant) {
      carriers.delete(harness);
    }
    grant.stop.abort();
  };
}

export function prepareClosedTextDispatch(
  harness: AgentHarness,
  owner: string | undefined,
  params: AgentHarnessAttemptParamsV2,
  internal: EmbeddedRunAttemptInternalParams,
) {
  const grant = carriers.get(harness);
  if (
    !grant ||
    grant.owner !== owner ||
    Reflect.get(harness, "hostTextTurnProtocol") !== "host-text-v1" ||
    params.pluginHarnessToolPolicyRestricted !== true ||
    internal.runtimePluginToolGrant ||
    Reflect.get(internal, "systemAgentTool") ||
    params.permissionMode === "full"
  ) {
    return undefined;
  }
  const {
    sessionKey,
    sessionId,
    agentId,
    runId,
    modelId,
    provider,
    hostCapabilities: host,
  } = params;
  if (
    !agentId ||
    !sessionId ||
    !sessionKey ||
    !runId ||
    !modelId ||
    !provider ||
    !host ||
    params.model?.id !== modelId ||
    params.model.provider !== provider
  ) {
    return undefined;
  }
  const recorder = internal.userTurnTranscriptRecorder;
  const user = recorder?.getAdmissionReceipt();
  if (!recorder || !user) {
    return undefined;
  }
  const scope = Object.freeze({ agentId, sessionKey, sessionId, runId, modelId, provider });
  const active = host.assertActive;
  const source = () => {
    grant.stop.signal.throwIfAborted();
    params.abortSignal?.throwIfAborted();
    internal.abortSignal?.throwIfAborted();
    active.call(host);
    if (
      carriers.get(harness) !== grant ||
      host.assertActive !== active ||
      internal.userTurnTranscriptRecorder !== recorder
    ) {
      throw new Error("Retired host text dispatch");
    }
  };
  source();
  const carrier = grant.issue(scope, Object.freeze({ ...user }));
  if (!carrier) {
    return undefined;
  }
  const { storePath } = user;
  const prepare = () => bindClosedTextTurn(scope, {
    carrier,
    source,
    admission: () => recorder.getAdmissionReceipt(),
    bind: () =>
      bindHarnessModelExecution(internal.admittedRunContext, { provider, model: modelId }, source),
    async append(message, assertCurrent) {
      const { appendSessionTranscriptMessageByIdentityStrict } =
        await import("../../plugin-sdk/session-transcript-runtime.js");
      assertCurrent();
      const saved = await appendSessionTranscriptMessageByIdentityStrict({
        agentId,
        sessionKey,
        sessionId,
        storePath,
        runId,
        config: internal.config,
        updateMode: "none",
        message,
        preparation: { source: assertCurrent },
      });
      if (saved.kind !== "result") {
        throw new Error("Host text append refused");
      }
      return saved.result;
    },
  });
  let turn: ReturnType<typeof prepare>;
  try {
    turn = prepare();
  } catch (error) {
    carrier.release?.();
    throw error;
  }
  return {
    release: turn.release,
    params: {
      ...params,
      abortSignal: AbortSignal.any([
        grant.stop.signal,
        ...(params.abortSignal ? [params.abortSignal] : []),
      ]),
      disableTools: true,
      toolsAllow: [],
      toolExecutionAllow: [],
      hostTextTurn: turn.capability,
    },
  };
}
