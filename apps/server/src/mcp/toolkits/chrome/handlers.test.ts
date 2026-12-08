import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";

import * as ChromeControl from "../../../chrome/ChromeControl.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import { chromeTabGroup } from "./handlers.ts";

const environmentId = EnvironmentId.make("environment-chrome-test");
const threadId = ThreadId.make("thread-chrome-test");
const providerInstanceId = ProviderInstanceId.make("codex");
const threadCaller = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
  thread: Partial<McpInvocationContext.McpThreadCaller> = {},
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "provider-session-chrome-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-chrome-test",
    providerInstanceId,
    ...thread,
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});
const outsideClient: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "client:session",
  thread: undefined,
  client: { sessionId: "session", label: "Claude Code", access: "full-access" },
  capabilities: new Set(["orchestration", "chrome"]),
  issuedAt: 1,
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const screenshot = Buffer.from("not really a png").toString("base64");

/** One Chrome whose calls the test reads back, behind the toolkit as the server mounts it. */
const makeChrome = (
  shell: OrchestrationV2ThreadShell = {
    ...McpToolAccessTestkit.liveThreadShell(threadId),
    title: "Check my inbox",
  },
) => {
  const executed: Array<ChromeControl.ChromeExecuteInput> = [];
  const resets: Array<string> = [];
  const layer = McpHttpServer.layerChromeToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: () => Effect.succeed(shell),
      }),
    ),
    Layer.provide(
      Layer.mock(ChromeControl.ChromeControl)({
        execute: (input) =>
          Effect.sync(() => {
            executed.push(input);
            return {
              ok: true,
              text: "3 unread",
              images: [{ mimeType: "image/png" as const, dataBase64: screenshot }],
            };
          }),
        reset: (id) => Effect.sync(() => void resets.push(id)),
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
        get: (instanceId) =>
          Effect.fail(
            new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
          ),
        getMetadata: (instanceId) =>
          Effect.fail(
            new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
          ),
      }),
    ),
  );
  return { executed, resets, layer };
};

const call = (
  name: "chrome_js" | "chrome_reset",
  scope: McpInvocationContext.McpInvocationScope,
  args: Record<string, unknown> = name === "chrome_js" ? { code: "await inbox.count()" } : {},
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name, arguments: args })),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, client),
  );

it.effect("runs code for a full-access thread and returns its text and screenshots", () => {
  const chrome = makeChrome();
  return Effect.gen(function* () {
    const result = yield* call("chrome_js", threadCaller(["chrome"]));
    expect(result.isError).toBe(false);
    expect(result.content).toEqual([
      { type: "text", text: "3 unread" },
      {
        type: "image",
        data: new Uint8Array(Buffer.from(screenshot, "base64")),
        mimeType: "image/png",
      },
    ]);
    expect(chrome.executed).toEqual([
      {
        threadId,
        tabGroupTitle: "T3 · Check my inbox",
        code: "await inbox.count()",
        timeoutMs: 30_000,
      },
    ]);

    yield* call("chrome_js", threadCaller(["chrome"]), { code: "1", timeoutMs: 9_999_999 });
    expect(chrome.executed[1]?.timeoutMs).toBe(300_000);
  }).pipe(Effect.scoped, Effect.provide(chrome.layer));
});

it.effect.each([
  { runtimeMode: "approval-required" } as const,
  { runtimeMode: "auto-accept-edits" } as const,
  { runtimeMode: "auto" } as const,
  { runtimeMode: "full-access", interactionMode: "plan" } as const,
])("refuses chrome_js for a thread running in %j", (modes) => {
  const chrome = makeChrome(McpToolAccessTestkit.liveThreadShell(threadId, modes));
  return Effect.gen(function* () {
    const result = yield* call("chrome_js", threadCaller(["chrome"]));
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      {
        type: "text",
        text: `Only a full-access thread can drive the user's Chrome. This one runs in ${modes.runtimeMode}/${"interactionMode" in modes ? modes.interactionMode : "default"}. Do not retry: the user can switch the thread to Full access.`,
      },
    ]);
    expect(chrome.executed).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(chrome.layer));
});

const fullAccessShell = McpToolAccessTestkit.liveThreadShell(threadId);
const parentThreadId = ThreadId.make("thread-chrome-parent");

it.effect.each([
  { name: "a subagent credential", scope: threadCaller(["chrome"], { subagent: true }) },
  {
    name: "a subagent thread",
    shell: {
      ...fullAccessShell,
      lineage: {
        rootThreadId: parentThreadId,
        parentThreadId,
        relationshipToParent: "subagent" as const,
      },
    },
  },
  {
    name: "a task delegated from a linked environment",
    shell: {
      ...fullAccessShell,
      delegatedFrom: { environmentId, threadId: parentThreadId, title: "Parent" },
    },
  },
])("refuses chrome_js for $name", ({ scope, shell }) => {
  const chrome = makeChrome(shell);
  return Effect.gen(function* () {
    const result = yield* call("chrome_js", scope ?? threadCaller(["chrome"]));
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      {
        type: "text",
        text: "Only a thread the user runs can drive the user's Chrome. This one is a delegated task or was started through a linked environment. Report what you need to the thread that started it.",
      },
    ]);
    expect(chrome.executed).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(chrome.layer));
});

it.effect("hides the tools from an outside MCP client and a thread without Chrome control", () => {
  const chrome = makeChrome();
  return Effect.gen(function* () {
    for (const name of ["chrome_js", "chrome_reset"] as const) {
      for (const scope of [outsideClient, threadCaller(["orchestration"])]) {
        const hidden = yield* Effect.flip(call(name, scope));
        expect(hidden.message).toBe(`Tool '${name}' not found`);
      }
    }
    expect(chrome.executed).toEqual([]);
    expect(chrome.resets).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(chrome.layer));
});

it.effect("chrome_reset ends the calling thread's session, even below full access", () => {
  const chrome = makeChrome(
    McpToolAccessTestkit.liveThreadShell(threadId, { runtimeMode: "approval-required" }),
  );
  return Effect.gen(function* () {
    const result = yield* call("chrome_reset", threadCaller(["chrome"]));
    expect(result.isError).toBe(false);
    expect(chrome.resets).toEqual([threadId]);
  }).pipe(Effect.scoped, Effect.provide(chrome.layer));
});

it("names the tab group after the thread and colours it by the agent driving it", () => {
  const thread = { id: threadId, title: "  Check my inbox  " };
  const colour = (driver: string) =>
    chromeTabGroup(thread, ProviderDriverKind.make(driver)).tabGroupColor;
  // Any other colour is left to the extension, which refuses grey: it marks ended sessions.
  expect(chromeTabGroup(thread, undefined)).toEqual({ tabGroupTitle: "T3 · Check my inbox" });
  expect(["claudeAgent", "antigravity", "codex", "cursor", "opencode"].map(colour)).toEqual([
    "orange",
    "green",
    "blue",
    "purple",
    undefined,
  ]);
  expect(chromeTabGroup({ id: threadId, title: " " }, undefined).tabGroupTitle).toBe(
    `T3 · ${threadId}`,
  );
  expect(
    chromeTabGroup({ id: threadId, title: "Reconcile the September invoices" }, undefined)
      .tabGroupTitle,
  ).toBe("T3 · Reconcile the September…");
});
