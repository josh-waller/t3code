import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  isSecretReference,
  type AgentChromeSettings,
  type ChromeBrowserKind,
  type ChromeTestConnectionInput,
  type ChromeTestConnectionResult,
  type EnvironmentId,
  type SettingsSecretValue,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ExternalLinkIcon, RefreshCwIcon, XIcon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { cn } from "~/lib/utils";

import { chromeStatusAtom, NO_CHROME_STATUS_ATOM } from "../../state/chrome";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";

const PLAYWRIGHT_EXTENSION_URL =
  "https://chromewebstore.google.com/detail/playwright-mcp-bridge/mmlmfjhmonkocbjadbfplnigmagldckm";

export const CHROME_BROWSER_LABELS: Record<ChromeBrowserKind, string> = {
  chrome: "Chrome",
  msedge: "Edge",
};

const AUTO_PROFILE = "__auto__";

type TokenDraft =
  | { readonly kind: "saved" }
  | { readonly kind: "new"; readonly value: SettingsSecretValue }
  | { readonly kind: "cleared" };

type TestOutcome =
  | { readonly status: "done"; readonly result: ChromeTestConnectionResult }
  | { readonly status: "failed"; readonly error: string };

export function ChromeControlSetupDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly saved: AgentChromeSettings;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const tokenId = useId();
  const canScan = useAtomValue(serverEnvironment.chromeStatus.permissionAtom(props.environmentId));
  const canWrite = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const statusAtom = canScan ? chromeStatusAtom(props.environmentId) : NO_CHROME_STATUS_ATOM;
  const statusResult = useAtomValue(statusAtom);
  const rescan = useAtomRefresh(statusAtom);
  const test = useAtomCommand(serverEnvironment.chromeTestConnection, { reportFailure: false });
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const secretSources = useSecretSources(props.environmentId);

  const [browser, setBrowser] = useState(props.saved.browser);
  const [profileDirectory, setProfileDirectory] = useState(props.saved.profileDirectory);
  const savedToken = props.saved.extensionToken !== "";
  // A saved token arrives redacted; only a replacement or a clear changes it.
  const [token, setToken] = useState<TokenDraft>(
    savedToken ? { kind: "saved" } : { kind: "cleared" },
  );
  const [tokenValid, setTokenValid] = useState(true);
  const [tokenInputKey, setTokenInputKey] = useState(0);
  // After Clear token, emptying a replacement must not bring the saved token back.
  const [savedTokenCleared, setSavedTokenCleared] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testOutcome, setTestOutcome] = useState<TestOutcome | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Emptying the field is not clearing the saved token; Clear token is.
  const emptiedToken = (): TokenDraft =>
    savedToken && !savedTokenCleared ? { kind: "saved" } : { kind: "cleared" };

  const status = statusResult._tag === "Success" ? statusResult.value : null;
  const scanning = canScan && (statusResult._tag === "Initial" || statusResult.waiting);
  const scanError =
    statusResult._tag === "Failure" ? formatEnvironmentQueryError(statusResult.cause, m) : null;
  const profiles = (status?.profiles ?? []).filter((profile) => profile.browser === browser);
  const detected = (kind: ChromeBrowserKind) => status?.detectedBrowsers.includes(kind) ?? false;
  const unsavedReference = token.kind === "new" && isSecretReference(token.value);

  // A test answers for the settings it was asked about: an edit makes an earlier answer stale,
  // but the test still runs, so another waits for it.
  const latestTest = useRef(0);
  const resetTest = () => {
    latestTest.current++;
    setTestOutcome(null);
  };
  const testInput = (): ChromeTestConnectionInput => ({
    browser,
    profileDirectory,
    ...(token.kind === "saved"
      ? { useSavedToken: true }
      : token.kind === "new" && typeof token.value === "string"
        ? { extensionToken: token.value }
        : { extensionToken: "" }),
  });
  const runTest = async () => {
    if (testing) return;
    const run = ++latestTest.current;
    setTesting(true);
    setTestOutcome(null);
    const result = await test({ environmentId: props.environmentId, input: testInput() });
    setTesting(false);
    if (run !== latestTest.current) return;
    setTestOutcome(
      result._tag === "Success"
        ? { status: "done", result: result.value }
        : { status: "failed", error: formatEnvironmentQueryError(result.cause, m) },
    );
  };

  const submit = async () => {
    if (saving || !tokenValid || !canWrite) return;
    setSaving(true);
    setSaveError(null);
    const typed =
      token.kind === "new" && typeof token.value === "string" ? token.value.trim() : undefined;
    const draft: TokenDraft =
      typed === undefined ? token : typed === "" ? emptiedToken() : { kind: "new", value: typed };
    const result = await save({
      environmentId: props.environmentId,
      input: {
        patch: {
          agentChrome: {
            browser,
            profileDirectory,
            ...(draft.kind === "new"
              ? { extensionToken: draft.value }
              : draft.kind === "cleared" && savedToken
                ? { extensionToken: "" }
                : {}),
          },
        },
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      props.onClose();
      return;
    }
    setSaveError(formatEnvironmentQueryError(result.cause, m));
  };

  const profileLabel = (directory: string | null) => {
    if (directory === null) return gt`Auto-detect (the profile with the extension)`;
    const profile = profiles.find((candidate) => candidate.directory === directory);
    return profile ? profile.name : directory;
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) props.onClose();
      }}
    >
      <DialogPopup showCloseButton={!saving}>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Set up signed-in Chrome</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Agents in Full access threads work in their own tab group in the browser you choose
                on this environment's machine, signed in as you. Connecting still gives them
                browser-level access to the signed-in sessions in that profile.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {!canScan ? (
              <Alert variant="warning">
                <AlertDescription>
                  <T>This connection cannot read the browsers on this environment's machine.</T>
                </AlertDescription>
              </Alert>
            ) : scanError !== null ? (
              <Alert variant="error">
                <AlertDescription>{scanError}</AlertDescription>
              </Alert>
            ) : status !== null && !status.supported ? (
              <Alert variant="warning">
                <AlertDescription>
                  <T>
                    Signed-in Chrome control is not available on this server's operating system.
                  </T>
                </AlertDescription>
              </Alert>
            ) : null}

            <section className="space-y-2 text-sm">
              <div className="flex items-center justify-between gap-2">
                <h3 className="font-medium">
                  <T>1. Choose a browser and profile</T>
                </h3>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={!canScan || scanning}
                  onClick={rescan}
                >
                  {scanning ? <Spinner size="xs" /> : <RefreshCwIcon />}
                  {gt({ context: "verb, scan browsers again" })`Refresh`}
                </Button>
              </div>
              <div className="grid gap-2 sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)]">
                <Select
                  value={browser}
                  disabled={saving}
                  onValueChange={(value) => {
                    if (value !== "chrome" && value !== "msedge") return;
                    setBrowser(value);
                    if (
                      profileDirectory !== null &&
                      !(status?.profiles ?? []).some(
                        (profile) =>
                          profile.browser === value && profile.directory === profileDirectory,
                      )
                    ) {
                      setProfileDirectory(null);
                    }
                    resetTest();
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Browser`}>
                    <SelectValue>
                      {(value: ChromeBrowserKind) => CHROME_BROWSER_LABELS[value]}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {(["chrome", "msedge"] as const).map((kind) => (
                      <SelectItem key={kind} value={kind}>
                        <span className="flex items-center gap-2">
                          {CHROME_BROWSER_LABELS[kind]}
                          {status === null ? null : detected(kind) ? (
                            <Badge size="sm" variant="success">
                              <T>Detected</T>
                            </Badge>
                          ) : (
                            <Badge size="sm" variant="outline">
                              <T>Not found</T>
                            </Badge>
                          )}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <Select
                  value={profileDirectory ?? AUTO_PROFILE}
                  disabled={saving}
                  onValueChange={(value) => {
                    if (typeof value !== "string") return;
                    setProfileDirectory(value === AUTO_PROFILE ? null : value);
                    resetTest();
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Browser profile`}>
                    <SelectValue>
                      {(value: string) => profileLabel(value === AUTO_PROFILE ? null : value)}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value={AUTO_PROFILE}>{profileLabel(null)}</SelectItem>
                    {profileDirectory !== null &&
                    !profiles.some((profile) => profile.directory === profileDirectory) ? (
                      <SelectItem value={profileDirectory}>{profileDirectory}</SelectItem>
                    ) : null}
                    {profiles.map((profile) => (
                      <SelectItem key={profile.directory} value={profile.directory}>
                        <span className="flex min-w-0 items-center gap-2">
                          <span className="truncate">{profile.name}</span>
                          {profile.email ? (
                            <span className="truncate text-muted-foreground">{profile.email}</span>
                          ) : null}
                          {profile.hasExtension ? (
                            <Badge size="sm" variant="success">
                              <T>Extension installed</T>
                            </Badge>
                          ) : null}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            </section>

            <section className="space-y-2 text-sm">
              <h3 className="font-medium">
                <T>2. Install the Playwright extension</T>
              </h3>
              <p className="text-xs text-muted-foreground">
                <T>
                  Install Microsoft's Playwright Extension in that profile, then refresh to confirm
                  it is found.
                </T>
              </p>
              <Button
                size="sm"
                variant="outline"
                render={<a href={PLAYWRIGHT_EXTENSION_URL} target="_blank" rel="noreferrer" />}
              >
                <ExternalLinkIcon />
                <T>Open the Chrome Web Store</T>
              </Button>
            </section>

            <section className="space-y-2 text-sm">
              <label htmlFor={tokenId} className="block font-medium">
                <T>3. Extension token (optional)</T>
              </label>
              <div className="flex items-center gap-2">
                <SecretSourceInput
                  key={tokenInputKey}
                  id={tokenId}
                  aria-label={gt`Extension token`}
                  className="min-w-0 flex-1"
                  configured={
                    token.kind === "saved" && typeof props.saved.extensionToken === "string"
                  }
                  value={
                    token.kind === "new"
                      ? token.value
                      : token.kind === "saved" && isSecretReference(props.saved.extensionToken)
                        ? props.saved.extensionToken
                        : ""
                  }
                  sources={secretSources}
                  environmentId={props.environmentId}
                  disabled={saving}
                  placeholder={gt`Optional`}
                  onValidityChange={(valid) => {
                    setTokenValid(valid);
                    resetTest();
                  }}
                  onSecretChange={(secret) => {
                    setToken(secret ? { kind: "new", value: secret } : { kind: "cleared" });
                    if (!secret) setSavedTokenCleared(true);
                    resetTest();
                  }}
                  onChange={(event) => {
                    const value = event.target.value;
                    setToken(value ? { kind: "new", value } : emptiedToken());
                    resetTest();
                  }}
                />
                {token.kind !== "cleared" ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost-destructive"
                    disabled={saving}
                    onClick={() => {
                      setToken({ kind: "cleared" });
                      setSavedTokenCleared(true);
                      setTokenValid(true);
                      setTokenInputKey((key) => key + 1);
                      resetTest();
                    }}
                  >
                    <XIcon />
                    <T>Clear token</T>
                  </Button>
                ) : null}
              </div>
              <p className="text-xs text-muted-foreground">
                <T>
                  Leave it blank to approve each connection in the browser. Paste the token shown in
                  the extension's settings to connect without a prompt; it works only with that
                  profile.
                </T>
              </p>
            </section>

            <div className="flex items-center justify-between gap-3 rounded-lg border border-border/60 px-3 py-2.5">
              <p
                role="status"
                className={cn(
                  "min-w-0 text-xs text-muted-foreground",
                  (testOutcome?.status === "failed" ||
                    (testOutcome?.status === "done" && !testOutcome.result.ok)) &&
                    "text-destructive",
                )}
              >
                {testing
                  ? token.kind === "saved" || token.kind === "new"
                    ? gt`Connecting…`
                    : gt`Connecting… Approve the connection in the browser.`
                  : testOutcome?.status === "failed"
                    ? testOutcome.error
                    : testOutcome?.status === "done"
                      ? testOutcome.result.message
                      : unsavedReference
                        ? gt`Save to test a token from a secret provider.`
                        : gt`Opens a tab in the chosen profile to check the extension, then closes it.`}
              </p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={
                  !canScan ||
                  saving ||
                  !tokenValid ||
                  unsavedReference ||
                  testing ||
                  status?.supported === false
                }
                onClick={() => void runTest()}
              >
                {testing ? <Spinner size="xs" /> : null}
                <T>Test connection</T>
              </Button>
            </div>

            {saveError === null ? null : (
              <p role="alert" className="text-xs text-destructive">
                {saveError}
              </p>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={saving} onClick={props.onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={saving || !tokenValid || !canWrite}>
              {saving ? <Spinner size="xs" /> : null}
              {gt({ context: "verb" })`Save`}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
