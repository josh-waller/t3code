// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - The relay runs in the Chrome worker process, outside the Effect runtime.
/**
 * A loopback CDP endpoint for Playwright, backed by the tabs Microsoft's Playwright extension
 * lends to one session. The extension's wire protocol is not a public contract.
 */
import * as Schema from "effect/Schema";
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import { WebSocket, WebSocketServer } from "ws";

import { PLAYWRIGHT_EXTENSION_ID } from "./chromeProfiles.ts";
import type { ChromeTabGroupColor } from "./ChromeWorkerProtocol.ts";

/** Version 2: the relay sends `chrome.*` commands and the extension answers with `chrome.*` events. */
export const EXTENSION_PROTOCOL_VERSION = 2;

const CLOSE_TIMEOUT_MS = 2_000;
const EXTENSION_ORIGIN = `chrome-extension://${PLAYWRIGHT_EXTENSION_ID}`;
const CONNECT_PAGE_URL = `${EXTENSION_ORIGIN}/connect.html`;
const EXTENSION_EVENTS = new Set([
  "extension.initialized",
  "chrome.tabs.onCreated",
  "chrome.tabs.onRemoved",
  "chrome.debugger.onEvent",
  "chrome.debugger.onDetach",
]);

export class ChromeExtensionProtocolError extends Schema.TaggedError<ChromeExtensionProtocolError>()(
  "ChromeExtensionProtocolError",
  {
    reason: Schema.Literals(["timeout", "closed", "unsupported-message"]),
    protocolVersion: Schema.Number,
    /** Why the extension closed the connection, in its own words. */
    closeReason: Schema.optional(Schema.String),
    method: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "timeout":
        return `The Playwright extension did not connect. Check that it is installed and enabled in the chosen browser profile, that its token matches, and that it still supports protocol version ${this.protocolVersion}.`;
      case "closed":
        return `The Playwright extension refused the connection${this.closeReason ? `: ${this.closeReason}` : "."}`;
      case "unsupported-message":
        return `The Playwright extension sent "${this.method}", which protocol version ${this.protocolVersion} does not define. Update T3 Code or the extension so both speak the same version.`;
    }
  }
}

export interface ExtensionConnectOptions {
  readonly extensionEndpoint: string;
  readonly clientName: string;
  readonly tabGroupTitle: string;
  /** Absent lets the extension pick a colour no other session uses. */
  readonly tabGroupColor?: ChromeTabGroupColor | undefined;
  /** Empty makes the extension ask the user which tabs to share. */
  readonly token: string;
}

/**
 * Builds the `connect.html` URL that makes Microsoft's Playwright extension dial this relay.
 * Never log the result: when set, the optional token is passed as a query parameter (stripped
 * from the address bar by `connect.js`, though present in browser launch arguments on cold start).
 */
export function buildExtensionConnectUrl(options: ExtensionConnectOptions): string {
  const url = new URL(CONNECT_PAGE_URL);
  url.searchParams.set("mcpRelayUrl", options.extensionEndpoint);
  url.searchParams.set("client", JSON.stringify({ name: options.clientName }));
  url.searchParams.set("protocolVersion", String(EXTENSION_PROTOCOL_VERSION));
  url.searchParams.set("tabGroupTitle", options.tabGroupTitle);
  if (options.tabGroupColor !== undefined) {
    url.searchParams.set("tabGroupColor", options.tabGroupColor);
  }
  url.searchParams.set("background", "true");
  if (options.token !== "") url.searchParams.set("token", options.token);
  return url.toString();
}

export interface ExtensionRelay {
  readonly cdpEndpoint: string;
  readonly extensionEndpoint: string;
  /** Rejects at once when `signal` aborts, so a shutdown need not wait out the user's approval. */
  readonly waitForExtension: (timeoutMs: number, signal?: AbortSignal) => Promise<void>;
  /**
   * Closes the tabs this session opened (its connect tab, tabs it created and their popups), then
   * both sockets. Tabs the user shared or dragged in stay open.
   */
  readonly close: () => Promise<void>;
}

interface TabSession {
  readonly tabId: number;
  readonly sessionId: string;
  readonly targetInfo: Readonly<Record<string, unknown>> | undefined;
  readonly childSessions: Set<string>;
}

type JsonRecord = Readonly<Record<string, unknown>>;

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseMessage = (data: WebSocket.RawData): JsonRecord | undefined => {
  try {
    const parsed: unknown = JSON.parse(data.toString());
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

/** The extension reports a `chrome.debugger` failure as a string, sometimes holding the CDP error as JSON. */
const extensionError = (error: unknown): { readonly code?: number; readonly message: string } => {
  const text = isRecord(error) ? String(error.message) : String(error);
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed) && typeof parsed.message === "string") {
      return {
        message: parsed.message,
        ...(typeof parsed.code === "number" ? { code: parsed.code } : {}),
      };
    }
  } catch {}
  return { message: text };
};

