import { describe, expect, it, vi } from "@effect/vitest";
import type { BrowserContext } from "playwright-core";

import { makeChromeApi } from "./ChromeApi.ts";
import { makeChromeRepl } from "./ChromeRepl.ts";

const options = { timeoutMs: 5_000 };

describe("ChromeRepl", () => {
  it.each([
    ["const", ["const x = 1"], "x + 2", "3"],
    ["let and var", ["let a = 1; var b = 2", "a += 10"], "a + b", "13"],
    ["a function", ["function double(n) { return n * 2 }"], "double(21)", "42"],
    ["a class", ["class Point { constructor(x) { this.x = x } }"], "new Point(3).x", "3"],
    [
      "destructuring",
      ["const { a, b: [c, ...rest] } = { a: 1, b: [2, 3, 4] }"],
      "a + c + rest.length",
      "5",
    ],
    ["a redeclaration", ["const x = 1", "const x = 2"], "x", "2"],
    ["an awaited value", ["const v = await Promise.resolve(5)"], "await v * 2", "10"],
  ])("keeps %s between calls", async (_name, setup, code, text) => {
    const repl = makeChromeRepl();
    for (const line of setup) expect(await repl.run(line, options)).toMatchObject({ ok: true });
    expect(await repl.run(code, options)).toEqual({ ok: true, text });
  });

  it("returns the last expression and what the code logged", async () => {
    const repl = makeChromeRepl();
    expect(
      await repl.run(
        'console.log("a", { b: 1 }); console.warn("careful"); ({ done: true })',
        options,
      ),
    ).toEqual({ ok: true, text: "a { b: 1 }\n[warn] careful\n{ done: true }" });
    expect(await repl.run("return 'early'; 2", options)).toEqual({ ok: true, text: "early" });
  });

  it("reports an error and keeps earlier bindings", async () => {
    const repl = makeChromeRepl();
    await repl.run("const kept = 7", options);
    expect(await repl.run('console.log("before");\nthrow new TypeError("boom")', options)).toEqual({
      ok: false,
      text: "before",
      error: "TypeError: boom (line 2)",
    });
    expect(await repl.run("const = 1", options)).toMatchObject({
      ok: false,
      error: expect.stringContaining("SyntaxError"),
    });
    expect(await repl.run("kept", options)).toEqual({ ok: true, text: "7" });
  });

  it("puts its globals in scope, and not Node's", async () => {
    let page = "first";
    const repl = makeChromeRepl({ page: { enumerable: true, get: () => page } });
    expect(
      await repl.run("[typeof process, typeof require, typeof Buffer, page].join()", options),
    ).toEqual({ ok: true, text: "undefined,undefined,undefined,first" });
    page = "second";
    expect(await repl.run("page", options)).toEqual({ ok: true, text: "second" });
  });

  it.each([
    ["const", "const page = 1"],
    ["a destructured let", "let { a, b: [page] } = { a: 1, b: [2] }"],
    ["a function", "function page() {}"],
    ["a class", "class page {}"],
  ])("refuses %s that would shadow a live global", async (_name, code) => {
    const repl = makeChromeRepl({ page: { enumerable: true, get: () => "live" } });
    expect(await repl.run(code, options)).toEqual({
      ok: false,
      text: "",
      error:
        "SyntaxError: Cannot redeclare 'page', a built-in of this REPL; use another name, such as 'myPage'.",
    });
    expect(await repl.run("const myPage = page; myPage", options)).toEqual({
      ok: true,
      text: "live",
    });
  });

  it("stops code that never settles", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const repl = makeChromeRepl();
      const pending = repl.run("await new Promise(() => {})", { timeoutMs: 1_000 });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await pending).toEqual({
        ok: false,
        text: "",
        error: "Error: Timed out after 1000 ms.",
        timedOut: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a script that timed out from attaching a screenshot to the next call", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const shot = Promise.withResolvers<Buffer>();
      const slowPage = { isClosed: () => false, screenshot: () => shot.promise };
      const context = { on: () => undefined, pages: () => [slowPage] };
      const api = makeChromeApi(context as unknown as BrowserContext);
      const repl = makeChromeRepl({ chrome: { enumerable: true, get: () => api.chrome } });

      api.beginCall();
      const first = repl.run(
        "await chrome.screenshot().catch((error) => { staleError = error.message })",
        { timeoutMs: 1_000 },
      );
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await first).toMatchObject({ ok: false, timedOut: true });
      expect(api.endCall()).toEqual([]);
      expect(() => api.page()).toThrow("call has ended");

      api.beginCall();
      shot.resolve(Buffer.from("png"));
      await vi.advanceTimersByTimeAsync(0);
      expect(await repl.run("staleError", options)).toEqual({
        ok: true,
        text: "This script's call has ended, so it can no longer drive the browser.",
      });
      expect(api.endCall()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-encodes a screenshot too large to attach, and refuses one that stays too large", async () => {
    const sizes = { png: 4_000_000, jpeg: 1_000 };
    const captures: Array<unknown> = [];
    const page = {
      isClosed: () => false,
      screenshot: async (shot: { readonly type: "png" | "jpeg" }) => {
        captures.push(shot);
        return Buffer.alloc(sizes[shot.type]);
      },
    };
    const context = { on: () => undefined, pages: () => [page] };
    const api = makeChromeApi(context as unknown as BrowserContext);
    const repl = makeChromeRepl({ chrome: { enumerable: true, get: () => api.chrome } });

    api.beginCall();
    expect(await repl.run("await chrome.screenshot()", options)).toEqual({
      ok: true,
      text: "Screenshot attached (jpeg at quality 80, as the original was too large, 1000 bytes).",
    });
    expect(captures).toEqual([
      { type: "png", fullPage: false },
      { type: "jpeg", fullPage: false, quality: 80 },
    ]);
    expect(api.endCall()).toEqual([
      { dataBase64: Buffer.alloc(1_000).toString("base64"), mimeType: "image/jpeg" },
    ]);

    sizes.jpeg = 3_800_000;
    api.beginCall();
    expect(await repl.run("await chrome.screenshot()", options)).toMatchObject({
      ok: false,
      error: expect.stringContaining("The screenshot is 3800000 bytes, over the 3750000"),
    });
    expect(api.endCall()).toEqual([]);
  });

  it("stops a loop that never yields, and a cancelled call", async () => {
    const repl = makeChromeRepl();
    expect(await repl.run("while (true) {}", { timeoutMs: 50 })).toMatchObject({
      ok: false,
      error: expect.stringContaining("timed out"),
      timedOut: true,
    });
    const abort = new AbortController();
    const pending = repl.run("await new Promise(() => {})", { ...options, signal: abort.signal });
    abort.abort();
    expect(await pending).toEqual({ ok: false, text: "", error: "Error: Cancelled." });
  });
});
