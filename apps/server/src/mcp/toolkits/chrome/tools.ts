import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ChromeControl from "../../../chrome/ChromeControl.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ChromeControl.ChromeControl,
];

export const CHROME_JS_DEFAULT_TIMEOUT_MS = 30_000;
export const CHROME_JS_MAX_TIMEOUT_MS = 300_000;

// Every thread with Chrome control pays for these descriptions; `chrome.help()` holds the API.
export const ChromeJsTool = Tool.make("chrome_js", {
  description:
    "Run JavaScript in the user's signed-in Chrome, in a tab group this thread owns. Variables persist between calls. `chrome.help()` lists the helpers; `chrome.screenshot()` returns an image. `timeoutMs` defaults to 30000.",
  parameters: Schema.Struct({
    code: Schema.String,
    timeoutMs: Schema.optional(Schema.Number),
  }),
  success: Schema.Struct({
    ok: Schema.Boolean,
    text: Schema.String,
    error: Schema.optional(Schema.String),
    images: Schema.Array(
      Schema.Struct({
        mimeType: Schema.Literals(["image/png", "image/jpeg"]),
        data: Schema.String,
      }),
    ),
  }),
  failure: OrchestratorMcpFailure,
  dependencies: [...dependencies, ProviderAdapterRegistry.ProviderAdapterRegistryV2],
})
  .annotate(Tool.Title, "Run JavaScript in Chrome")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutChrome);

const ChromeResetTool = Tool.make("chrome_reset", {
  description: "Close this thread's Chrome tabs and end its `chrome_js` session.",
  success: Schema.Record(Schema.String, Schema.Never),
  failure: OrchestratorMcpFailure,
  dependencies,
})
  .annotate(Tool.Title, "Reset Chrome session")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutChrome);

export const ChromeJsToolkit = Toolkit.make(ChromeJsTool);

export const ChromeResetToolkit = Toolkit.make(ChromeResetTool);
