import {
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadShell,
  type ProviderDriverKind,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ChromeControl from "../../../chrome/ChromeControl.ts";
import type { ChromeTabGroupColor } from "../../../chrome/ChromeWorkerProtocol.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import {
  CHROME_JS_DEFAULT_TIMEOUT_MS,
  CHROME_JS_MAX_TIMEOUT_MS,
  ChromeJsToolkit,
  ChromeResetToolkit,
} from "./tools.ts";

const MIN_TIMEOUT_MS = 1_000;
const MAX_TAB_GROUP_TITLE_CHARS = 24;

// So a glance at the tab strip says which agent drives a group. Other agents get a colour the
// extension picks, one no other session uses.
const TAB_GROUP_COLORS: ReadonlyMap<string, ChromeTabGroupColor> = new Map([
  ["claudeAgent", "orange"],
  ["antigravity", "green"],
  ["codex", "blue"],
  ["cursor", "purple"],
]);

export const chromeTabGroup = (
  thread: Pick<OrchestrationV2ThreadShell, "id" | "title">,
  driver: ProviderDriverKind | undefined,
) => {
  const title = Array.from(thread.title.trim() || thread.id);
  const color = driver === undefined ? undefined : TAB_GROUP_COLORS.get(driver);
  return {
    tabGroupTitle: `T3 · ${
      title.length > MAX_TAB_GROUP_TITLE_CHARS
        ? `${title.slice(0, MAX_TAB_GROUP_TITLE_CHARS).join("").trimEnd()}…`
        : title.join("")
    }`,
    ...(color === undefined ? {} : { tabGroupColor: color }),
  };
};

const requireChromeAccess = McpInvocationContext.requireThreadMcpCapability("chrome").pipe(
  Effect.mapError(
    () =>
      new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          "Chrome control is turned off for this environment. Do not retry. The user can turn it on in Settings; it applies when the agent session next starts, such as in a new thread.",
      }),
  ),
);

export const layerJs = McpToolAccess.toLayer(ChromeJsToolkit, {
  chrome_js: McpToolAccess.controlsHost("drive the user's Chrome", (input, thread) =>
    Effect.gen(function* () {
      yield* requireChromeAccess;
      const chrome = yield* ChromeControl.ChromeControl;
      const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
      const driver = yield* (
        registry.getMetadata === undefined
          ? registry.get(thread.providerInstanceId).pipe(Effect.map((adapter) => adapter.driver))
          : registry
              .getMetadata(thread.providerInstanceId)
              .pipe(Effect.map((metadata) => metadata.driver))
      ).pipe(Effect.orElseSucceed(() => undefined));
      const result = yield* chrome
        .execute({
          threadId: thread.id,
          ...chromeTabGroup(thread, driver),
          code: input.code,
          timeoutMs: Math.min(
            CHROME_JS_MAX_TIMEOUT_MS,
            Math.max(MIN_TIMEOUT_MS, Math.round(input.timeoutMs ?? CHROME_JS_DEFAULT_TIMEOUT_MS)),
          ),
        })
        .pipe(
          // Settings errors name files on the server; the others are written for the agent.
          Effect.mapError((error) =>
            error._tag === "ServerSettingsError"
              ? unavailable()
              : new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: error.message,
                }),
          ),
        );
      return {
        ok: result.ok,
        text: result.text,
        ...(result.error === undefined ? {} : { error: result.error }),
        images: result.images.map((image) => ({
          mimeType: image.mimeType,
          data: image.dataBase64,
        })),
      };
    }),
  ),
});

export const layerReset = McpToolAccess.toLayer(ChromeResetToolkit, {
  chrome_reset: McpToolAccess.actsAsCaller(() =>
    Effect.gen(function* () {
      const scope = yield* requireChromeAccess;
      const chrome = yield* ChromeControl.ChromeControl;
      yield* chrome.reset(scope.thread.threadId);
      return {};
    }),
  ),
});
