import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ChromeWorkerLauncher from "./ChromeWorkerLauncher.ts";

const makeHarness = Effect.gen(function* () {
  const spawned: Array<ChildProcess.StandardCommand> = [];
  const written: Array<string> = [];
  const killed: Array<number> = [];
  const stdout = yield* Queue.unbounded<Uint8Array>();
  const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (!ChildProcess.isStandardCommand(command)) {
        return yield* Effect.die("Expected standard command.");
      }
      spawned.push(command);
      const handle = ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(4100),
        exitCode: Deferred.await(exit),
        exitStatus: Effect.map(Deferred.await(exit), (code) => ({ _tag: "Exited", code })),
        isRunning: Effect.succeed(true),
        kill: () => Effect.sync(() => void killed.push(4100)),
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: Uint8Array) =>
          Effect.sync(() => void written.push(new TextDecoder().decode(chunk))),
        ),
        stdout: Stream.fromQueue(stdout),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
      yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
      return handle;
    }),
  );
  const layer = ChromeWorkerLauncher.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Path.layer,
        Layer.succeed(HostProcess.ExecutablePath, "/opt/t3/node"),
        Layer.succeed(HostProcess.IsExecutable, false),
        Layer.succeed(HostProcess.Arguments, ["node", "/opt/t3/bin.mjs", "serve"]),
        Layer.succeed(HostProcess.Environment, {
          Path: "C:\\Windows",
          SystemRoot: "C:\\Windows",
          XDG_RUNTIME_DIR: "/run/user/1000",
          ANTHROPIC_API_KEY: "sk-secret",
          GITHUB_TOKEN: "ghp-secret",
          NODE_OPTIONS: "--require /tmp/hook.js",
        }),
      ),
    ),
  );
  const print = (text: string) => Queue.offer(stdout, new TextEncoder().encode(text));
  return { spawned, written, killed, exit, print, layer };
});

describe("ChromeWorkerLauncher", () => {
  it.effect("starts this program as a worker, with none of the server's credentials", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const launcher = yield* ChromeWorkerLauncher.ChromeWorkerLauncher;
        const worker = yield* launcher.launch;
        yield* worker.send({
          type: "init",
          tokenMode: true,
          tabGroupTitle: "Fix login",
          tabGroupColor: "blue",
        });
        yield* worker.send({ type: "exec", id: 1, code: "1 + 1", timeoutMs: 30_000 });

        const [command] = harness.spawned;
        expect([command?.command, command?.args]).toEqual([
          "/opt/t3/node",
          ["/opt/t3/bin.mjs", "__chrome-worker"],
        ]);
        expect(command?.options.env).toEqual({
          Path: "C:\\Windows",
          SystemRoot: "C:\\Windows",
          XDG_RUNTIME_DIR: "/run/user/1000",
          ELECTRON_RUN_AS_NODE: "1",
        });
        expect(harness.written.map((line) => JSON.parse(line).type)).toEqual(["init", "exec"]);
        expect(harness.written.every((line) => line.endsWith("\n"))).toBe(true);
        expect(JSON.parse(harness.written[0]!)).toEqual({
          type: "init",
          tokenMode: true,
          tabGroupTitle: "Fix login",
          tabGroupColor: "blue",
        });
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("reads the worker's messages and nothing else it printed", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const launcher = yield* ChromeWorkerLauncher.ChromeWorkerLauncher;
        const worker = yield* launcher.launch;
        yield* harness.print(
          '{"type":"open-browser","extensionEndpoint":"ws://127.0.0.1:43210/extension/abc","tabGroupTitle":"Fix login","tabGroupColor":"blue"}\n',
        );
        yield* harness.print('{"id":1,"ok":true,"te');
        yield* harness.print('xt":"2"}\nnot a reply\n{"ok":true}\n');
        yield* harness.print('{"id":2,"ok":false,"error":"TypeError: boom"}\n');
        expect(yield* worker.messages.pipe(Stream.take(3), Stream.runCollect)).toEqual([
          {
            type: "open-browser",
            extensionEndpoint: "ws://127.0.0.1:43210/extension/abc",
            tabGroupTitle: "Fix login",
            tabGroupColor: "blue",
          },
          { id: 1, ok: true, text: "2" },
          { id: 2, ok: false, error: "TypeError: boom" },
        ]);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("reports the worker's exit, and kills it when the session's scope closes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const launcher = yield* ChromeWorkerLauncher.ChromeWorkerLauncher;
        yield* Effect.gen(function* () {
          const worker = yield* launcher.launch;
          const exited = yield* Deferred.make<void>();
          yield* worker.exited.pipe(
            Effect.andThen(Deferred.succeed(exited, undefined)),
            Effect.forkScoped({ startImmediately: true }),
          );
          expect(yield* Deferred.isDone(exited)).toBe(false);
          yield* Deferred.succeed(harness.exit, ChildProcessSpawner.ExitCode(0));
          yield* Deferred.await(exited);
          expect(harness.killed).toEqual([]);
        }).pipe(Effect.scoped);
        expect(harness.killed).toEqual([4100]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
