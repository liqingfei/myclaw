import {
  getPluginRegistryGatewayOwner,
  isPluginRegistryGatewayViewOf,
} from "../../plugins/registry-lifecycle.js";
import type { PluginRegistry, PluginRegistryGatewayOwner } from "../../plugins/registry-types.js";
import { getPluginRegistryForContext } from "../../plugins/runtime.js";
import { installQoderExecution, type QoderExecutionSupervisor } from "./qoder-execution.js";
import type { AgentHarness } from "./types.js";

type Installed = { harness: AgentHarness; published: PluginRegistry; retire(): void };
type Service = { reserve: QoderExecutionSupervisor; installed?: Installed };
const services = new WeakMap<PluginRegistryGatewayOwner, Service>();

// The service belongs to the embedded Gateway. The plugin registry can change
// between startup, agents.create and the user's first message.
export function installQoderGateway(registry: PluginRegistry, reserve: QoderExecutionSupervisor) {
  const owner = getPluginRegistryGatewayOwner(registry);
  if (!owner || owner.current() !== registry || services.has(owner)) {
    throw new Error("Qoder Gateway owner unavailable");
  }
  const service: Service = { reserve };
  services.set(owner, service);
  return () => {
    if (services.get(owner) === service) {
      services.delete(owner);
      service.installed?.retire();
      service.installed = undefined;
    }
  };
}

export function bindQoderGatewayAttempt(harness: AgentHarness) {
  const view = getPluginRegistryForContext();
  const owner = view && getPluginRegistryGatewayOwner(view);
  const service = owner && services.get(owner);
  if (!view || !owner || !service) {
    return;
  }
  const published = owner.current();
  if (!published) {
    throw new Error("Qoder Gateway closed");
  }
  const assertLive = () => {
    const current = getPluginRegistryForContext();
    if (!current || owner.current() !== published ||
        services.get(owner) !== service || !isPluginRegistryGatewayViewOf(current, published) ||
        !published.agentHarnesses.some(entry =>
          entry.harness === harness && entry.pluginId === "qoderharness")) {
      throw new Error("Qoder Gateway registration changed");
    }
  };
  assertLive();
  const installed = service.installed;
  if (installed?.published === published && installed.harness === harness) {
    return;
  }
  installed?.retire();
  service.installed = undefined;
  const retire = installQoderExecution(service.reserve, assertLive);
  service.installed = { harness, published, retire };
}
