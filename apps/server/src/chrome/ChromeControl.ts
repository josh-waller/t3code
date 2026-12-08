import {
  type AgentChromeSettings,
  ChromeBrowserKind,
  type ChromeControlStatus,
  type ChromeTestConnectionInput,
  type ChromeTestConnectionResult,
  type ServerSettingsError,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  chromeHost,
  chromeUserDataDirectory,
  findChromeExecutable,
  openInBrowser,
  pickChromeProfile,
  readChromeProfiles,
} from "./chromeProfiles.ts";
import * as ChromeWorkerLauncher from "./ChromeWorkerLauncher.ts";
import {
  CHROME_CONNECT_TIMEOUT_MS,
  type ChromeTabGroupColor,
  type ChromeWorkerImage,
  type ChromeWorkerInit,
  type ChromeWorkerRequest,
  type ChromeWorkerResponse,
} from "./ChromeWorkerProtocol.ts";
import { buildExtensionConnectUrl } from "./ExtensionRelay.ts";

/** Each session is a process holding Playwright, so a few threads at once is the ceiling. */
export const MAX_CHROME_SESSIONS = 4;
export const CHROME_IDLE_TIMEOUT = Duration.minutes(10);
const SHUTDOWN_TIMEOUT = Duration.seconds(3);
const REPLY_GRACE_MS = 10_000;
const SUPPORTED_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set(["darwin", "linux", "win32"]);

const BROWSER_NAMES = { chrome: "Google Chrome", msedge: "Microsoft Edge" } as const;

export class ChromeControlUnavailableError extends Schema.TaggedError<ChromeControlUnavailableError>()(
  "ChromeControlUnavailableError",
  {
    reason: Schema.Literals([
      "disabled",
      "unsupported-platform",
      "browser-not-found",
      "extension-not-found",
      "too-many-sessions",
      "token-unreadable",
    ]),
    browser: ChromeBrowserKind,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const browser = BROWSER_NAMES[this.browser];
    switch (this.reason) {
      case "disabled":
        return "Chrome control is turned off in Settings.";
      case "unsupported-platform":
        return "Chrome control is not supported on this server's operating system.";
      case "browser-not-found":
        return `${browser} was not found on the server's machine.`;
      case "extension-not-found":
        return `No ${browser} profile has the Playwright extension installed. Install it, or choose a profile in Settings.`;
      case "too-many-sessions":
        return `${MAX_CHROME_SESSIONS} threads are already driving Chrome. Reset one of them, then try again.`;
      case "token-unreadable":
        return "Could not read the saved Playwright extension token.";
    }
  }
}

export class ChromeWorkerFailedError extends Schema.TaggedError<ChromeWorkerFailedError>()(
  "ChromeWorkerFailedError",
  { reason: Schema.Literals(["exited", "timeout"]) },
) {
  override get message(): string {
    return this.reason === "timeout"
      ? "Chrome control did not answer in time, so its session was ended. Variables from earlier calls are gone."
      : "The Chrome control session ended unexpectedly. Variables from earlier calls are gone.";
  }
}

export interface ChromeExecuteInput {
  readonly threadId: string;
  /** Names and colours the tab group when this call starts the thread's session. */
  readonly tabGroupTitle: string;
  /** Absent lets the extension pick a colour no other session uses. */
  readonly tabGroupColor?: ChromeTabGroupColor | undefined;
  readonly code: string;
  readonly timeoutMs: number;
}

export interface ChromeExecuteResult {
  /** False when the code threw, timed out, or Chrome could not be reached; `error` says which. */
  readonly ok: boolean;
  readonly text: string;
  readonly images: ReadonlyArray<ChromeWorkerImage>;
  readonly error?: string;
}

