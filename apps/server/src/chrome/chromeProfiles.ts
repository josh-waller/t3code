// @effect-diagnostics nodeBuiltinImport:off - Path tables are built for a named platform, and the browser launch must outlive this process.
import type { ChromeBrowserKind, ChromeProfileInfo } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPaths } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

/** Microsoft's Playwright extension, which lends this server the tabs it drives. */
export const PLAYWRIGHT_EXTENSION_ID = "mmlmfjhmonkocbjadbfplnigmagldckm";

export interface ChromeHost {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
}

const WINDOWS_APPLICATIONS = {
  chrome: ["Google", "Chrome", "Application", "chrome.exe"],
  msedge: ["Microsoft", "Edge", "Application", "msedge.exe"],
} as const;

/** Windows reads a variable name without regard to case, but a copied environment object does not. */
const windowsEnv = (env: NodeJS.ProcessEnv, name: string) =>
  Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];

const windowsLocalAppData = (host: ChromeHost) =>
  windowsEnv(host.env, "LOCALAPPDATA") ||
  NodePath.win32.join(host.homeDirectory, "AppData", "Local");

/** Install locations to try in order; the last entries are command names to look up on `PATH`. */
export function chromeExecutableCandidates(
  browser: ChromeBrowserKind,
  host: ChromeHost,
): { readonly paths: ReadonlyArray<string>; readonly commands: ReadonlyArray<string> } {
  if (host.platform === "win32") {
    const { join } = NodePath.win32;
    const roots = [
      windowsEnv(host.env, "PROGRAMFILES"),
      windowsEnv(host.env, "PROGRAMFILES(X86)"),
      windowsLocalAppData(host),
    ].flatMap((root) => (root ? [root] : []));
    return {
      paths: roots.map((root) => join(root, ...WINDOWS_APPLICATIONS[browser])),
      commands: [WINDOWS_APPLICATIONS[browser][3]],
    };
  }
  if (host.platform === "darwin") {
    const app =
      browser === "chrome"
        ? "Google Chrome.app/Contents/MacOS/Google Chrome"
        : "Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
    return {
      paths: [`/Applications/${app}`, NodePath.posix.join(host.homeDirectory, "Applications", app)],
      commands: [],
    };
  }
  if (host.platform === "linux") {
    return browser === "chrome"
      ? {
          paths: ["/opt/google/chrome/chrome"],
          commands: ["google-chrome", "google-chrome-stable"],
        }
      : {
          paths: ["/opt/microsoft/msedge/msedge"],
          commands: ["microsoft-edge", "microsoft-edge-stable"],
        };
  }
  return { paths: [], commands: [] };
}

export function chromeUserDataDirectory(
  browser: ChromeBrowserKind,
  host: ChromeHost,
): string | undefined {
  if (host.platform === "win32") {
    const { join } = NodePath.win32;
    const local = windowsLocalAppData(host);
    return browser === "chrome"
      ? join(local, "Google", "Chrome", "User Data")
      : join(local, "Microsoft", "Edge", "User Data");
  }
  const { join } = NodePath.posix;
  if (host.platform === "darwin") {
    const support = join(host.homeDirectory, "Library", "Application Support");
    return browser === "chrome"
      ? join(support, "Google", "Chrome")
      : join(support, "Microsoft Edge");
  }
  if (host.platform === "linux") {
    const config =
      host.env.CHROME_CONFIG_HOME ||
      host.env.XDG_CONFIG_HOME ||
      join(host.homeDirectory, ".config");
    return join(config, browser === "chrome" ? "google-chrome" : "microsoft-edge");
  }
  return undefined;
}

export const chromeHost = Effect.gen(function* () {
  return {
    platform: yield* HostProcess.Platform,
    env: yield* HostProcess.Environment,
    homeDirectory: yield* HostProcess.HomeDirectory,
  } satisfies ChromeHost;
});

export const findChromeExecutable = Effect.fn("chromeProfiles.findChromeExecutable")(function* (
  browser: ChromeBrowserKind,
) {
  const fs = yield* FileSystem.FileSystem;
  const host = yield* chromeHost;
  const candidates = chromeExecutableCandidates(browser, host);
  for (const candidate of candidates.paths) {
    if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) return candidate;
  }
  for (const command of candidates.commands) {
    const [match] = yield* resolveCommandPaths(command, { env: host.env, until: () => true });
    if (match !== undefined) return match;
  }
  return undefined;
});

