import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { WebSocket } from "ws";

import { PLAYWRIGHT_EXTENSION_ID } from "./chromeProfiles.ts";
import { ChromeWorkerRequest } from "./ChromeWorkerProtocol.ts";
import {
  buildExtensionConnectUrl,
  type ExtensionRelay,
  startExtensionRelay,
} from "./ExtensionRelay.ts";

type Message = Record<string, unknown>;

const EXTENSION_ORIGIN = `chrome-extension://${PLAYWRIGHT_EXTENSION_ID}`;
const connectOptions = { clientName: "T3 Code", tabGroupTitle: "Fix login" };

const relays: Array<ExtensionRelay> = [];
const peers: Array<WebSocket> = [];

afterEach(async () => {
  for (const peer of peers.splice(0)) peer.terminate();
  await Promise.all(relays.splice(0).map((relay) => relay.close()));
});

const startRelay = async (options?: { readonly tokenMode?: boolean }) => {
  const relay = await startExtensionRelay(options);
  relays.push(relay);
  return relay;
};

/** A socket whose messages are read one at a time, in the order they arrived. */
const connect = async (url: string, origin?: string) => {
  const socket = new WebSocket(url, origin === undefined ? {} : { origin });
  peers.push(socket);
  const inbox: Array<Message> = [];
  const waiting: Array<(message: Message) => void> = [];
  socket.on("message", (data) => {
    const message = JSON.parse(data.toString()) as Message;
    const deliver = waiting.shift();
    if (deliver) deliver(message);
    else inbox.push(message);
  });
  const closed = new Promise<string>((resolve) => {
    socket.on("close", (_code, reason) => resolve(reason.toString()));
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  return {
    closed,
    unread: inbox,
    send: (message: Message) => socket.send(JSON.stringify(message)),
    next: () => {
      const message = inbox.shift();
      return message
        ? Promise.resolve(message)
        : new Promise<Message>((resolve) => waiting.push(resolve));
    },
    close: (reason: string) => socket.close(1000, reason),
  };
};

type Peer = Awaited<ReturnType<typeof connect>>;

const tabCreated = (tab: Message) => ({ method: "chrome.tabs.onCreated", params: [tab] });

/** Connects as the extension, announcing the tabs the session starts with. */
const connectExtension = async (
  relay: ExtensionRelay,
  initialTabs: ReadonlyArray<Message> = [],
) => {
  const extension = await connect(relay.extensionEndpoint, EXTENSION_ORIGIN);
  const ready = relay.waitForExtension(5_000);
  for (const tab of initialTabs) extension.send(tabCreated(tab));
  extension.send({ method: "extension.initialized", params: [] });
  await ready;
  return extension;
};

/** Announces tabs, then returns once the relay has read them: it handles the extension in order. */
const announce = async (
  extension: Peer,
  client: Peer,
  tabs: ReadonlyArray<Message>,
  sessionId = "pw-tab-1",
) => {
  client.send({ id: 900, sessionId, method: "Runtime.enable" });
  const command = await extension.next();
  for (const tab of tabs) extension.send(tabCreated(tab));
  extension.send({ id: command.id, result: {} });
  await client.next();
};

/** Closes the relay, answering the extension as it removes tabs, and returns the tabs it removed. */
const closeRemovingTabs = async (relay: ExtensionRelay, extension: Peer, count: number) => {
  const closing = relay.close();
  const removed: Array<number> = [];
  for (let index = 0; index < count; index++) {
    const remove = await extension.next();
    expect(remove.method).toBe("chrome.tabs.remove");
    const [tabId] = Array.isArray(remove.params) ? remove.params : [];
    removed.push(Number(tabId));
    extension.send({ id: remove.id, result: null });
  }
  await closing;
  expect(extension.unread).toEqual([]);
  return removed.toSorted((left, right) => left - right);
};

/** Opens a tab through the CDP client, answering as the extension would. */
const openTab = async (extension: Peer, client: Peer, tabId: number) => {
  client.send({ id: 100 + tabId, method: "Target.createTarget", params: { url: "about:blank" } });
  const create = await extension.next();
  extension.send({ id: create.id, result: { id: tabId } });
  const attach = await extension.next();
  extension.send({ id: attach.id, result: {} });
  const info = await extension.next();
  extension.send({
    id: info.id,
    result: { targetInfo: { targetId: `target-${tabId}`, type: "page" } },
  });
  return { create, attach, info, attached: await client.next(), created: await client.next() };
};

describe("ExtensionRelay", () => {
  it("builds a connect page URL that carries the token only when one is set", async () => {
    const relay = await startRelay();
    const options = {
      ...connectOptions,
      extensionEndpoint: relay.extensionEndpoint,
      tabGroupColor: "blue",
    } as const;
    const withToken = new URL(buildExtensionConnectUrl({ ...options, token: "secret-token" }));
    expect(withToken.href.split("?")[0]).toBe(
      `chrome-extension://${PLAYWRIGHT_EXTENSION_ID}/connect.html`,
    );
    expect(Object.fromEntries(withToken.searchParams)).toEqual({
      mcpRelayUrl: relay.extensionEndpoint,
      client: '{"name":"T3 Code"}',
      protocolVersion: "2",
      tabGroupTitle: "Fix login",
      tabGroupColor: "blue",
      background: "true",
      token: "secret-token",
    });
    const withPrompt = new URL(buildExtensionConnectUrl({ ...options, token: "" })).searchParams;
    expect(withPrompt.has("token")).toBe(false);
  });

  it("uses distinct random secrets for the extension and CDP socket paths", async () => {
    const relay = await startRelay();
    const extensionPath = new URL(relay.extensionEndpoint).pathname;
    const cdpPath = new URL(relay.cdpEndpoint).pathname;
    expect(extensionPath).toMatch(/^\/extension\/[A-Za-z0-9_-]{32}$/);
    expect(cdpPath).toMatch(/^\/cdp\/[A-Za-z0-9_-]{32}$/);
    expect(extensionPath.slice("/extension/".length)).not.toBe(cdpPath.slice("/cdp/".length));
  });

  it("leaves the tab group colour to the extension unless it is one the extension accepts", async () => {
    const relay = await startRelay();
    const url = new URL(
      buildExtensionConnectUrl({
        ...connectOptions,
        extensionEndpoint: relay.extensionEndpoint,
        token: "",
      }),
    );
    expect(url.searchParams.has("tabGroupColor")).toBe(false);
    const init = (tabGroupColor: string) => ({
      type: "init",
      tokenMode: false,
      tabGroupTitle: "T3 Code",
      tabGroupColor,
    });
    const decode = Schema.decodeUnknownOption(ChromeWorkerRequest);
    expect(Option.isSome(decode(init("orange")))).toBe(true);
    // Grey marks the groups of ended sessions, and the extension refuses to connect with it.
    expect(Option.isNone(decode(init("grey")))).toBe(true);
  });

  it("answers browser commands itself once the extension has connected", async () => {
    const relay = await startRelay();
    await connectExtension(relay);
    const client = await connect(relay.cdpEndpoint);
    client.send({ id: 1, method: "Browser.getVersion" });
    expect(await client.next()).toMatchObject({ id: 1, result: { protocolVersion: "1.3" } });
    client.send({ id: 2, method: "Target.getTargetInfo" });
    expect(await client.next()).toEqual({ id: 2, result: {} });
  });

  it("opens a background tab and attaches the debugger to it", async () => {
    const relay = await startRelay();
    const extension = await connectExtension(relay);
    const client = await connect(relay.cdpEndpoint);
    const tab = await openTab(extension, client, 7);
    expect(tab.create).toMatchObject({
      method: "chrome.tabs.create",
      params: [{ url: "about:blank", active: false }],
    });
    expect(tab.attach).toMatchObject({
      method: "chrome.debugger.attach",
      params: [{ tabId: 7 }, "1.3"],
    });
    expect(tab.info).toMatchObject({
      method: "chrome.debugger.sendCommand",
      params: [{ tabId: 7 }, "Target.getTargetInfo"],
    });
    expect(tab.attached).toEqual({
      method: "Target.attachedToTarget",
      params: {
        sessionId: "pw-tab-1",
        targetInfo: { targetId: "target-7", type: "page", attached: true },
        waitingForDebugger: false,
      },
    });
    expect(tab.created).toEqual({ id: 107, result: { targetId: "target-7" } });
  });

  it("attaches once to a tab Chrome announces before it finishes creating it", async () => {
    const relay = await startRelay();
    const extension = await connectExtension(relay);
    const client = await connect(relay.cdpEndpoint);
    client.send({ id: 1, method: "Target.setAutoAttach", params: { autoAttach: true } });
    expect(await client.next()).toEqual({ id: 1, result: {} });

    client.send({ id: 107, method: "Target.createTarget", params: { url: "about:blank" } });
    const create = await extension.next();
    extension.send(tabCreated({ id: 7, url: "about:blank" }));
    extension.send({ id: create.id, result: { id: 7 } });
    const attach = await extension.next();
    expect(attach).toMatchObject({
      method: "chrome.debugger.attach",
      params: [{ tabId: 7 }, "1.3"],
    });
    extension.send({ id: attach.id, result: {} });
    const info = await extension.next();
    expect(info).toMatchObject({ params: [{ tabId: 7 }, "Target.getTargetInfo"] });
    extension.send({ id: info.id, result: { targetInfo: { targetId: "target-7", type: "page" } } });
    expect(await client.next()).toMatchObject({ method: "Target.attachedToTarget" });
    expect(await client.next()).toEqual({ id: 107, result: { targetId: "target-7" } });
    expect(extension.unread).toEqual([]);
  });

  it("carries commands, results, errors and events between a tab and its session", async () => {
    const relay = await startRelay();
    const extension = await connectExtension(relay);
    const client = await connect(relay.cdpEndpoint);
    await openTab(extension, client, 7);

    const navigate = { method: "Page.navigate", params: { url: "https://example.test/" } };
    client.send({ id: 1, sessionId: "pw-tab-1", ...navigate });
    const command = await extension.next();
    expect(command).toMatchObject({
      method: "chrome.debugger.sendCommand",
      params: [{ tabId: 7 }, navigate.method, navigate.params],
    });
    extension.send({ id: command.id, result: { frameId: "frame-1" } });
    expect(await client.next()).toEqual({
      id: 1,
      sessionId: "pw-tab-1",
      result: { frameId: "frame-1" },
    });

    client.send({ id: 2, sessionId: "pw-tab-1", ...navigate });
    extension.send({
      id: (await extension.next()).id,
      error: '{"code":-32000,"message":"Cannot navigate"}',
    });
    expect(await client.next()).toEqual({
      id: 2,
      sessionId: "pw-tab-1",
      error: { code: -32000, message: "Cannot navigate" },
    });

    extension.send({
      method: "chrome.debugger.onEvent",
      params: [{ tabId: 7 }, "Page.loadEventFired", { timestamp: 1 }],
    });
    expect(await client.next()).toEqual({
      sessionId: "pw-tab-1",
      method: "Page.loadEventFired",
      params: { timestamp: 1 },
    });

    extension.send({ method: "chrome.tabs.onRemoved", params: [7] });
    expect(await client.next()).toEqual({
      method: "Target.detachedFromTarget",
      params: { sessionId: "pw-tab-1", targetId: "target-7" },
    });
  });

  it("closes the tabs it opened, then both connections", async () => {
    const relay = await startRelay();
    const extension = await connectExtension(relay);
    const client = await connect(relay.cdpEndpoint);
    await openTab(extension, client, 7);

    const closing = relay.close();
    const remove = await extension.next();
    expect(remove).toMatchObject({ method: "chrome.tabs.remove", params: [7] });
    extension.send({ id: remove.id, result: null });
    await closing;
    expect(await extension.closed).toBe("Relay closed");
    expect(await client.closed).toBe("Relay closed");
  });

  it("closes own tabs in token mode, but never closes a tab the user dragged in", async () => {
    const relay = await startRelay({ tokenMode: true });
    const extension = await connectExtension(relay, [
      {
        id: 3,
        url: `${EXTENSION_ORIGIN}/connect.html?protocolVersion=2`,
        pendingUrl: "about:blank",
      },
    ]);
    const client = await connect(relay.cdpEndpoint);
    await openTab(extension, client, 7);
    await announce(extension, client, [
      { id: 11, openerTabId: 7, url: "https://popup.test/" },
      { id: 12, url: "https://user-dragged.test/" },
      { id: 13, openerTabId: 12, url: "https://user-dragged-popup.test/" },
    ]);
    expect(await closeRemovingTabs(relay, extension, 3)).toEqual([3, 7, 11]);
  });

  it("closes the tabs this session opened and their popups, never the tabs the user shared", async () => {
    const relay = await startRelay({ tokenMode: false });
    const extension = await connectExtension(relay, [
      { id: 3, url: `${EXTENSION_ORIGIN}/connect.html?protocolVersion=2` },
      { id: 4, url: "https://mail.test/" },
      { id: 9, url: "about:blank" },
    ]);
    const client = await connect(relay.cdpEndpoint);
    await openTab(extension, client, 7);
    // A detach drops the tab's session, but not the ownership: the extension announces it again.
    extension.send({ method: "chrome.debugger.onDetach", params: [{ tabId: 7 }, "target_closed"] });
    expect(await client.next()).toMatchObject({ method: "Target.detachedFromTarget" });
    await openTab(extension, client, 6);
    await announce(
      extension,
      client,
      [
        { id: 8, openerTabId: 7, url: "https://popup.test/" },
        { id: 5, openerTabId: 4, url: "https://mail.test/compose" },
      ],
      "pw-tab-2",
    );
    expect(await closeRemovingTabs(relay, extension, 4)).toEqual([3, 6, 7, 8]);
  });

  it("refuses a web page that dials its loopback port", async () => {
    const relay = await startRelay();
    await expect(connect(relay.extensionEndpoint, "https://evil.test")).rejects.toThrow("403");
    await connectExtension(relay);
    await expect(connect(relay.cdpEndpoint, EXTENSION_ORIGIN)).rejects.toThrow("403");
    await expect(connect(relay.cdpEndpoint, "http://127.0.0.1:3000")).rejects.toThrow("403");
    await connect(relay.cdpEndpoint);
  });

  it("names a message the protocol version does not define", async () => {
    const relay = await startRelay();
    const extension = await connect(relay.extensionEndpoint, EXTENSION_ORIGIN);
    const ready = relay.waitForExtension(5_000);
    extension.send({ method: "extension.selectedTab", params: [] });
    await expect(ready).rejects.toMatchObject({
      _tag: "ChromeExtensionProtocolError",
      reason: "unsupported-message",
      method: "extension.selectedTab",
      protocolVersion: 2,
    });
    expect(await extension.closed).toBe("Unsupported protocol");
  });

  it("reports why the extension refused the connection", async () => {
    const relay = await startRelay();
    const extension = await connect(relay.extensionEndpoint);
    const ready = relay.waitForExtension(5_000);
    extension.close("Connection rejected by user");
    await expect(ready).rejects.toMatchObject({
      reason: "closed",
      closeReason: "Connection rejected by user",
    });
  });

  it("gives up on an extension that never connects", async () => {
    const relay = await startRelay();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const ready = expect(relay.waitForExtension(30_000)).rejects.toMatchObject({
        reason: "timeout",
        message: expect.stringContaining("protocol version 2"),
      });
      await vi.advanceTimersByTimeAsync(30_000);
      await ready;
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops waiting for the extension once the wait is cancelled", async () => {
    const relay = await startRelay();
    const abort = new AbortController();
    const ready = relay.waitForExtension(120_000, abort.signal);
    abort.abort();
    await expect(ready).rejects.toThrow("Stopped waiting for the Playwright extension.");
  });

  it("serves one extension and one client, on its secret paths only", async () => {
    const relay = await startRelay();
    const early = await connect(relay.cdpEndpoint);
    expect(await early.closed).toBe("Extension not connected");

    await connectExtension(relay);
    const second = await connect(relay.extensionEndpoint);
    expect(await second.closed).toBe("Another extension connection already established");

    await connect(relay.cdpEndpoint);
    const extra = await connect(relay.cdpEndpoint);
    expect(await extra.closed).toBe("Another CDP client already connected");

    const { host } = new URL(relay.cdpEndpoint);
    expect(host).toMatch(/^127\.0\.0\.1:\d+$/);
    await expect(connect(`ws://${host}/cdp/guess`)).rejects.toBeDefined();
  });
});