/** Waits for `work`, but no longer than the timeout: a silent peer must not block shutdown. */
const settleWithin = async (work: Promise<unknown>, timeoutMs: number) => {
  const timeout = Promise.withResolvers<void>();
  const timer = setTimeout(timeout.resolve, timeoutMs);
  await Promise.race([work.catch(() => undefined), timeout.promise]);
  clearTimeout(timer);
};

export async function startExtensionRelay(options?: {
  readonly tokenMode?: boolean;
}): Promise<ExtensionRelay> {
  // Independent secrets so reading the connect URL from browser launch arguments never reveals CDP.
  const extensionSecret = NodeCrypto.randomBytes(24).toString("base64url");
  const cdpSecret = NodeCrypto.randomBytes(24).toString("base64url");
  const extensionPath = `/extension/${extensionSecret}`;
  const cdpPath = `/cdp/${cdpSecret}`;
  const tokenMode = options?.tokenMode === true;

  let extension: WebSocket | undefined;
  let cdpClient: WebSocket | undefined;
  let initialized = false;
  let autoAttach = false;
  let closed = false;
  let lastCommandId = 0;
  let lastSessionId = 0;
  const pending = new Map<
    number,
    { readonly resolve: (result: unknown) => void; readonly reject: (error: unknown) => void }
  >();
  const knownTabs = new Set<number>();
  const ownedTabs = new Set<number>();
  const tabSessions = new Map<number, TabSession>();
  const attaching = new Map<number, Promise<TabSession>>();
  const ready = Promise.withResolvers<void>();
  ready.promise.catch(() => {});

  const failHandshake = (
    error: Pick<ChromeExtensionProtocolError, "reason" | "closeReason" | "method">,
  ) =>
    ready.reject(
      new ChromeExtensionProtocolError({ ...error, protocolVersion: EXTENSION_PROTOCOL_VERSION }),
    );

  const sendToCdpClient = (message: JsonRecord) => {
    if (cdpClient?.readyState === WebSocket.OPEN) cdpClient.send(JSON.stringify(message));
  };

  const sendToExtension = (method: string, params: ReadonlyArray<unknown>) => {
    const socket = extension;
    if (socket?.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("The Playwright extension is not connected."));
    }
    const id = ++lastCommandId;
    return new Promise<unknown>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  };

  const findSession = (predicate: (session: TabSession) => boolean) =>
    [...tabSessions.values()].find(predicate);

  const startAttach = async (tabId: number) => {
    await sendToExtension("chrome.debugger.attach", [{ tabId }, "1.3"]);
    const info = await sendToExtension("chrome.debugger.sendCommand", [
      { tabId },
      "Target.getTargetInfo",
    ]);
    if (!knownTabs.has(tabId) || closed) throw new Error(`Tab ${tabId} closed while attaching.`);
    const targetInfo = isRecord(info) && isRecord(info.targetInfo) ? info.targetInfo : undefined;
    const session: TabSession = {
      tabId,
      sessionId: `pw-tab-${++lastSessionId}`,
      targetInfo,
      childSessions: new Set(),
    };
    tabSessions.set(tabId, session);
    sendToCdpClient({
      method: "Target.attachedToTarget",
      params: {
        sessionId: session.sessionId,
        targetInfo: { ...targetInfo, attached: true },
        waitingForDebugger: false,
      },
    });
    return session;
  };

  /**
   * Chrome announces a tab it creates for `Target.createTarget` before `chrome.tabs.create`
   * resolves, and a second `chrome.debugger.attach` to one tab fails: both callers share one.
   */
  const attachTab = (tabId: number): Promise<TabSession> => {
    const existing = tabSessions.get(tabId);
    if (existing) return Promise.resolve(existing);
    const inFlight = attaching.get(tabId);
    if (inFlight) return inFlight;
    const attach = startAttach(tabId).finally(() => attaching.delete(tabId));
    attaching.set(tabId, attach);
    return attach;
  };

  /** The extension re-announces a tab after a detach, so only a closed tab loses its ownership. */
  const detachTab = (tabId: number) => {
    const session = tabSessions.get(tabId);
    if (!session) return;
    tabSessions.delete(tabId);
    sendToCdpClient({
      method: "Target.detachedFromTarget",
      params: { sessionId: session.sessionId, targetId: session.targetInfo?.targetId },
    });
  };

  const forgetTab = (tabId: number) => {
    knownTabs.delete(tabId);
    ownedTabs.delete(tabId);
    detachTab(tabId);
  };

  /**
   * Before `extension.initialized`, token mode owns the initial connect tab it opened, while
   * prompted mode owns only the connect page itself (never a user-shared tab, even `about:blank`).
   * After `extension.initialized`, only popups opened by an owned tab are owned; tabs created via
   * `Target.createTarget` are recorded directly, so user-dragged tabs stay open on close.
   */
  const isOwnTab = (tab: JsonRecord) => {
    if (initialized) return typeof tab.openerTabId === "number" && ownedTabs.has(tab.openerTabId);
    if (tokenMode) return true;
    return [tab.url, tab.pendingUrl].some(
      (url) => typeof url === "string" && url.startsWith(CONNECT_PAGE_URL),
    );
  };

  /** `chrome.debugger` needs a tab: a browser-level command goes through any attached one. */
  const debuggerTarget = (method: string, sessionId: string | undefined) => {
    if (sessionId === undefined) {
      const [first] = tabSessions.values();
      if (!first) throw new Error(`No attached tab to run the browser command ${method}.`);
      return { tabId: first.tabId };
    }
    const tab = findSession((session) => session.sessionId === sessionId);
    if (tab) return { tabId: tab.tabId };
    const parent = findSession((session) => session.childSessions.has(sessionId));
    if (parent) return { tabId: parent.tabId, sessionId };
    throw new Error(`No tab owns the session ${sessionId}.`);
  };

  const handleCdpCommand = async (
    method: string,
    params: JsonRecord | undefined,
    sessionId: string | undefined,
  ): Promise<unknown> => {
    switch (method) {
      case "Browser.getVersion":
        return {
          protocolVersion: "1.3",
          product: "Chrome/Extension-Bridge",
          userAgent: "T3-Code-Chrome-Relay/1.0",
        };
      case "Browser.setDownloadBehavior":
        return {};
      // The tab group stays in the background: focus belongs to the user.
      case "Page.bringToFront":
      case "Target.activateTarget":
        return {};
      case "Target.setAutoAttach":
        if (sessionId !== undefined) break;
        autoAttach = true;
        await Promise.all([...knownTabs].map((tabId) => attachTab(tabId).catch(() => undefined)));
        return {};
      case "Target.createTarget": {
        const tab = await sendToExtension("chrome.tabs.create", [
          { url: params?.url, active: false },
        ]);
        if (!isRecord(tab) || typeof tab.id !== "number") {
          throw new Error("The extension did not open a tab.");
        }
        knownTabs.add(tab.id);
        ownedTabs.add(tab.id);
        return { targetId: (await attachTab(tab.id)).targetInfo?.targetId };
      }
      case "Target.closeTarget": {
        const tab = findSession((session) => session.targetInfo?.targetId === params?.targetId);
        if (!tab) return { success: false };
        await sendToExtension("chrome.tabs.remove", [tab.tabId]);
        return { success: true };
      }
      case "Target.getTargetInfo": {
        if (sessionId === undefined) return {};
        const tab = findSession((session) => session.sessionId === sessionId);
        if (tab) return { targetInfo: tab.targetInfo };
        break;
      }
    }
    return sendToExtension("chrome.debugger.sendCommand", [
      debuggerTarget(method, sessionId),
      method,
      params,
    ]);
  };

  const handleExtensionEvent = (method: string, params: ReadonlyArray<unknown>) => {
    if (!EXTENSION_EVENTS.has(method)) {
      if (initialized) return;
      failHandshake({ reason: "unsupported-message", method: method.slice(0, 120) });
      extension?.close(1000, "Unsupported protocol");
      return;
    }
    const [first, second, third] = params;
    switch (method) {
      case "extension.initialized":
        initialized = true;
        ready.resolve();
        return;
      case "chrome.tabs.onCreated": {
        if (!isRecord(first) || typeof first.id !== "number") return;
        knownTabs.add(first.id);
        if (isOwnTab(first)) ownedTabs.add(first.id);
        if (autoAttach) void attachTab(first.id).catch(() => undefined);
        return;
      }
      case "chrome.tabs.onRemoved":
        if (typeof first === "number") forgetTab(first);
        return;
      case "chrome.debugger.onDetach":
        if (isRecord(first) && typeof first.tabId === "number") detachTab(first.tabId);
        return;
      case "chrome.debugger.onEvent": {
        if (!isRecord(first) || typeof first.tabId !== "number" || typeof second !== "string") {
          return;
        }
        const tab = tabSessions.get(first.tabId);
        if (!tab) return;
        const child = isRecord(third) ? third.sessionId : undefined;
        if (typeof child === "string") {
          if (second === "Target.attachedToTarget") tab.childSessions.add(child);
          if (second === "Target.detachedFromTarget") tab.childSessions.delete(child);
        }
        sendToCdpClient({
          sessionId: typeof first.sessionId === "string" ? first.sessionId : tab.sessionId,
          method: second,
          params: third,
        });
      }
    }
  };

  const onExtension = (socket: WebSocket) => {
    if (extension || closed) {
      socket.close(1000, "Another extension connection already established");
      return;
    }
    extension = socket;
    socket.on("error", () => {});
    socket.on("message", (data) => {
      const message = parseMessage(data);
      if (!message) {
        socket.close(1003, "Malformed message");
        return;
      }
      if (typeof message.id !== "number") {
        if (typeof message.method === "string") {
          handleExtensionEvent(message.method, Array.isArray(message.params) ? message.params : []);
        }
        return;
      }
      const command = pending.get(message.id);
      if (!command) return;
      pending.delete(message.id);
      if (message.error === undefined) command.resolve(message.result);
      else command.reject(extensionError(message.error));
    });
    socket.on("close", (_code, reason) => {
      failHandshake({ reason: "closed", closeReason: reason.toString().slice(0, 200) });
      for (const command of pending.values()) {
        command.reject(new Error("The Playwright extension disconnected."));
      }
      pending.clear();
      cdpClient?.close(1000, "Extension disconnected");
    });
  };

  const onCdpClient = (socket: WebSocket) => {
    if (!extension || cdpClient || closed) {
      socket.close(
        1000,
        extension ? "Another CDP client already connected" : "Extension not connected",
      );
      return;
    }
    cdpClient = socket;
    socket.on("error", () => {});
    socket.on("message", (data) => {
      const message = parseMessage(data);
      if (!message || typeof message.method !== "string") return;
      const { id, method } = message;
      const sessionId = typeof message.sessionId === "string" ? message.sessionId : undefined;
      const params = isRecord(message.params) ? message.params : undefined;
      handleCdpCommand(method, params, sessionId).then(
        (result) => sendToCdpClient({ id, sessionId, result }),
        (error: unknown) =>
          sendToCdpClient({
            id,
            sessionId,
            error: isRecord(error)
              ? error
              : { message: error instanceof Error ? error.message : String(error) },
          }),
      );
    });
    socket.on("close", () => extension?.close(1000, "Playwright client disconnected"));
  };

  const sockets = new WebSocketServer({ noServer: true });
  const server = NodeHttp.createServer((_request, response) => {
    response.statusCode = 404;
    response.end();
  });
  server.on("upgrade", (request, socket, head) => {
    if (request.url !== extensionPath && request.url !== cdpPath) {
      socket.destroy();
      return;
    }
    // A web page can dial loopback too, and a browser always says where it came from: Playwright
    // sends no Origin, and only the extension may claim its own.
    const { origin } = request.headers;
    if (origin !== undefined && (request.url === cdpPath || origin !== EXTENSION_ORIGIN)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    sockets.handleUpgrade(request, socket, head, (client) =>
      request.url === cdpPath ? onCdpClient(client) : onExtension(client),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Unexpected relay address.");
  const origin = `ws://127.0.0.1:${address.port}`;

  return {
    cdpEndpoint: `${origin}${cdpPath}`,
    extensionEndpoint: `${origin}${extensionPath}`,
    waitForExtension: async (timeoutMs, signal) => {
      const cancelled = () =>
        ready.reject(new Error("Stopped waiting for the Playwright extension."));
      if (signal?.aborted) cancelled();
      const timer = setTimeout(() => failHandshake({ reason: "timeout" }), timeoutMs);
      signal?.addEventListener("abort", cancelled, { once: true });
      try {
        await ready.promise;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancelled);
      }
    },
    close: async () => {
      if (closed) return;
      closed = true;
      await settleWithin(
        Promise.allSettled(
          [...ownedTabs].map((tabId) => sendToExtension("chrome.tabs.remove", [tabId])),
        ),
        CLOSE_TIMEOUT_MS,
      );
      failHandshake({ reason: "closed", closeReason: "The relay closed." });
      const clients = [...sockets.clients];
      await settleWithin(
        Promise.all(
          clients.map(
            (client) =>
              new Promise<void>((resolve) => {
                client.once("close", () => resolve());
                client.close(1000, "Relay closed");
              }),
          ),
        ),
        CLOSE_TIMEOUT_MS,
      );
      for (const client of clients) client.terminate();
      sockets.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
