import { expect, it, vi } from "vitest";
import { bindPluginRegistryGatewayOwner } from "../../plugins/registry-lifecycle.js";
import type { PluginRegistry } from "../../plugins/registry-types.js";
import { bindQoderGatewayAttempt, installQoderGateway } from "./qoder-gateway.js";
import type { AgentHarness } from "./types.js";

const state = vi.hoisted(() => ({
  view: undefined as PluginRegistry | undefined,
  install: vi.fn((_service: unknown, _check: () => void) => vi.fn()),
}));
vi.mock("../../plugins/runtime.js", () => ({ getPluginRegistryForContext: () => state.view }));
vi.mock("./qoder-execution.js", () => ({ installQoderExecution: state.install }));

it("binds only the published Gateway harness and retires it on replacement and shutdown", () => {
  const harness = { id: "qoderharness" } as AgentHarness;
  const registry = (selected: AgentHarness) =>
    ({ channels: [], agentHarnesses: [{ pluginId: "qoderharness", harness: selected }] }) as unknown as PluginRegistry;
  let active = registry(harness);
  const owner = { current: () => active };
  bindPluginRegistryGatewayOwner(active, owner);
  state.view = active;
  const close = installQoderGateway(active, vi.fn());
  try {
    bindQoderGatewayAttempt(harness);
    bindQoderGatewayAttempt(harness);
    expect(state.install).toHaveBeenCalledOnce();
    const check = state.install.mock.calls[0]![1];
    check();
    const next = { ...harness };
    active = registry(next);
    bindPluginRegistryGatewayOwner(active, owner);
    expect(check).toThrow("registration changed");
    expect(() => bindQoderGatewayAttempt(harness)).toThrow("registration changed");
    state.view = active;
    expect(() => bindQoderGatewayAttempt(harness)).toThrow("registration changed");
    bindQoderGatewayAttempt(next);
    expect(state.install.mock.results[0]!.value).toHaveBeenCalledOnce();
    expect(state.install).toHaveBeenCalledTimes(2);
  } finally {
    close();
    state.view = undefined;
  }
  expect(state.install.mock.results[1]!.value).toHaveBeenCalledOnce();
});
