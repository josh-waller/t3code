import {
  EnvironmentId,
  SecretProviderId,
  type AgentChromeSettings,
  type ChromeTestConnectionInput,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";

const { state, test, save } = vi.hoisted(() => ({
  state: {
    status: {
      supported: true,
      enabled: true,
      browser: "chrome" as const,
      profileDirectory: null,
      hasToken: false,
      detectedBrowsers: ["chrome" as const],
      profiles: [],
      activeWorkers: 0,
    },
  },
  test: vi.fn<(request: { readonly input: ChromeTestConnectionInput }) => Promise<unknown>>(),
  save: vi.fn(async (_request: unknown) => ({ _tag: "Success" as const, value: undefined })),
}));

vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: ((atom: unknown) =>
    atom === "chrome-status"
      ? { _tag: "Success", value: state.status, waiting: false }
      : true) as never,
  useAtomRefresh: (() => () => {}) as never,
}));
vi.mock(import("../../state/chrome"), async (original) => ({
  ...(await original()),
  chromeStatusAtom: (() => "chrome-status") as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      chromeStatus: { permissionAtom: () => "permission" },
      chromeTestConnection: "test",
      updateSettings: "save",
    } as unknown as typeof actual.serverEnvironment,
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) =>
    command === "test" ? test : command === "save" ? save : vi.fn()) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => true) as never,
}));
vi.mock(import("./SecretSourceInput"), async (original) => ({
  ...(await original()),
  useSecretSources: (() => []) as never,
}));

import { ChromeControlSetupDialog } from "./ChromeControlSetupDialog";

const environmentId = EnvironmentId.make("env");

const renderDialog = (saved: Partial<AgentChromeSettings> = {}) =>
  render(
    <ChromeControlSetupDialog
      environmentId={environmentId}
      saved={{
        enabled: true,
        browser: "chrome",
        profileDirectory: null,
        extensionToken: "",
        ...saved,
      }}
      onClose={() => {}}
    />,
  );

const dialog = () => page.getByRole("dialog");
const testButton = () => dialog().getByRole("button", { name: /Test connection/ });
const tokenInput = () => dialog().getByRole("textbox", { name: "Extension token" });

it("runs one connection test at a time, even when the form changes under it", async () => {
  const first = Promise.withResolvers<unknown>();
  test.mockReset();
  test.mockImplementationOnce(() => first.promise);
  test.mockResolvedValue({
    _tag: "Success",
    value: { ok: true, browser: "chrome", profileDirectory: "Default", message: "Connected." },
  });
  await using _screen = await renderDialog();

  await testButton().click();
  await userEvent.type(tokenInput(), "typed-token");
  await expect.element(testButton()).toBeDisabled();

  first.resolve({
    _tag: "Success",
    value: { ok: false, browser: "chrome", profileDirectory: "Default", message: "Stale." },
  });
  await expect.element(testButton()).toBeEnabled();
  await expect.element(dialog().getByText("Stale.")).not.toBeInTheDocument();

  await testButton().click();
  await expect.element(dialog().getByText("Connected.")).toBeVisible();
  expect(test.mock.calls.map(([request]) => request.input.extensionToken)).toEqual([
    "",
    "typed-token",
  ]);
});

it("keeps a cleared token cleared after a replacement is typed and deleted", async () => {
  save.mockClear();
  await using _screen = await renderDialog({ extensionToken: "saved-token" });

  await dialog().getByRole("button", { name: "Clear token" }).click();
  await userEvent.type(tokenInput(), "x");
  await userEvent.clear(tokenInput());
  await userEvent.keyboard("{Enter}");

  expect(save).toHaveBeenCalledTimes(1);
  expect(save.mock.calls[0]?.[0]).toMatchObject({
    input: { patch: { agentChrome: { extensionToken: "" } } },
  });
});

it("keeps a cleared secret reference cleared after a replacement is typed and deleted", async () => {
  save.mockClear();
  await using _screen = await renderDialog({
    extensionToken: { provider: SecretProviderId.make("vault"), reference: "op://vault/token" },
  });

  await userEvent.clear(dialog().getByRole("textbox", { name: "Extension token reference" }));
  await userEvent.tab();
  await userEvent.type(tokenInput(), "x");
  await userEvent.clear(tokenInput());
  await userEvent.keyboard("{Enter}");

  expect(save).toHaveBeenCalledTimes(1);
  expect(save.mock.calls[0]?.[0]).toMatchObject({
    input: { patch: { agentChrome: { extensionToken: "" } } },
  });
});

it("saves a typed token trimmed, and one of only spaces as no token", async () => {
  save.mockClear();
  {
    await using _screen = await renderDialog();
    await userEvent.type(tokenInput(), "  typed-token ");
    await userEvent.keyboard("{Enter}");
  }
  {
    await using _screen = await renderDialog({ extensionToken: "saved-token" });
    await dialog().getByRole("button", { name: "Clear token" }).click();
    await userEvent.type(tokenInput(), "   ");
    await userEvent.keyboard("{Enter}");
  }

  expect(save.mock.calls.map(([request]) => request)).toMatchObject([
    { input: { patch: { agentChrome: { extensionToken: "typed-token" } } } },
    { input: { patch: { agentChrome: { extensionToken: "" } } } },
  ]);
});