const decodeLocalState = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      profile: Schema.optionalKey(
        Schema.Struct({
          last_used: Schema.optionalKey(Schema.String),
          info_cache: Schema.optionalKey(
            Schema.Record(
              Schema.String,
              Schema.Struct({
                name: Schema.optionalKey(Schema.String),
                user_name: Schema.optionalKey(Schema.String),
              }),
            ),
          ),
        }),
      ),
    }),
  ),
);

const decodeExtensionSettings = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      extensions: Schema.Struct({
        settings: Schema.Record(Schema.String, Schema.Unknown),
      }),
    }),
  ),
);

const profileRank = (directory: string) => {
  if (directory === "Default") return -1;
  const number = /^Profile (\d+)$/.exec(directory)?.[1];
  return number === undefined ? Number.MAX_SAFE_INTEGER : Number(number);
};

/**
 * The browser's profiles and the one it used last. Reads only `Local State`, the profile's
 * extension folder, and the extension records in its preferences: never cookies or sign-in data.
 */
export const readChromeProfiles = Effect.fn("chromeProfiles.readChromeProfiles")(function* (
  browser: ChromeBrowserKind,
  userDataDirectory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const join = (...parts: ReadonlyArray<string>) => NodePath.join(userDataDirectory, ...parts);
  const read = (path: string) => fs.readFileString(path).pipe(Effect.option);

  const localState = Option.flatMap(yield* read(join("Local State")), decodeLocalState);
  const cache = Option.getOrUndefined(localState)?.profile?.info_cache;
  // A profile made while the browser runs is on disk before `Local State` lists it.
  const onDisk = (yield* fs
    .readDirectory(userDataDirectory)
    .pipe(Effect.orElseSucceed((): Array<string> => []))).filter(
    (entry) => entry === "Default" || /^Profile \d+$/.test(entry),
  );
  const directories = [...new Set([...Object.keys(cache ?? {}), ...onDisk])].sort(
    (left, right) => profileRank(left) - profileRank(right) || left.localeCompare(right),
  );

  const hasExtension = Effect.fnUntraced(function* (directory: string) {
    if (
      yield* fs
        .exists(join(directory, "Extensions", PLAYWRIGHT_EXTENSION_ID))
        .pipe(Effect.orElseSucceed(() => false))
    ) {
      return true;
    }
    // An unpacked or policy-installed extension has a settings record and no folder here.
    for (const file of ["Preferences", "Secure Preferences"]) {
      const record = Option.flatMap(
        yield* read(join(directory, file)),
        decodeExtensionSettings,
      ).pipe(
        Option.map((preferences) => preferences.extensions.settings[PLAYWRIGHT_EXTENSION_ID]),
        Option.getOrUndefined,
      );
      if (typeof record === "object" && record !== null && Object.keys(record).length > 0) {
        return true;
      }
    }
    return false;
  });

  const profiles = yield* Effect.forEach(
    directories,
    Effect.fnUntraced(function* (directory) {
      const entry = cache?.[directory];
      return {
        browser,
        directory,
        name: entry?.name || directory,
        ...(entry?.user_name ? { email: entry.user_name } : {}),
        hasExtension: yield* hasExtension(directory),
      } satisfies ChromeProfileInfo;
    }),
  );
  return { profiles, lastUsed: Option.getOrUndefined(localState)?.profile?.last_used };
});

/** The profile to connect to: the configured one, else the last used that has the extension. */
export function pickChromeProfile(
  profiles: ReadonlyArray<ChromeProfileInfo>,
  lastUsed: string | undefined,
  configured: string | null,
): string | undefined {
  if (configured !== null) return configured;
  const ready = profiles.filter((profile) => profile.hasExtension);
  return (ready.find((profile) => profile.directory === lastUsed) ?? ready[0])?.directory;
}

/**
 * Opens `url` in the user's browser and lets go of it: a running browser takes the URL over, and
 * one started here must outlive this process. Never log `url`; a connect URL carries the token.
 */
export function openInBrowser(input: {
  readonly executable: string;
  readonly profileDirectory: string | undefined;
  readonly url: string;
}): Promise<void> {
  const child = NodeChildProcess.spawn(
    input.executable,
    [
      ...(input.profileDirectory === undefined
        ? []
        : [`--profile-directory=${input.profileDirectory}`]),
      input.url,
    ],
    { detached: true, stdio: "ignore", windowsHide: true },
  );
  child.unref();
  return new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
}
