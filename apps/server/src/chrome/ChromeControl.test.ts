import { describe, expect, it } from "@effect/vitest";
import {
  type AgentChromeSettings,
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSettings from "../serverSettings.ts";
import { PLAYWRIGHT_EXTENSION_ID } from "./chromeProfiles.ts";
import * as ChromeControl from "./ChromeControl.ts";
import * as ChromeWorkerLauncher from "./ChromeWorkerLauncher.ts";
import {
  CHROME_CONNECT_TIMEOUT_MS,
  type ChromeWorkerMessage,
  type ChromeWorkerRequest,
  type ChromeWorkerResponse,
} from "./ChromeWorkerProtocol.ts";

interface FakeWorker {
  readonly requests: Array<ChromeWorkerRequest>;
  /** Done once the service closed the worker's scope, which kills a real worker. */
  readonly released: Deferred.Deferred<void>;
  /** Sends a message from the worker's stdout (an `open-browser` request or a reply). */
  readonly emit: (message: ChromeWorkerMessage) => Effect.Effect<void>;
  /** Answers a call the reply left "silent". */
  readonly respond: (response: ChromeWorkerResponse) => Effect.Effect<void>;
}

interface OpenedBrowser {
  readonly executable: string;
  readonly profileDirectory: string | undefined;
  readonly url: string;
}

type Call = Extract<ChromeWorkerRequest, { readonly id: number }>;
type Reply = Omit<ChromeWorkerResponse, "id"> | "silent" | "exit";

const defaultReply = (call: Call): Reply =>
  call.type === "exec" ? { ok: true, text: `ran ${call.code}` } : { ok: true, protocolVersion: 2 };

const makeHarness = (
  options: {
    readonly settings?: Partial<AgentChromeSettings>;
    readonly platform?: NodeJS.Platform;
    readonly installed?: boolean;
    readonly extension?: boolean;
    readonly reply?: (call: Call, worker: FakeWorker) => Reply;
    readonly onCall?: (call: Call, worker: FakeWorker) => Effect.Effect<void>;
    readonly changes?: Stream.Stream<ServerSettingsValue>;
    readonly onLaunch?: () => Effect.Effect<void>;
    readonly openBrowser?: (input: OpenedBrowser) => Promise<void>;
  } = {},
) => {
  const workers: Array<FakeWorker> = [];
  const openedBrowsers: Array<OpenedBrowser> = [];
  let currentChrome: AgentChromeSettings = {
    ...DEFAULT_SERVER_SETTINGS.agentChrome,
    enabled: true,
    ...options.settings,
  };
  const launch = Effect.gen(function* () {
    if (options.onLaunch !== undefined) yield* options.onLaunch();
    const messages = yield* Queue.unbounded<ChromeWorkerMessage, Cause.Done>();
    const exited = yield* Deferred.make<void>();
    const worker: FakeWorker = {
      requests: [],
      released: yield* Deferred.make<void>(),
      emit: (message) => Queue.offer(messages, message).pipe(Effect.asVoid),
      respond: (response) => Queue.offer(messages, response).pipe(Effect.asVoid),
    };
    workers.push(worker);
    const exit = Queue.end(messages).pipe(
      Effect.andThen(Deferred.succeed(exited, undefined)),
      Effect.asVoid,
    );
    yield* Effect.addFinalizer(() =>
      exit.pipe(Effect.andThen(Deferred.succeed(worker.released, undefined))),
    );
    return {
      send: (request) =>
        Effect.gen(function* () {
          worker.requests.push(request);
          if (request.type === "init") return;
          if (request.type === "shutdown") {
            yield* exit;
            return;
          }
          if (options.onCall !== undefined) yield* options.onCall(request, worker);
          const reply = (options.reply ?? defaultReply)(request, worker);
          if (reply === "silent") return;
          if (reply === "exit") {
            yield* exit;
            return;
          }
          yield* Queue.offer(messages, { id: request.id, ...reply });
        }),
      messages: Stream.fromQueue(messages),
      exited: Deferred.await(exited),
    } satisfies ChromeWorkerLauncher.ChromeWorkerProcess;
  });

  const layerSettings = Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.map(ServerSettings.ServerSettingsService, (service) => ({
      ...service,
      getSettings: Effect.map(service.getSettings, (value) => ({
        ...value,
        agentChrome: currentChrome,
      })),
      streamChanges: options.changes ?? Stream.empty,
    })),
  ).pipe(
    Layer.provide(
      ServerSettings.ServerSettingsService.layerTest({
        agentChrome: { enabled: true, ...options.settings },
      }),
    ),
  );
  const layerFileSystem = FileSystem.layerNoop({
    exists: (path) =>
      Effect.succeed(
        path.includes("Extensions") ? (options.extension ?? true) : (options.installed ?? true),
      ),
    readDirectory: () => Effect.succeed(["Default"]),
  });
  const layer = ChromeControl.layerWithOptions({
    openBrowser: async (input) => {
      openedBrowsers.push(input);
      if (options.openBrowser !== undefined) await options.openBrowser(input);
    },
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ChromeWorkerLauncher.ChromeWorkerLauncher, { launch }),
        layerSettings,
        Layer.succeed(SecretResolver.SecretResolver, {
          label: (provider) => Effect.succeed(provider),
          read: (references) => Effect.succeed(references.map(() => undefined)),
          invalidate: () => Effect.void,
        }),
        layerFileSystem,
        Path.layer,
        Layer.succeed(HostProcess.Platform, options.platform ?? "linux"),
        Layer.succeed(HostProcess.Environment, {}),
        Layer.succeed(HostProcess.HomeDirectory, "/home/dev"),
      ),
    ),
    Layer.provideMerge(TestClock.layer()),
  );
  const setChrome = (patch: Partial<AgentChromeSettings>) => {
    currentChrome = { ...currentChrome, ...patch };
  };
  return { workers, openedBrowsers, setChrome, layer };
};