export class ChromeControl extends Context.Service<
  ChromeControl,
  {
    readonly status: () => Effect.Effect<ChromeControlStatus, ServerSettingsError>;
    /** Never fails for a browser reason: the result says what went wrong. */
    readonly testConnection: (
      input: ChromeTestConnectionInput,
    ) => Effect.Effect<ChromeTestConnectionResult, ServerSettingsError>;
    /** Runs code in the thread's REPL, starting its session on first use. */
    readonly execute: (
      input: ChromeExecuteInput,
    ) => Effect.Effect<
      ChromeExecuteResult,
      | ChromeControlUnavailableError
      | ChromeWorkerFailedError
      | ChromeWorkerLauncher.ChromeWorkerSpawnError
      | ServerSettingsError
    >;
    /**
     * Ends the thread's session: its tabs close and its worker exits. Also the cleanup for a
     * thread that closed. Only the worker is ever killed, never the browser.
     */
    readonly reset: (threadId: string) => Effect.Effect<void>;
  }
>()("t3/chrome/ChromeControl") {}

interface Worker {
  readonly scope: Scope.Closeable;
  readonly process: ChromeWorkerLauncher.ChromeWorkerProcess;
  readonly pending: Map<number, Deferred.Deferred<ChromeWorkerResponse, ChromeWorkerFailedError>>;
  /** One call at a time: the REPL has a single active page. */
  readonly turn: Semaphore.Semaphore;
  /** The settings the session started with; a change to them ends it. */
  readonly target: string;
  readonly tokenMode: boolean;
  connected: boolean;
  lastId: number;
  exited: boolean;
  idle: Fiber.Fiber<void> | undefined;
}

type ChromeTarget = Pick<AgentChromeSettings, "browser" | "profileDirectory">;

const agentChromeKey = (chrome: AgentChromeSettings) =>
  JSON.stringify([chrome.enabled, chrome.browser, chrome.profileDirectory, chrome.extensionToken]);

const isLoopbackExtensionEndpoint = (endpoint: string) => {
  try {
    const url = new URL(endpoint);
    return (
      url.protocol === "ws:" &&
      url.hostname === "127.0.0.1" &&
      url.port !== "" &&
      url.pathname.startsWith("/extension/") &&
      url.search === "" &&
      url.hash === ""
    );
  } catch {
    return false;
  }
};

export interface ChromeControlOptions {
  readonly openBrowser?: typeof openInBrowser;
}

