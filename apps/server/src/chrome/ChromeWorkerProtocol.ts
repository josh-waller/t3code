/** Newline-delimited JSON between the server and a `__chrome-worker` process, over its stdin and stdout. */
import * as Schema from "effect/Schema";

/** How long the extension has to dial back: seconds with a token, longer while the user is asked. */
export const CHROME_CONNECT_TIMEOUT_MS = { withToken: 30_000, withPrompt: 120_000 } as const;

/** The extension refuses any other colour: grey marks the groups of sessions that ended. */
export const ChromeTabGroupColor = Schema.Literals([
  "green",
  "blue",
  "purple",
  "orange",
  "pink",
  "cyan",
  "yellow",
  "red",
]);
export type ChromeTabGroupColor = typeof ChromeTabGroupColor.Type;

const ChromeWorkerInit = Schema.Struct({
  type: Schema.Literal("init"),
  /** True when the server attaches a saved token to the connect URL; the token stays out of the worker. */
  tokenMode: Schema.Boolean,
  tabGroupTitle: Schema.String,
  /** Absent lets the extension pick a colour no other session uses. */
  tabGroupColor: Schema.optionalKey(ChromeTabGroupColor),
});
export type ChromeWorkerInit = typeof ChromeWorkerInit.Type;

export const ChromeWorkerRequest = Schema.Union([
  ChromeWorkerInit,
  Schema.Struct({
    type: Schema.Literal("exec"),
    id: Schema.Number,
    code: Schema.String,
    timeoutMs: Schema.Number,
  }),
  Schema.Struct({ type: Schema.Literal("test"), id: Schema.Number, timeoutMs: Schema.Number }),
  Schema.Struct({ type: Schema.Literal("shutdown") }),
]);
export type ChromeWorkerRequest = typeof ChromeWorkerRequest.Type;

export const ChromeWorkerImage = Schema.Struct({
  dataBase64: Schema.String,
  mimeType: Schema.Literals(["image/png", "image/jpeg"]),
});
export type ChromeWorkerImage = typeof ChromeWorkerImage.Type;

/**
 * Asks the server to open Microsoft's Playwright extension connect page. The server appends any
 * optional token to that URL (`connect.js` strips it from the address bar via
 * `history.replaceState`, though on cold start it is present in the browser launch arguments).
 */
export const ChromeWorkerOpenBrowser = Schema.Struct({
  type: Schema.Literal("open-browser"),
  extensionEndpoint: Schema.String,
  tabGroupTitle: Schema.String,
  tabGroupColor: Schema.optionalKey(ChromeTabGroupColor),
});
export type ChromeWorkerOpenBrowser = typeof ChromeWorkerOpenBrowser.Type;

export const ChromeWorkerResponse = Schema.Struct({
  id: Schema.Number,
  ok: Schema.Boolean,
  text: Schema.optionalKey(Schema.String),
  images: Schema.optionalKey(Schema.Array(ChromeWorkerImage)),
  error: Schema.optionalKey(Schema.String),
  protocolVersion: Schema.optionalKey(Schema.Number),
  /** The worker ended its browser session, so the server must replace the worker. */
  sessionEnded: Schema.optionalKey(Schema.Boolean),
});
export type ChromeWorkerResponse = typeof ChromeWorkerResponse.Type;

export const ChromeWorkerMessage = Schema.Union([ChromeWorkerOpenBrowser, ChromeWorkerResponse]);
export type ChromeWorkerMessage = typeof ChromeWorkerMessage.Type;