const call = (threadId: string, code = "1 + 1"): ChromeControl.ChromeExecuteInput => ({
  threadId,
  tabGroupTitle: "Fix login",
  tabGroupColor: "blue",
  code,
  timeoutMs: 30_000,
});

const isReleased = (worker: FakeWorker | undefined) =>
  worker === undefined ? Effect.succeed(false) : Deferred.isDone(worker.released);

const withAgentChrome = (agentChrome: Partial<AgentChromeSettings>): ServerSettingsValue => ({
  ...DEFAULT_SERVER_SETTINGS,
  agentChrome: { ...DEFAULT_SERVER_SETTINGS.agentChrome, enabled: true, ...agentChrome },
});

describe("ChromeControl", () => {
  it.effect("starts a thread's session on its first call and reuses it", () => {
    const harness = makeHarness({ settings: { extensionToken: "token-123" } });
    return Effect.gen(function* () {
      const chrome = yield* ChromeControl.ChromeControl;
      expect(harness.workers).toHaveLength(0);
      expect(yield* chrome.execute(call("thread-1", "first"))).toEqual({
        ok: true,
        text: "ran first",
        images: [],
      });
      yield* chrome.execute(call("thread-1", "second"));
      expect(harness.workers).toHaveLength(1);
      expect(harness.workers[0]?.requests).toEqual([
        {
          type: "init",
          tokenMode: true,
          tabGroupTitle: "Fix login",
          tabGroupColor: "blue",
        },
        { type: "exec", id: 1, code: "first", timeoutMs: 30_000 },
        { type: "exec", id: 2, code: "second", timeoutMs: 30_000 },
      ]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "launches Chrome from the server with the resolved token, keeping the token out of the worker",
    () => {
      const harness = makeHarness({
        settings: { extensionToken: "server-only-token" },
        reply: () => "silent",
      });
      return Effect.gen(function* () {
        const chrome = yield* ChromeControl.ChromeControl;
        const running = yield* chrome
          .execute(call("thread-1", "first"))
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const worker = harness.workers[0]!;
        expect(JSON.stringify(worker.requests)).not.toContain("server-only-token");
        // A forged non-loopback endpoint from a compromised worker is ignored.
        yield* worker.emit({
          type: "open-browser",
          extensionEndpoint: "wss://evil.example/extension/steal",
          tabGroupTitle: "Fix login",
          tabGroupColor: "blue",
        });
        yield* worker.emit({
          type: "open-browser",
          extensionEndpoint: "ws://127.0.0.1:45123/extension/secret-ext",
          tabGroupTitle: "Fix login",
          tabGroupColor: "blue",
        });
        yield* worker.respond({ id: 1, ok: true, text: "connected" });
        expect(yield* Fiber.join(running)).toEqual({
          ok: true,
          text: "connected",
          images: [],
        });
        expect(harness.openedBrowsers).toHaveLength(1);
        expect(harness.openedBrowsers[0]?.executable).toBe("/opt/google/chrome/chrome");
        expect(harness.openedBrowsers[0]?.profileDirectory).toBe("Default");
        const connectUrl = new URL(harness.openedBrowsers[0]!.url);
        expect(connectUrl.href.split("?")[0]).toBe(
          `chrome-extension://${PLAYWRIGHT_EXTENSION_ID}/connect.html`,
        );
        expect(Object.fromEntries(connectUrl.searchParams)).toEqual({
          mcpRelayUrl: "ws://127.0.0.1:45123/extension/secret-ext",
          client: '{"name":"T3 Code"}',
          protocolVersion: "2",
          tabGroupTitle: "Fix login",
          tabGroupColor: "blue",
          background: "true",
          token: "server-only-token",
        });
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    },
  );

  it.effect("fails fast and releases the worker when launching the browser fails", () => {
    const harness = makeHarness({
      reply: () => "silent",
      openBrowser: () => Promise.reject(new Error("ENOENT")),
    });
    return Effect.gen(function* () {
      const chrome = yield* ChromeControl.ChromeControl;
      const running = yield* chrome
        .execute(call("thread-1", "first"))
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* harness.workers[0]!.emit({
        type: "open-browser",
        extensionEndpoint: "ws://127.0.0.1:45123/extension/secret-ext",
        tabGroupTitle: "Fix login",
        tabGroupColor: "blue",
      });
      expect(yield* Fiber.join(running)).toEqual({
        ok: false,
        text: "",
        images: [],
        error: "Could not open Google Chrome.",
      });
      expect(yield* isReleased(harness.workers[0])).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(harness.layer));
  });

  it.effect("reports the browsers, profiles and sessions it found", () => {
    const harness = makeHarness({ settings: { extensionToken: "token-123" } });
    return Effect.gen(function* () {
      const chrome = yield* ChromeControl.ChromeControl;
      yield* chrome.execute(call("thread-1"));
      expect(yield* chrome.status()).toEqual({
        supported: true,
        enabled: true,
        browser: "chrome",
        profileDirectory: null,
        hasToken: true,
        detectedBrowsers: ["chrome", "msedge"],
        profiles: [
          { browser: "chrome", directory: "Default", name: "Default", hasExtension: true },
          { browser: "msedge", directory: "Default", name: "Default", hasExtension: true },
        ],
        activeWorkers: 1,
      });
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect.each([
    { reason: "disabled", options: { settings: { enabled: false } } },
    { reason: "unsupported-platform", options: { platform: "freebsd" } },
    { reason: "browser-not-found", options: { installed: false } },
    { reason: "extension-not-found", options: { extension: false } },
  ] as const)("starts no session when Chrome control is unavailable: $reason", (testCase) => {
    const harness = makeHarness(testCase.options);
    return Effect.gen(function* () {
      const chrome = yield* ChromeControl.ChromeControl;
      expect(yield* chrome.execute(call("thread-1")).pipe(Effect.flip)).toMatchObject({
        _tag: "ChromeControlUnavailableError",
        reason: testCase.reason,
      });
      expect(harness.workers).toHaveLength(0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("caps the sessions it runs, and frees a slot on reset", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const chrome = yield* ChromeControl.ChromeControl;
      const threads = Array.from(
        { length: ChromeControl.MAX_CHROME_SESSIONS },
        (_, index) => `thread-${index}`,
      );
      yield* Effect.forEach(threads, (threadId) => chrome.execute(call(threadId)));
      expect(yield* chrome.execute(call("one-more")).pipe(Effect.flip)).toMatchObject({
        reason: "too-many-sessions",
      });

      yield* chrome.reset("thread-0");
      expect(harness.workers[0]?.requests.at(-1)).toEqual({ type: "shutdown" });
      expect(yield* isReleased(harness.workers[0])).toBe(true);
      expect((yield* chrome.execute(call("one-more"))).ok).toBe(true);
      expect((yield* chrome.status()).activeWorkers).toBe(ChromeControl.MAX_CHROME_SESSIONS);

      yield* chrome.execute(call("thread-1", "again"));
      yield* chrome.reset("thread-1");
      yield* chrome.execute(call("thread-1", "fresh"));
      expect(harness.workers.at(-1)?.requests.map((request) => request.type)).toEqual([
        "init",
        "exec",
      ]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("ends a session that sat idle, counting from its last call", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const chrome = yield* ChromeControl.ChromeControl;
      const almost = Duration.subtract(ChromeControl.CHROME_IDLE_TIMEOUT, Duration.minutes(1));
      yield* chrome.execute(call("thread-1"));
      yield* TestClock.adjust(almost);
      yield* chrome.execute(call("thread-1"));
      yield* TestClock.adjust(almost);
      expect(yield* isReleased(harness.workers[0])).toBe(false);

      yield* TestClock.adjust(Duration.minutes(1));
      expect(yield* isReleased(harness.workers[0])).toBe(true);
      expect(harness.workers[0]?.requests.at(-1)).toEqual({ type: "shutdown" });
      expect((yield* chrome.status()).activeWorkers).toBe(0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("counts idle time from the last of two overlapping calls", () => {
    const harness = makeHarness({
      reply: (request) =>
        request.type === "exec" && request.code === "slow" ? "silent" : defaultReply(request),
    });
    return Effect.gen(function* () {
      const chrome = yield* ChromeControl.ChromeControl;
      const slow = yield* chrome
        .execute(call("thread-1", "slow"))
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const waiting = yield* chrome
        .execute(call("thread-1", "waiting"))
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const worker = harness.workers[0];
      yield* worker!.respond({ id: 1, ok: true, text: "slow done" });
      expect((yield* Fiber.join(slow)).text).toBe("slow done");
      expect((yield* Fiber.join(waiting)).text).toBe("ran waiting");

      const almost = Duration.subtract(ChromeControl.CHROME_IDLE_TIMEOUT, Duration.minutes(1));
      yield* TestClock.adjust(almost);
      yield* chrome.execute(call("thread-1", "later"));
      yield* TestClock.adjust(Duration.minutes(2));
      expect(yield* isReleased(worker)).toBe(false);
      yield* TestClock.adjust(almost);
      expect(yield* isReleased(worker)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(harness.layer));
  });

  it.effect("replaces the worker after a script timed out, so it cannot act on later calls", () => {
    const image = { dataBase64: "aGk=", mimeType: "image/png" } as const;
    const harness = makeHarness({
      reply: (request) =>
        request.type === "exec" && request.code === "stuck"
          ? { ok: false, text: "", error: "Error: Timed out after 30000 ms.", sessionEnded: true }
          : request.type === "exec" && request.code === "shoot"
            ? { ok: true, text: "shot", images: [image] }
            : defaultReply(request),
    });
    return Effect.gen(function* () {
      const chrome = yield* ChromeControl.ChromeControl;
      yield* chrome.execute(call("thread-1", "shoot"));
      expect(yield* chrome.execute(call("thread-1", "stuck"))).toEqual({
        ok: false,
        text: "",
        images: [],
        error: "Error: Timed out after 30000 ms.",
      });
      expect(yield* isReleased(harness.workers[0])).toBe(true);
      expect(harness.workers[0]?.requests.at(-1)).toEqual({ type: "shutdown" });
      expect(yield* chrome.execute(call("thread-1", "after"))).toEqual({
        ok: true,
        text: "ran after",
        images: [],
      });
      expect(harness.workers).toHaveLength(2);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("ends the session of a call that was cancelled mid-script", () => {
    const harness = makeHarness({ reply: () => "silent" });
    return Effect.gen(function* () {
      const chrome = yield* ChromeControl.ChromeControl;
      const running = yield* chrome
        .execute(call("thread-1"))
        .pipe(Effect.forkScoped({ startImmediately: true }));
      expect(harness.workers[0]?.requests.at(-1)?.type).toBe("exec");
      yield* Fiber.interrupt(running);
      expect(yield* isReleased(harness.workers[0])).toBe(true);
      expect(harness.workers[0]?.requests.at(-1)).toEqual({ type: "shutdown" });
      expect((yield* chrome.status()).activeWorkers).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(harness.layer));
  });

  it.effect("ends a session whose worker stopped answering", () => {
    const harness = makeHarness({ reply: () => "silent" });
    return Effect.gen(function* () {
      const chrome = yield* ChromeControl.ChromeControl;
      const failed = yield* chrome
        .execute(call("thread-1"))
        .pipe(Effect.flip, Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust(Duration.millis(30_000 + CHROME_CONNECT_TIMEOUT_MS.withPrompt));
      expect(yield* isReleased(harness.workers[0])).toBe(false);
      yield* TestClock.adjust(Duration.seconds(10));
      expect(yield* Fiber.join(failed)).toMatchObject({
        _tag: "ChromeWorkerFailedError",
        reason: "timeout",
      });
      expect(yield* isReleased(harness.workers[0])).toBe(true);
      expect((yield* chrome.status()).activeWorkers).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(harness.layer));
  });

  it.effect("drops connect-timeout padding after the first call succeeds", () => {
    const harness = makeHarness({
      reply: (request) =>
        request.type === "exec" && request.code === "hang" ? "silent" : defaultReply(request),
    });
    return Effect.gen(function* () {
      const chrome = yield* ChromeControl.ChromeControl;
      expect((yield* chrome.execute(call("thread-1", "ok"))).ok).toBe(true);
      const failed = yield* chrome
        .execute(call("thread-1", "hang"))
        .pipe(Effect.flip, Effect.forkScoped({ startImmediately: true }));
      // Connected sessions wait only timeoutMs + REPLY_GRACE_MS (30s + 10s), not + 120s.
      yield* TestClock.adjust(Duration.millis(30_000));
      expect(yield* isReleased(harness.workers[0])).toBe(false);
      yield* TestClock.adjust(Duration.seconds(10));
      expect(yield* Fiber.join(failed)).toMatchObject({
        _tag: "ChromeWorkerFailedError",
        reason: "timeout",
      });
      expect(yield* isReleased(harness.workers[0])).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(harness.layer));
  });

  it.effect("starts a new session after the worker died", () => {
    const harness = makeHarness({
      reply: (request) =>
        request.type === "exec" && request.code === "crash" ? "exit" : defaultReply(request),
    });
    return Effect.gen(function* () {
      const chrome = yield* ChromeControl.ChromeControl;
      yield* chrome.execute(call("thread-1"));
      expect(yield* chrome.execute(call("thread-1", "crash")).pipe(Effect.flip)).toMatchObject({
        _tag: "ChromeWorkerFailedError",
        reason: "exited",
      });
      expect(yield* isReleased(harness.workers[0])).toBe(true);
      expect((yield* chrome.execute(call("thread-1", "after"))).text).toBe("ran after");
      expect(harness.workers).toHaveLength(2);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("returns what the code reported, including a failure", () => {
    const image = { dataBase64: "aGk=", mimeType: "image/png" } as const;
    const harness = makeHarness({
      reply: () => ({ ok: false, text: "before", images: [image], error: "TypeError: boom" }),
    });
    return Effect.gen(function* () {
      const chrome = yield* ChromeControl.ChromeControl;
      expect(yield* chrome.execute(call("thread-1"))).toEqual({
        ok: false,
        text: "before",
        images: [image],
        error: "TypeError: boom",
      });
      expect((yield* chrome.status()).activeWorkers).toBe(1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("tests a connection in a session of its own, with the token it is given", () => {
    const harness = makeHarness({
      settings: { extensionToken: "saved-token" },
      onCall: (request, worker) =>
        request.type === "test"
          ? worker.emit({
              type: "open-browser",
              extensionEndpoint: "ws://127.0.0.1:45123/extension/test-ext",
              tabGroupTitle: "T3 Code",
            })
          : Effect.void,
    });
    return Effect.gen(function* () {
      const chrome = yield* ChromeControl.ChromeControl;
      expect(yield* chrome.testConnection({ extensionToken: " typed-token " })).toEqual({
        ok: true,
        browser: "chrome",
        profileDirectory: "Default",
        message: "Connected to the Playwright extension.",
        protocolVersion: 2,
      });
      yield* chrome.testConnection({ useSavedToken: true });
      yield* chrome.testConnection({ browser: "msedge", profileDirectory: "Profile 2" });
      expect(
        harness.workers.map(({ requests: [init, test, last] }) => [
          init?.type === "init" && init.tokenMode,
          test?.type === "test" && test.timeoutMs,
          last?.type,
        ]),
      ).toEqual([
        [true, 30_000, "shutdown"],
        [true, 30_000, "shutdown"],
        [false, 120_000, "shutdown"],
      ]);
      expect(
        harness.openedBrowsers.map((entry) => [
          entry.executable,
          entry.profileDirectory,
          new URL(entry.url).searchParams.get("token"),
        ]),
      ).toEqual([
        ["/opt/google/chrome/chrome", "Default", "typed-token"],
        ["/opt/google/chrome/chrome", "Default", "saved-token"],
        ["/opt/microsoft/msedge/msedge", "Profile 2", null],
      ]);
      expect(yield* Effect.forEach(harness.workers, isReleased)).toEqual([true, true, true]);
      expect((yield* chrome.status()).activeWorkers).toBe(0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("serializes concurrent connection tests instead of spawning parallel workers", () =>
    Effect.gen(function* () {
      const launched = yield* Queue.unbounded<void>();
      const harness = makeHarness({
        reply: () => "silent",
        onLaunch: () => Queue.offer(launched, undefined).pipe(Effect.asVoid),
      });
      yield* Effect.gen(function* () {
        const chrome = yield* ChromeControl.ChromeControl;
        const first = yield* chrome
          .testConnection({ profileDirectory: "Default" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const second = yield* chrome
          .testConnection({ profileDirectory: "Default" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Queue.take(launched);
        expect(harness.workers).toHaveLength(1);
        yield* harness.workers[0]!.respond({ id: 1, ok: true, protocolVersion: 2 });
        expect((yield* Fiber.join(first)).ok).toBe(true);
        yield* Queue.take(launched);
        expect(harness.workers).toHaveLength(2);
        yield* harness.workers[1]!.respond({ id: 1, ok: true, protocolVersion: 2 });
        expect((yield* Fiber.join(second)).ok).toBe(true);
        expect(yield* Effect.forEach(harness.workers, isReleased)).toEqual([true, true]);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect.each([
    {
      name: "the extension did not connect",
      options: { reply: (): Reply => ({ ok: false, error: "The extension did not connect." }) },
      message: "The extension did not connect.",
      workers: 1,
    },
    {
      name: "the browser is missing",
      options: { installed: false },
      message: "Google Chrome was not found on the server's machine.",
      workers: 0,
    },
    {
      name: "the worker died",
      options: { reply: (): Reply => "exit" },
      message: "The connection test stopped unexpectedly. Try again.",
      workers: 1,
    },
  ])("reports a failed connection test as a result: $name", (testCase) => {
    const harness = makeHarness(testCase.options);
    return Effect.gen(function* () {
      const chrome = yield* ChromeControl.ChromeControl;
      expect(yield* chrome.testConnection({ profileDirectory: "Default" })).toEqual({
        ok: false,
        browser: "chrome",
        profileDirectory: "Default",
        message: testCase.message,
      });
      expect(harness.workers).toHaveLength(testCase.workers);
      expect(yield* Effect.forEach(harness.workers, isReleased)).not.toContain(false);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("reports a connection test that never finished without speaking of a session", () => {
    const harness = makeHarness({ reply: () => "silent" });
    return Effect.gen(function* () {
      const chrome = yield* ChromeControl.ChromeControl;
      const tested = yield* chrome
        .testConnection({ profileDirectory: "Default" })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust(Duration.millis(CHROME_CONNECT_TIMEOUT_MS.withPrompt + 10_000));
      expect((yield* Fiber.join(tested)).message).toBe(
        "The connection test did not finish in time. Check that Google Chrome is open and the Playwright extension is enabled in that profile, then try again.",
      );
      expect(yield* isReleased(harness.workers[0])).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(harness.layer));
  });

  it.effect(
    "ends sessions on any Chrome setting change including token changes, but not unrelated settings",
    () =>
      Effect.gen(function* () {
        const changes = yield* Queue.unbounded<ServerSettingsValue>();
        const applied = yield* Queue.unbounded<void>();
        // Each pull first reports that the service finished with the change before it.
        const harness = makeHarness({
          changes: Stream.fromEffectRepeat(
            Queue.offer(applied, undefined).pipe(Effect.andThen(Queue.take(changes))),
          ),
        });
        yield* Effect.gen(function* () {
          const chrome = yield* ChromeControl.ChromeControl;
          yield* Queue.take(applied);
          yield* chrome.execute(call("thread-1"));

          yield* Queue.offer(changes, { ...withAgentChrome({}), fastWorktreeCheckout: true });
          yield* Queue.take(applied);
          expect(yield* isReleased(harness.workers[0])).toBe(false);

          harness.setChrome({ extensionToken: "new-token" });
          yield* Queue.offer(changes, withAgentChrome({ extensionToken: "new-token" }));
          yield* Queue.take(applied);
          expect(yield* isReleased(harness.workers[0])).toBe(true);

          yield* chrome.execute(call("thread-1"));
          harness.setChrome({ profileDirectory: "Profile 2" });
          yield* Queue.offer(changes, withAgentChrome({ profileDirectory: "Profile 2" }));
          yield* Queue.take(applied);
          expect(yield* isReleased(harness.workers[1])).toBe(true);

          yield* chrome.execute(call("thread-1"));
          harness.setChrome({ enabled: false });
          yield* Queue.offer(changes, withAgentChrome({ enabled: false }));
          yield* Queue.take(applied);
          expect(yield* isReleased(harness.workers[2])).toBe(true);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("stops a starting worker and fails if Chrome control is disabled mid-acquire", () =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<ServerSettingsValue>();
      const applied = yield* Queue.unbounded<void>();
      const launchStarted = yield* Deferred.make<void>();
      const releaseLaunch = yield* Deferred.make<void>();
      const harness = makeHarness({
        changes: Stream.fromEffectRepeat(
          Queue.offer(applied, undefined).pipe(Effect.andThen(Queue.take(changes))),
        ),
        onLaunch: () =>
          Deferred.succeed(launchStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseLaunch)),
          ),
      });
      yield* Effect.gen(function* () {
        const chrome = yield* ChromeControl.ChromeControl;
        yield* Queue.take(applied);
        const pending = yield* chrome
          .execute(call("thread-1"))
          .pipe(Effect.flip, Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(launchStarted);

        harness.setChrome({ enabled: false });
        yield* Queue.offer(changes, withAgentChrome({ enabled: false }));
        yield* Queue.take(applied);
        yield* Deferred.succeed(releaseLaunch, undefined);

        expect(yield* Fiber.join(pending)).toMatchObject({
          _tag: "ChromeControlUnavailableError",
          reason: "disabled",
        });
        expect(harness.workers).toHaveLength(1);
        expect(yield* isReleased(harness.workers[0])).toBe(true);
        expect(harness.workers[0]?.requests.at(-1)).toEqual({ type: "shutdown" });
        expect((yield* chrome.status()).activeWorkers).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("ends every session when the server shuts down", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const chrome = yield* ChromeControl.ChromeControl;
        yield* chrome.execute(call("thread-1"));
        yield* chrome.execute(call("thread-2"));
        expect(yield* Effect.forEach(harness.workers, isReleased)).toEqual([false, false]);
      }).pipe(Effect.provide(harness.layer));
      expect(yield* Effect.forEach(harness.workers, isReleased)).toEqual([true, true]);
      expect(harness.workers.map((worker) => worker.requests.at(-1))).toEqual([
        { type: "shutdown" },
        { type: "shutdown" },
      ]);
    });
  });
});
