// @effect-diagnostics nodeBuiltinImport:off - A worker process: it speaks JSON lines on its own stdio.
/**
 * One thread's Chrome session, in its own process: the extension relay, the Playwright client
 * and the REPL. A runaway script or an escape from `node:vm` reaches only this process.
 * Packaged builds load this graph with require(esm): no top-level await.
 */
import * as Schema from "effect/Schema";
import * as NodeModule from "node:module";
import * as NodeReadline from "node:readline";
import type { Browser, BrowserContext } from "playwright-core";

import { type ChromeApi, makeChromeApi } from "./ChromeApi.ts";
import { makeChromeRepl } from "./ChromeRepl.ts";
import {
  CHROME_CONNECT_TIMEOUT_MS,
  type ChromeWorkerInit,
  ChromeWorkerMessage,
  ChromeWorkerRequest,
  type ChromeWorkerResponse,
} from "./ChromeWorkerProtocol.ts";
import {
  EXTENSION_PROTOCOL_VERSION,
  type ExtensionRelay,
  startExtensionRelay,
} from "./ExtensionRelay.ts";

const TIMED_OUT_SESSION_ENDED =
  "Chrome control ended the session so the script cannot keep acting in the browser: its tabs closed, and the next call starts a fresh session without earlier variables.";

// Playwright needs its files on disk. createRequire also resolves it from a Node SEA executable.
const requirePlaywright = NodeModule.createRequire(import.meta.url);
const loadChromium = () =>
  (requirePlaywright("playwright-core") as typeof import("playwright-core")).chromium;

const decodeRequest = Schema.decodeUnknownOption(Schema.fromJsonString(ChromeWorkerRequest));
const encodeMessage = Schema.encodeSync(Schema.fromJsonString(ChromeWorkerMessage));

interface Session {
  readonly relay: ExtensionRelay;
  readonly browser: Browser;
  readonly context: BrowserContext;
  readonly api: ChromeApi;
}

