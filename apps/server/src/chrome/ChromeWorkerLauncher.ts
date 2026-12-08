import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation, selfInvocationArgs } from "@t3tools/shared/nodeRuntime";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { ChromeWorkerMessage, ChromeWorkerRequest } from "./ChromeWorkerProtocol.ts";

const WORKER_FORCE_KILL_AFTER = Duration.seconds(2);

/**
 * The worker runs agent code that can reach its own process: it gets what a desktop session needs
 * to run Playwright, never the server's credentials or the extension token.
 */
const WORKER_ENVIRONMENT = new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TEMP",
  "TMP",
  "TMPDIR",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "CHROME_CONFIG_HOME",
  "DBUS_SESSION_BUS_ADDRESS",
  "USERPROFILE",
  "USERNAME",
  "USERDOMAIN",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMW6432",
  "COMMONPROGRAMFILES",
  "PUBLIC",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "COMPUTERNAME",
  "OS",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
]);
const WORKER_ENVIRONMENT_PREFIXES = ["XDG_", "LC_"];

const workerEnvironment = (environment: Readonly<Record<string, string | undefined>>) => ({
  ...Object.fromEntries(
    Object.entries(environment).filter(([name]) => {
      // Windows reads a variable name without regard to case.
      const key = name.toUpperCase();
      return (
        WORKER_ENVIRONMENT.has(key) ||
        WORKER_ENVIRONMENT_PREFIXES.some((prefix) => key.startsWith(prefix))
      );
    }),
  ),
  // The desktop app's server runs inside Electron, which must start the worker as Node.
  ELECTRON_RUN_AS_NODE: "1",
});

export class ChromeWorkerSpawnError extends Schema.TaggedError<ChromeWorkerSpawnError>()(
  "ChromeWorkerSpawnError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not start the Chrome control worker.";
  }
}

export interface ChromeWorkerProcess {
  /** Never fails: a worker that cannot be written to has exited, which `exited` reports. */
  readonly send: (request: ChromeWorkerRequest) => Effect.Effect<void>;
  /** Ends when the worker exits. */
  readonly messages: Stream.Stream<ChromeWorkerMessage>;
  readonly exited: Effect.Effect<void>;
}

/** Starts one `__chrome-worker` process, which closing the scope kills. It never touches the browser. */
export class ChromeWorkerLauncher extends Context.Service<
  ChromeWorkerLauncher,
  {
    readonly launch: Effect.Effect<ChromeWorkerProcess, ChromeWorkerSpawnError, Scope.Scope>;
  }
>()("t3/chrome/ChromeWorkerLauncher") {}

const encodeRequest = Schema.encodeSync(Schema.fromJsonString(ChromeWorkerRequest));
const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(ChromeWorkerMessage));
const decodeDiagnostic = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ event: Schema.String, error: Schema.optionalKey(Schema.String) }),
  ),
);

const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const environment = yield* HostProcess.Environment;
  const invocation = yield* resolveSelfInvocation();

  const launch = Effect.gen(function* () {
    const handle = yield* spawner
      .spawn(
        ChildProcess.make(invocation.command, selfInvocationArgs(invocation, ["__chrome-worker"]), {
          stdin: { stream: "pipe", endOnDone: false },
          stdout: "pipe",
          stderr: "pipe",
          env: workerEnvironment(environment),
          killSignal: "SIGTERM",
          forceKillAfter: WORKER_FORCE_KILL_AFTER,
        }),
      )
      .pipe(Effect.mapError((cause) => new ChromeWorkerSpawnError({ cause })));
    const writeLock = yield* Semaphore.make(1);

    // Only the worker's own diagnostics are logged: other stderr text may quote a page.
    yield* handle.stderr.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) =>
        Option.match(decodeDiagnostic(line), {
          onNone: () => Effect.void,
          onSome: (diagnostic) => Effect.logDebug("chrome worker", diagnostic),
        }),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );

    return {
      send: (request) =>
        writeLock
          .withPermits(1)(
            Stream.run(Stream.encodeText(Stream.make(`${encodeRequest(request)}\n`)), handle.stdin),
          )
          .pipe(Effect.ignore),
      messages: handle.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.filterMap((line) =>
          Option.match(decodeMessage(line), {
            onNone: () => Result.failVoid,
            onSome: Result.succeed,
          }),
        ),
        Stream.catchCause(() => Stream.empty),
      ),
      exited: handle.exitCode.pipe(Effect.ignore),
    } satisfies ChromeWorkerProcess;
  });

  return ChromeWorkerLauncher.of({ launch });
});

export const layer = Layer.effect(ChromeWorkerLauncher, make);
