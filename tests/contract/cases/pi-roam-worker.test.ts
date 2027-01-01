// The variable that the Pi Roam plugin sets in a session's worker, with the real source and stubs of Pi
// Roam's modules.
import { createRequire, registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

import { afterEach, expect, it, vi } from "vitest";

const SESSION = "01900000-0000-7000-8000-0000000000d1";
const STUB = `data:text/javascript,${encodeURIComponent(`
export const WorkerRuntime = "runtime";
export const HarnessPlugins = "plugins";
export const ToolTask = "tool";
export const contribute = (host, _id, body) => body(host);
export const defineFacet = (facet) => facet;
export const defineExtension = (extension) => extension;
export const plugin = () => ({ id: (name) => name, remote: () => "session-worker" });
export const method = () => {}, bool = method, obj = method, str = method, unknown = method;
export const Session = method, SessionId = method, SessionRequests = method;
export const SessionHarness = method, until = method;
export const allow = method, constant = method, deny = method;
export const defineTask = (task) => task, normalizeContext = method;
export const hook = (_task, handlers) => handlers;
`)}`;

interface Extension {
  readonly hooks: readonly {
    beforeTool(call: object): Promise<{ arguments: { command: string } } | undefined>;
  }[];
}

afterEach(() => void vi.unstubAllEnvs());

it("gives every program of the worker its session, and each command of the bash tool", async () => {
  vi.stubEnv("PI_ROAM_SESSION_ID", undefined);
  const hooks = registerHooks({
    resolve: (specifier, context, nextResolve) =>
      specifier.startsWith("@earendil-works/pi-roam/")
        ? { shortCircuit: true, url: STUB }
        : nextResolve(specifier, context),
  });
  const added: Extension[] = [];
  try {
    const path = fileURLToPath(new URL("../../../extensions/pi-roam/worker.ts", import.meta.url));
    const { default: facet } = createRequire(import.meta.url)(path) as {
      default: (host: object) => void;
    };
    facet({
      contribute: (_registry: string, extensions: Extension[]) => added.push(...extensions),
      registry: () => ({ value: { session: SESSION } }),
      serve: () => {},
    });
  } finally {
    hooks.deregister();
  }
  expect(process.env.PI_ROAM_SESSION_ID).toBe(SESSION);
  const call = { arguments: { command: "true" }, name: "bash" };
  expect((await added[0]!.hooks[0]!.beforeTool(call))!.arguments.command).toBe(
    `export PI_ROAM_SESSION_ID=${SESSION}\ntrue`,
  );
});