export async function runChromeWorker(): Promise<void> {
  // Stdout carries only protocol lines; anything else a dependency prints goes to stderr.
  const writeLine = process.stdout.write.bind(process.stdout);
  process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
  process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});
  /** Names only: error messages can hold page content. */
  const diagnostic = (event: string, error?: unknown) =>
    process.stderr.write(
      `${JSON.stringify({ event, ...(error instanceof Error ? { error: error.name } : {}) })}\n`,
    );
  // Code that forgets an `await` must not take the session and its bindings down with it.
  process.on("unhandledRejection", (reason) => diagnostic("unhandled-rejection", reason));

  let config: ChromeWorkerInit | undefined;
  let session: Session | undefined;
  let running: AbortController | undefined;
  /** Aborted by a shutdown, which must not wait out a connect stuck on the user's approval. */
  let connecting: AbortController | undefined;
  let stopping = false;

  const current = () => {
    if (session === undefined) throw new Error("Chrome is not connected.");
    return session;
  };
  const repl = makeChromeRepl({
    chrome: { enumerable: true, get: () => current().api.chrome },
    page: { enumerable: true, get: () => current().api.page() },
    context: { enumerable: true, get: () => current().context },
  });

  const connect = async (timeoutMs?: number): Promise<Session> => {
    if (config === undefined) throw new Error("The Chrome worker was not initialized.");
    if (stopping) throw new Error("The Chrome control session is shutting down.");
    const abort = new AbortController();
    connecting = abort;
    const timeout =
      timeoutMs ??
      (config.tokenMode
        ? CHROME_CONNECT_TIMEOUT_MS.withToken
        : CHROME_CONNECT_TIMEOUT_MS.withPrompt);
    const relay = await startExtensionRelay({ tokenMode: config.tokenMode });
    try {
      // The server launches Chrome so force-killing this worker can never take the browser down
      // and the optional extension token never enters the worker process.
      writeLine(
        `${encodeMessage({
          type: "open-browser",
          extensionEndpoint: relay.extensionEndpoint,
          tabGroupTitle: config.tabGroupTitle,
          ...(config.tabGroupColor === undefined ? {} : { tabGroupColor: config.tabGroupColor }),
        })}\n`,
      );
      await relay.waitForExtension(timeout, abort.signal);
      const browser = await loadChromium().connectOverCDP(relay.cdpEndpoint, {
        isLocal: true,
        noDefaults: true,
        timeout,
      });
      const [context] = browser.contexts();
      if (context === undefined) throw new Error("The browser exposed no tab group to drive.");
      // The user closing the group or the browser ends the session; the next call reconnects.
      browser.on("disconnected", () => {
        if (session?.browser !== browser) return;
        session = undefined;
        void relay.close();
      });
      return { relay, browser, context, api: makeChromeApi(context) };
    } catch (error) {
      await relay.close();
      throw error;
    } finally {
      if (connecting === abort) connecting = undefined;
    }
  };

  const disconnect = async () => {
    const closing = session;
    session = undefined;
    if (closing === undefined) return;
    // The relay goes first: once it is gone Playwright cannot send a browser-level close.
    await closing.relay.close();
    await closing.browser.close().catch(() => {});
  };

  const failure = (error: unknown) => (error instanceof Error ? error.message : String(error));

  const handle = async (
    request: ChromeWorkerRequest,
  ): Promise<ChromeWorkerResponse | undefined> => {
    switch (request.type) {
      case "init":
        config = request;
        return undefined;
      case "exec": {
        const abort = new AbortController();
        running = abort;
        try {
          let active = session;
          if (active === undefined) {
            try {
              active = session = await connect();
            } catch (error) {
              diagnostic("connect-failed", error);
              // A dead worker frees its slot, so the next call reads the settings afresh.
              return { id: request.id, ok: false, error: failure(error), sessionEnded: true };
            }
          }
          active.api.beginCall();
          const result = await repl.run(request.code, {
            timeoutMs: request.timeoutMs,
            signal: abort.signal,
          });
          const images = active.api.endCall();
          const reply = {
            id: request.id,
            ok: result.ok,
            text: result.text,
            ...(images.length > 0 ? { images } : {}),
          };
          if (result.ok) return reply;
          if (result.timedOut !== true) return { ...reply, error: result.error };
          // What the script still awaits would act on later calls: end the session running it.
          await disconnect();
          return {
            ...reply,
            error: `${result.error} ${TIMED_OUT_SESSION_ENDED}`,
            sessionEnded: true,
          };
        } finally {
          running = undefined;
        }
      }
      case "test": {
        const tested = await connect(request.timeoutMs);
        await tested.relay.close();
        await tested.browser.close().catch(() => {});
        return { id: request.id, ok: true, protocolVersion: EXTENSION_PROTOCOL_VERSION };
      }
      case "shutdown":
        await disconnect();
        process.exit(0);
    }
  };

  let queue = Promise.resolve();
  const enqueue = (request: ChromeWorkerRequest) => {
    // A shutdown must not wait behind the script it is meant to stop.
    if (request.type === "shutdown") {
      stopping = true;
      running?.abort();
      connecting?.abort();
    }
    queue = queue.then(async () => {
      const response = await handle(request).catch((error: unknown) => {
        diagnostic(`${request.type}-failed`, error);
        return "id" in request ? { id: request.id, ok: false, error: failure(error) } : undefined;
      });
      if (response !== undefined) writeLine(`${encodeMessage(response)}\n`);
    });
  };

  const lines = NodeReadline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on("line", (line) => {
    const request = decodeRequest(line);
    if (request._tag === "Some") enqueue(request.value);
    else diagnostic("malformed-request");
  });
  // A closed stdin means the server is gone: release the tabs instead of lingering.
  lines.on("close", () => enqueue({ type: "shutdown" }));
  await new Promise<never>(() => {});
}