const make = Effect.fn("ChromeControl.make")(function* (options: ChromeControlOptions = {}) {
  const settings = yield* ServerSettings.ServerSettingsService;
  const resolver = yield* SecretResolver.SecretResolver;
  const launcher = yield* ChromeWorkerLauncher.ChromeWorkerLauncher;
  const host = yield* chromeHost;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const serviceScope = yield* Effect.scope;
  const openBrowser = options.openBrowser ?? openInBrowser;
  const startLock = yield* Semaphore.make(1);
  const testLock = yield* Semaphore.make(1);
  const workers = new Map<string, Worker>();
  let settingsRevision = 0;
  let lastChromeKey = yield* settings.getSettings.pipe(
    Effect.map((value) => agentChromeKey(value.agentChrome)),
    Effect.orElseSucceed(() => undefined),
  );

  // Untraced helpers: each runs inside a traced service operation.
  const discover = Effect.fnUntraced(function* (browser: ChromeBrowserKind) {
    const executablePath = yield* findChromeExecutable(browser);
    const directory = chromeUserDataDirectory(browser, host);
    const found =
      executablePath === undefined || directory === undefined
        ? { profiles: [], lastUsed: undefined }
        : yield* readChromeProfiles(browser, directory);
    return { browser, executablePath, ...found };
  }, Effect.provide(services));

  const resolveTarget = Effect.fnUntraced(function* (chrome: ChromeTarget) {
    const { browser } = chrome;
    if (!SUPPORTED_PLATFORMS.has(host.platform)) {
      return yield* new ChromeControlUnavailableError({ reason: "unsupported-platform", browser });
    }
    const { executablePath, profiles, lastUsed } = yield* discover(browser);
    if (executablePath === undefined) {
      return yield* new ChromeControlUnavailableError({ reason: "browser-not-found", browser });
    }
    const profileDirectory = pickChromeProfile(profiles, lastUsed, chrome.profileDirectory);
    if (profileDirectory === undefined) {
      return yield* new ChromeControlUnavailableError({ reason: "extension-not-found", browser });
    }
    return { executablePath, profileDirectory };
  });

  const startWorker = Effect.fnUntraced(function* (
    init: Omit<ChromeWorkerInit, "type">,
    launchTarget: {
      readonly browser: ChromeBrowserKind;
      readonly executablePath: string;
      readonly profileDirectory: string;
      readonly extensionToken: string;
    },
    target: string,
  ) {
    const scope = yield* Scope.make();
    const process = yield* launcher.launch.pipe(
      Scope.provide(scope),
      Effect.onError(() => Scope.close(scope, Exit.void)),
    );
    const worker: Worker = {
      scope,
      process,
      pending: new Map(),
      turn: yield* Semaphore.make(1),
      target,
      tokenMode: init.tokenMode,
      connected: false,
      lastId: 0,
      exited: false,
      idle: undefined,
    };
    yield* process.messages.pipe(
      Stream.runForEach((message) => {
        if ("type" in message) {
          if (!isLoopbackExtensionEndpoint(message.extensionEndpoint)) {
            return Effect.void;
          }
          const url = buildExtensionConnectUrl({
            extensionEndpoint: message.extensionEndpoint,
            clientName: "T3 Code",
            tabGroupTitle: message.tabGroupTitle,
            tabGroupColor: message.tabGroupColor,
            token: launchTarget.extensionToken,
          });
          return Effect.tryPromise({
            try: () =>
              openBrowser({
                executable: launchTarget.executablePath,
                profileDirectory: launchTarget.profileDirectory,
                url,
              }),
            catch: (error) => (error instanceof Error ? error.name : String(error)),
          }).pipe(
            Effect.catch((error) =>
              Effect.gen(function* () {
                yield* Effect.logWarning("Could not open browser for Chrome control.", { error });
                yield* Effect.forEach(
                  [...worker.pending.entries()],
                  ([id, reply]) =>
                    Deferred.succeed(reply, {
                      id,
                      ok: false,
                      error: `Could not open ${BROWSER_NAMES[launchTarget.browser]}.`,
                      sessionEnded: true,
                    }),
                  { discard: true },
                );
              }),
            ),
          );
        }
        const reply = worker.pending.get(message.id);
        return reply === undefined ? Effect.void : Deferred.succeed(reply, message);
      }),
      Effect.ensuring(
        Effect.suspend(() => {
          worker.exited = true;
          return Effect.forEach(
            [...worker.pending.values()],
            (reply) => Deferred.fail(reply, new ChromeWorkerFailedError({ reason: "exited" })),
            { discard: true },
          );
        }),
      ),
      Effect.forkIn(scope),
    );
    yield* process.send({ type: "init", ...init });
    return worker;
  });

  const request = Effect.fnUntraced(function* (
    worker: Worker,
    build: (id: number) => ChromeWorkerRequest,
    timeoutMs: number,
  ) {
    if (worker.exited) return yield* new ChromeWorkerFailedError({ reason: "exited" });
    const id = ++worker.lastId;
    const reply = yield* Deferred.make<ChromeWorkerResponse, ChromeWorkerFailedError>();
    worker.pending.set(id, reply);
    yield* worker.process.send(build(id));
    return yield* Deferred.await(reply).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs + REPLY_GRACE_MS),
        orElse: () => Effect.fail(new ChromeWorkerFailedError({ reason: "timeout" })),
      }),
      Effect.ensuring(Effect.sync(() => worker.pending.delete(id))),
    );
  });

  /** Asks the worker to close its tabs and exit, then kills whatever is left of it. */
  const stopWorker = (worker: Worker) =>
    worker.process
      .send({ type: "shutdown" })
      .pipe(
        Effect.andThen(worker.process.exited),
        Effect.timeoutOption(SHUTDOWN_TIMEOUT),
        Effect.andThen(Scope.close(worker.scope, Exit.void)),
      );

  const release = (threadId: string, worker: Worker) =>
    Effect.suspend(() => {
      if (workers.get(threadId) === worker) workers.delete(threadId);
      return stopWorker(worker);
    });

  const cancelIdle = (worker: Worker) =>
    Effect.suspend(() => {
      const idle = worker.idle;
      worker.idle = undefined;
      return idle === undefined ? Effect.void : Fiber.interrupt(idle);
    });

  const startIdle = Effect.fnUntraced(function* (threadId: string, worker: Worker) {
    yield* cancelIdle(worker);
    if (workers.get(threadId) !== worker) return;
    worker.idle = yield* Effect.sleep(CHROME_IDLE_TIMEOUT).pipe(
      // A call that cancels the timer mid-release must not leave a worker half stopped.
      Effect.andThen(Effect.uninterruptible(release(threadId, worker))),
      Effect.forkIn(serviceScope),
    );
  });

  const reset = Effect.fn("ChromeControl.reset")(function* (threadId: string) {
    const worker = workers.get(threadId);
    if (worker === undefined) return;
    yield* cancelIdle(worker);
    yield* release(threadId, worker);
  });

  const savedToken = (chrome: AgentChromeSettings) =>
    requireSettingsSecret(resolver, chrome.extensionToken).pipe(
      Effect.mapError(
        (cause) =>
          new ChromeControlUnavailableError({
            reason: "token-unreadable",
            browser: chrome.browser,
            cause,
          }),
      ),
    );

  const acquire = Effect.fnUntraced(function* (input: ChromeExecuteInput) {
    const chrome = (yield* settings.getSettings).agentChrome;
    const key = agentChromeKey(chrome);
    const existing = workers.get(input.threadId);
    if (existing !== undefined) {
      if (!chrome.enabled) {
        yield* release(input.threadId, existing);
        return yield* new ChromeControlUnavailableError({
          reason: "disabled",
          browser: chrome.browser,
        });
      }
      if (existing.target === key) return existing;
      yield* release(input.threadId, existing);
    }
    const { browser } = chrome;
    if (!chrome.enabled) {
      return yield* new ChromeControlUnavailableError({ reason: "disabled", browser });
    }
    if (workers.size >= MAX_CHROME_SESSIONS) {
      return yield* new ChromeControlUnavailableError({ reason: "too-many-sessions", browser });
    }
    const rev = settingsRevision;
    const target = yield* resolveTarget(chrome);
    const extensionToken = yield* savedToken(chrome);
    const worker = yield* startWorker(
      {
        tokenMode: extensionToken !== "",
        tabGroupTitle: input.tabGroupTitle,
        ...(input.tabGroupColor === undefined ? {} : { tabGroupColor: input.tabGroupColor }),
      },
      { ...target, browser, extensionToken },
      key,
    );
    const latest = (yield* settings.getSettings.pipe(
      Effect.onError(() => stopWorker(worker)),
      Effect.onInterrupt(() => stopWorker(worker)),
    )).agentChrome;
    if (settingsRevision !== rev || !latest.enabled || agentChromeKey(latest) !== key) {
      yield* stopWorker(worker);
      return yield* new ChromeControlUnavailableError({
        reason: "disabled",
        browser: latest.browser,
      });
    }
    workers.set(input.threadId, worker);
    return worker;
  }, startLock.withPermits(1));

  const execute = Effect.fn("ChromeControl.execute")(function* (input: ChromeExecuteInput) {
    const worker = yield* acquire(input);
    // The idle timer is only touched under the turn, so a waiting call cannot orphan one.
    const response = yield* worker.turn.withPermits(1)(
      cancelIdle(worker).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            const connectPaddingMs = worker.connected
              ? 0
              : worker.tokenMode
                ? CHROME_CONNECT_TIMEOUT_MS.withToken
                : CHROME_CONNECT_TIMEOUT_MS.withPrompt;
            return request(
              worker,
              (id) => ({ type: "exec", id, code: input.code, timeoutMs: input.timeoutMs }),
              input.timeoutMs + connectPaddingMs,
            );
          }),
        ),
        // A worker that died, stopped answering, or ended its session after a timed-out script
        // frees its slot: what that script still awaits must not reach the next call.
        Effect.tap((response) => {
          if (response.sessionEnded === true) return release(input.threadId, worker);
          worker.connected = true;
          return Effect.void;
        }),
        Effect.tapError(() => release(input.threadId, worker)),
        // A cancelled turn must not leave its script acting in the browser.
        Effect.onInterrupt(() => release(input.threadId, worker)),
        Effect.ensuring(startIdle(input.threadId, worker)),
      ),
    );
    return {
      ok: response.ok,
      text: response.text ?? "",
      images: response.images ?? [],
      ...(response.error === undefined ? {} : { error: response.error }),
    } satisfies ChromeExecuteResult;
  });

  const status = Effect.fn("ChromeControl.status")(function* () {
    const chrome = (yield* settings.getSettings).agentChrome;
    const supported = SUPPORTED_PLATFORMS.has(host.platform);
    const found = supported
      ? yield* Effect.forEach(ChromeBrowserKind.literals, discover, { concurrency: "unbounded" })
      : [];
    return {
      supported,
      enabled: chrome.enabled,
      browser: chrome.browser,
      profileDirectory: chrome.profileDirectory,
      hasToken: chrome.extensionToken !== "",
      detectedBrowsers: found.flatMap((entry) =>
        entry.executablePath === undefined ? [] : [entry.browser],
      ),
      profiles: found.flatMap((entry) => entry.profiles),
      activeWorkers: workers.size,
    } satisfies ChromeControlStatus;
  });

  const testConnection = Effect.fn("ChromeControl.testConnection")(function* (
    input: ChromeTestConnectionInput,
  ) {
    const chrome = (yield* settings.getSettings).agentChrome;
    const browser = input.browser ?? chrome.browser;
    const profileDirectory =
      input.profileDirectory === undefined ? chrome.profileDirectory : input.profileDirectory;
    return yield* Effect.gen(function* () {
      const target = yield* resolveTarget({ browser, profileDirectory });
      const extensionToken =
        input.extensionToken?.trim() || (input.useSavedToken ? yield* savedToken(chrome) : "");
      const timeoutMs =
        extensionToken === ""
          ? CHROME_CONNECT_TIMEOUT_MS.withPrompt
          : CHROME_CONNECT_TIMEOUT_MS.withToken;
      const response = yield* Effect.acquireUseRelease(
        startWorker(
          { tokenMode: extensionToken !== "", tabGroupTitle: "T3 Code" },
          { ...target, browser, extensionToken },
          "",
        ),
        (worker) => request(worker, (id) => ({ type: "test", id, timeoutMs }), timeoutMs),
        stopWorker,
      );
      return {
        ok: response.ok,
        browser,
        profileDirectory: target.profileDirectory,
        message: response.ok
          ? "Connected to the Playwright extension."
          : (response.error ?? "The Playwright extension did not connect."),
        ...(response.protocolVersion === undefined
          ? {}
          : { protocolVersion: response.protocolVersion }),
      } satisfies ChromeTestConnectionResult;
    }).pipe(
      Effect.catch((error) =>
        Effect.succeed({
          ok: false,
          browser,
          profileDirectory: profileDirectory ?? "",
          // A test has no session to lose, so the worker's own wording would mislead.
          message:
            error._tag !== "ChromeWorkerFailedError"
              ? error.message
              : error.reason === "timeout"
                ? `The connection test did not finish in time. Check that ${BROWSER_NAMES[browser]} is open and the Playwright extension is enabled in that profile, then try again.`
                : "The connection test stopped unexpectedly. Try again.",
        } satisfies ChromeTestConnectionResult),
      ),
    );
  }, testLock.withPermits(1));

  // Any Chrome control setting change — including rotating or clearing the token — ends active sessions.
  yield* settings.streamChanges.pipe(
    Stream.runForEach((next) => {
      const nextKey = agentChromeKey(next.agentChrome);
      if (lastChromeKey === nextKey) return Effect.void;
      lastChromeKey = nextKey;
      settingsRevision += 1;
      return Effect.forEach(
        [...workers].flatMap(([threadId, worker]) => (worker.target === nextKey ? [] : [threadId])),
        reset,
        { discard: true },
      );
    }),
    Effect.forkScoped,
  );
  yield* Effect.addFinalizer(() =>
    Effect.forEach([...workers.keys()], reset, { discard: true, concurrency: "unbounded" }),
  );

  return ChromeControl.of({ status, testConnection, execute, reset });
});

export const layerWithOptions = (options: ChromeControlOptions = {}) =>
  Layer.effect(ChromeControl, make(options));

export const layer = layerWithOptions();
