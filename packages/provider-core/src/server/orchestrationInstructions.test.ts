import { assert, describe, it } from "@effect/vitest";

import {
  T3_CODE_CHROME_TOOL_INSTRUCTIONS,
  T3_CODE_CHROME_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("T3 device instructions", () => {
  it("reach OpenCode and Cursor only when the session holds device access", () => {
    assert.include(
      t3OrchestrationSystemPrompt(true, true, false),
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
    );
    assert.notInclude(t3OrchestrationSystemPrompt(true, false, false), "## T3 Code devices");
    assert.isUndefined(t3OrchestrationSystemPrompt(false, true, false));

    const firstRun = (hasDeviceTools: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools,
        hasChromeTools: false,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
        chromeInstructionsDelivered: false,
      });
    assert.include(firstRun(true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## T3 Code devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: true,
        hasChromeTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
        chromeInstructionsDelivered: false,
      });
    assert.include(laterRun(false), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(laterRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(laterRun(true), "Check the login screen.");

    // A provider's own guidance reaches a conversation that already had the rest.
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasChromeTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        chromeInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasChromeTools: false,
    } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "## T3 Code devices");
    const withProxy = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });
});

describe("T3 Chrome instructions", () => {
  it("reach a provider only when the session holds Chrome access", () => {
    assert.include(
      t3OrchestrationSystemPrompt(true, false, true),
      T3_CODE_CHROME_TOOL_INSTRUCTIONS,
    );
    assert.equal(
      t3OrchestrationSystemPrompt(true, false, false),
      T3_CODE_ORCHESTRATION_INSTRUCTIONS,
    );
    assert.isUndefined(t3OrchestrationSystemPrompt(false, false, true));

    const run = (input: {
      readonly hasChromeTools: boolean;
      readonly orchestrationDelivered: boolean;
      readonly chromeInstructionsDelivered: boolean;
    }) =>
      t3OrchestrationPrompt({
        prompt: "Check my inbox.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        deviceInstructionsDelivered: false,
        ...input,
      });
    const first = { orchestrationDelivered: false, chromeInstructionsDelivered: false };
    assert.include(run({ ...first, hasChromeTools: true }), T3_CODE_CHROME_TOOL_INSTRUCTIONS);
    assert.notInclude(run({ ...first, hasChromeTools: false }), "## Your Chrome");

    // Turned on mid-thread, it reaches a conversation that already had the rest.
    const later = { hasChromeTools: true, orchestrationDelivered: true };
    const turnedOn = run({ ...later, chromeInstructionsDelivered: false });
    assert.include(turnedOn, T3_CODE_CHROME_TOOL_INSTRUCTIONS);
    assert.notInclude(turnedOn, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(run({ ...later, chromeInstructionsDelivered: true }), "Check my inbox.");
  });

  it("reach ACP agents again when Chrome access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasChromeTools: false,
    } as const;
    assert.include(
      t3AcpPromptWithInstructions({
        prompt: "Check my inbox.",
        state: { ...state, hasChromeTools: true },
        previousState: state,
      }),
      T3_CODE_CHROME_TOOL_INSTRUCTIONS,
    );
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "## Your Chrome");
    assert.include(
      t3AcpPromptWithInstructions({
        prompt: "Hi.",
        state: { ...state, toolExposure: "deferred-proxy" },
      }),
      "`chrome_*`",
    );
    assert.include(
      T3_CODE_CHROME_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
      "select:mcp__t3-code__chrome_js,mcp__t3-code__chrome_reset",
    );
    assert.notInclude(T3_CODE_CHROME_TOOL_INSTRUCTIONS, "ToolSearch");
  });
});
