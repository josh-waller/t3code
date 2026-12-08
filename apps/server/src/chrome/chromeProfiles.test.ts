import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  type ChromeHost,
  chromeExecutableCandidates,
  chromeUserDataDirectory,
  findChromeExecutable,
  pickChromeProfile,
  PLAYWRIGHT_EXTENSION_ID,
  readChromeProfiles,
} from "./chromeProfiles.ts";

const windows: ChromeHost = {
  platform: "win32",
  homeDirectory: "C:\\Users\\dev",
  env: {
    PROGRAMFILES: "C:\\Program Files",
    "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
    LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
  },
};
const mac: ChromeHost = { platform: "darwin", homeDirectory: "/Users/dev", env: {} };
const linux: ChromeHost = { platform: "linux", homeDirectory: "/home/dev", env: {} };

describe("chromeProfiles", () => {
  it.each([
    [
      "chrome",
      windows,
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Users\\dev\\AppData\\Local\\Google\\Chrome\\User Data",
    ],
    [
      "msedge",
      windows,
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Users\\dev\\AppData\\Local\\Microsoft\\Edge\\User Data",
    ],
    [
      "chrome",
      mac,
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Users/dev/Library/Application Support/Google/Chrome",
    ],
    [
      "msedge",
      mac,
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Users/dev/Library/Application Support/Microsoft Edge",
    ],
    ["chrome", linux, "/opt/google/chrome/chrome", "/home/dev/.config/google-chrome"],
    ["msedge", linux, "/opt/microsoft/msedge/msedge", "/home/dev/.config/microsoft-edge"],
  ] as const)("locates %s on %o", (browser, host, executable, userData) => {
    expect(chromeExecutableCandidates(browser, host).paths[0]).toBe(executable);
    expect(chromeUserDataDirectory(browser, host)).toBe(userData);
  });

  it("reads Windows install locations whatever the case of their variable names", () => {
    const host: ChromeHost = {
      ...windows,
      env: {
        ProgramFiles: "D:\\Apps",
        "ProgramFiles(x86)": "D:\\Apps86",
        LocalAppData: "E:\\Local",
      },
    };
    expect(chromeExecutableCandidates("chrome", host).paths).toEqual([
      "D:\\Apps\\Google\\Chrome\\Application\\chrome.exe",
      "D:\\Apps86\\Google\\Chrome\\Application\\chrome.exe",
      "E:\\Local\\Google\\Chrome\\Application\\chrome.exe",
    ]);
    expect(chromeUserDataDirectory("chrome", host)).toBe("E:\\Local\\Google\\Chrome\\User Data");
  });

  it("falls back to PATH on Linux and honours its config overrides", () => {
    expect(chromeExecutableCandidates("chrome", linux).commands).toEqual([
      "google-chrome",
      "google-chrome-stable",
    ]);
    expect(
      chromeUserDataDirectory("chrome", { ...linux, env: { XDG_CONFIG_HOME: "/data/config" } }),
    ).toBe("/data/config/google-chrome");
  });

  it("prefers the configured profile, then the last used one that has the extension", () => {
    const profile = (directory: string, hasExtension: boolean) => ({
      browser: "chrome" as const,
      directory,
      name: directory,
      hasExtension,
    });
    const profiles = [
      profile("Default", false),
      profile("Profile 1", true),
      profile("Profile 2", true),
    ];
    expect(pickChromeProfile(profiles, "Profile 2", null)).toBe("Profile 2");
    expect(pickChromeProfile(profiles, "Default", null)).toBe("Profile 1");
    expect(pickChromeProfile(profiles, "Profile 2", "Default")).toBe("Default");
    expect(pickChromeProfile([profile("Default", false)], "Default", null)).toBeUndefined();
  });

  it.layer(NodeServices.layer)("on disk", (it) => {
    it.effect("reads profiles and finds the extension by folder or by settings record", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const userData = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-chrome-profiles-" });
        yield* fs.writeFileString(
          path.join(userData, "Local State"),
          JSON.stringify({
            profile: {
              last_used: "Profile 2",
              info_cache: {
                Default: { name: "Personal", user_name: "dev@example.test" },
                "Profile 2": { name: "Work", user_name: "" },
              },
            },
          }),
        );
        yield* fs.makeDirectory(
          path.join(userData, "Default", "Extensions", PLAYWRIGHT_EXTENSION_ID),
          {
            recursive: true,
          },
        );
        yield* fs.makeDirectory(path.join(userData, "Profile 2"), { recursive: true });
        yield* fs.writeFileString(
          path.join(userData, "Profile 2", "Secure Preferences"),
          JSON.stringify({ extensions: { settings: { [PLAYWRIGHT_EXTENSION_ID]: { state: 1 } } } }),
        );
        yield* fs.makeDirectory(path.join(userData, "Profile 3"), { recursive: true });
        yield* fs.writeFileString(
          path.join(userData, "Profile 3", "Preferences"),
          JSON.stringify({ extensions: { settings: { other: { state: 1 } } } }),
        );

        expect(yield* readChromeProfiles("chrome", userData)).toEqual({
          lastUsed: "Profile 2",
          profiles: [
            {
              browser: "chrome",
              directory: "Default",
              name: "Personal",
              email: "dev@example.test",
              hasExtension: true,
            },
            { browser: "chrome", directory: "Profile 2", name: "Work", hasExtension: true },
            { browser: "chrome", directory: "Profile 3", name: "Profile 3", hasExtension: false },
          ],
        });
      }),
    );

    it.effect("reports no profiles for a browser that never ran", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const missing = path.join(yield* fs.makeTempDirectoryScoped(), "missing");
        expect(yield* readChromeProfiles("msedge", missing)).toEqual({
          lastUsed: undefined,
          profiles: [],
        });
      }),
    );

    it.effect("probes the install paths in order and reports a missing browser", () =>
      Effect.gen(function* () {
        const host = {
          platform: yield* HostProcess.Platform,
          homeDirectory: yield* HostProcess.HomeDirectory,
          env: { PATH: "" },
        } satisfies ChromeHost;
        const installed = chromeExecutableCandidates("msedge", host).paths.at(-1);
        const find = (exists: (path: string) => boolean) =>
          findChromeExecutable("msedge").pipe(
            Effect.provideService(HostProcess.Environment, host.env),
            Effect.provide(
              FileSystem.layerNoop({ exists: (path) => Effect.succeed(exists(path)) }),
            ),
          );
        expect(yield* find((path) => path === installed)).toBe(installed);
        expect(yield* find(() => false)).toBeUndefined();
      }),
    );
  });
});
