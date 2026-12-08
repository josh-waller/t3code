import * as Schema from "effect/Schema";

export const ChromeBrowserKind = Schema.Literals(["chrome", "msedge"]);
export type ChromeBrowserKind = typeof ChromeBrowserKind.Type;

export const ChromeProfileInfo = Schema.Struct({
  browser: ChromeBrowserKind,
  /** The profile's folder name inside the browser's user data directory, such as `Profile 2`. */
  directory: Schema.String,
  name: Schema.String,
  email: Schema.optionalKey(Schema.String),
  hasExtension: Schema.Boolean,
});
export type ChromeProfileInfo = typeof ChromeProfileInfo.Type;

export const ChromeControlStatus = Schema.Struct({
  supported: Schema.Boolean,
  enabled: Schema.Boolean,
  browser: ChromeBrowserKind,
  profileDirectory: Schema.NullOr(Schema.String),
  hasToken: Schema.Boolean,
  detectedBrowsers: Schema.Array(ChromeBrowserKind),
  profiles: Schema.Array(ChromeProfileInfo),
  activeWorkers: Schema.Number,
});
export type ChromeControlStatus = typeof ChromeControlStatus.Type;

export const ChromeTestConnectionInput = Schema.Struct({
  browser: Schema.optionalKey(ChromeBrowserKind),
  profileDirectory: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** A token typed into the form but not saved yet. */
  extensionToken: Schema.optionalKey(Schema.NullOr(Schema.String)),
  useSavedToken: Schema.optionalKey(Schema.Boolean),
});
export type ChromeTestConnectionInput = typeof ChromeTestConnectionInput.Type;

export const ChromeTestConnectionResult = Schema.Struct({
  ok: Schema.Boolean,
  browser: ChromeBrowserKind,
  profileDirectory: Schema.String,
  message: Schema.String,
  protocolVersion: Schema.optionalKey(Schema.Number),
});
export type ChromeTestConnectionResult = typeof ChromeTestConnectionResult.Type;
