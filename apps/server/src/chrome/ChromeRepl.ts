// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - The REPL is a node:vm context in the Chrome worker process, outside the Effect runtime.
import { type Pattern, parse } from "acorn";
import * as NodeUtil from "node:util";
import * as NodeVM from "node:vm";

const MAX_OUTPUT_CHARS = 100_000;
const SCRIPT_NAME = "chrome_js";

export type ChromeReplResult =
  | { readonly ok: true; readonly text: string }
  | {
      readonly ok: false;
      readonly text: string;
      readonly error: string;
      /** The code may still be running: whatever it awaited can act after this result. */
      readonly timedOut?: true;
    };

export interface ChromeRepl {
  readonly run: (
    code: string,
    options: { readonly timeoutMs: number; readonly signal?: AbortSignal },
  ) => Promise<ChromeReplResult>;
}

const boundNames = (pattern: Pattern): ReadonlyArray<string> => {
  switch (pattern.type) {
    case "Identifier":
      return [pattern.name];
    case "ObjectPattern":
      return pattern.properties.flatMap((property) =>
        boundNames(property.type === "RestElement" ? property.argument : property.value),
      );
    case "ArrayPattern":
      return pattern.elements.flatMap((element) => (element === null ? [] : boundNames(element)));
    case "RestElement":
      return boundNames(pattern.argument);
    case "AssignmentPattern":
      return boundNames(pattern.left);
    case "MemberExpression":
      return [];
  }
};

/**
 * Wraps `code` in an async function so top-level `await` works, and turns its top-level
 * declarations into assignments on the context so the next call still sees them. The last
 * expression becomes the return value.
 */
function rewrite(code: string, reserved: ReadonlySet<string>): string {
  const program = parse(code, {
    ecmaVersion: "latest",
    sourceType: "script",
    allowAwaitOutsideFunction: true,
    allowReturnOutsideFunction: true,
  });
  const source = (node: { readonly start: number; readonly end: number }) =>
    code.slice(node.start, node.end);
  const edits: Array<{ readonly start: number; readonly end: number; readonly text: string }> = [];
  const hoisted: Array<string> = [];
  const last = program.body.at(-1);
  for (const node of program.body) {
    const names =
      node.type === "VariableDeclaration"
        ? node.declarations.flatMap((declaration) => boundNames(declaration.id))
        : node.type === "FunctionDeclaration" || node.type === "ClassDeclaration"
          ? [node.id.name]
          : [];
    // An assignment to a getter-only global is silently dropped in sloppy mode.
    const clash = names.find((name) => reserved.has(name));
    if (clash !== undefined) {
      throw new SyntaxError(
        `Cannot redeclare '${clash}', a built-in of this REPL; use another name, such as 'my${clash.charAt(0).toUpperCase()}${clash.slice(1)}'.`,
      );
    }
    if (node.type === "VariableDeclaration") {
      const assignments = node.declarations.map(
        (declaration) =>
          `(${source(declaration.id)} = ${declaration.init ? source(declaration.init) : "undefined"})`,
      );
      edits.push({ start: node.start, end: node.end, text: `void (${assignments.join(", ")});` });
    } else if (node.type === "FunctionDeclaration") {
      hoisted.push(`globalThis.${node.id.name} = ${node.id.name};`);
    } else if (node.type === "ClassDeclaration") {
      edits.push({ start: node.start, end: node.start, text: `${node.id.name} = ` });
      edits.push({ start: node.end, end: node.end, text: ";" });
    } else if (node === last && node.type === "ExpressionStatement") {
      edits.push({
        start: node.start,
        end: node.end,
        text: `return (${source(node.expression)});`,
      });
    }
  }
  const body = edits
    .toSorted((left, right) => right.start - left.start || right.end - left.end)
    .reduce((text, edit) => text.slice(0, edit.start) + edit.text + text.slice(edit.end), code);
  // The code stays on line 1 so error positions match what the caller wrote.
  return `(async () => {${hoisted.join("")}${body}\n})()`;
}

// Values come from the context's realm, where `instanceof Error` is false.
function formatError(error: unknown): string {
  if (!NodeUtil.types.isNativeError(error)) return `Uncaught ${NodeUtil.inspect(error)}`;
  const line = new RegExp(`${SCRIPT_NAME}:(\\d+)`).exec(error.stack ?? "")?.[1];
  return `${error.name}: ${error.message}${line === undefined ? "" : ` (line ${line})`}`;
}

const formatValue = (value: unknown) =>
  typeof value === "string"
    ? value
    : NodeUtil.inspect(value, {
        depth: 4,
        breakLength: 120,
        maxArrayLength: 200,
        maxStringLength: 20_000,
      });

const truncate = (text: string) =>
  text.length <= MAX_OUTPUT_CHARS
    ? text
    : `${text.slice(0, MAX_OUTPUT_CHARS)}\n… [truncated ${text.length - MAX_OUTPUT_CHARS} characters]`;

/**
 * A JavaScript context that keeps its bindings between calls. `globals` are defined on it as
 * given, so a getter stays live and cannot be redeclared. A `node:vm` context only keeps Node's
 * globals out of scope: code can still climb to the host process through any object it is handed,
 * so the worker running it holds only its own session and a minimal environment.
 */
export function makeChromeRepl(globals: PropertyDescriptorMap = {}): ChromeRepl {
  const timeouts = new WeakSet<Error>();
  const reserved = new Set(
    Object.entries(globals).flatMap(([name, descriptor]) =>
      descriptor.get !== undefined && descriptor.set === undefined ? [name] : [],
    ),
  );
  const logs: Array<string> = [];
  const log =
    (prefix: string) =>
    (...values: ReadonlyArray<unknown>) => {
      logs.push(prefix + NodeUtil.format(...values));
    };
  const console = {
    log: log(""),
    info: log(""),
    debug: log(""),
    warn: log("[warn] "),
    error: log("[error] "),
  };
  const context = NodeVM.createContext(
    Object.defineProperties(
      {
        console,
        URL,
        URLSearchParams,
        TextEncoder,
        TextDecoder,
        AbortController,
        setTimeout,
        clearTimeout,
      },
      globals,
    ),
  );

  const evaluate = async (
    code: string,
    options: { readonly timeoutMs: number; readonly signal?: AbortSignal },
  ) => {
    options.signal?.throwIfAborted();
    const script = new NodeVM.Script(rewrite(code, reserved), { filename: SCRIPT_NAME });
    // The vm timeout stops a loop that never yields; the timer covers what the code awaits.
    const pending: Promise<unknown> = script.runInContext(context, { timeout: options.timeoutMs });
    pending.catch(() => {});
    const interrupted = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      const timeout = new Error(`Timed out after ${options.timeoutMs} ms.`);
      timeouts.add(timeout);
      interrupted.reject(timeout);
    }, options.timeoutMs);
    const onAbort = () => interrupted.reject(new Error("Cancelled."));
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      return await Promise.race([pending, interrupted.promise]);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }
  };

  return {
    run: async (code, options) => {
      const output = (tail: string) =>
        truncate([...logs.splice(0), tail].filter(Boolean).join("\n"));
      try {
        const value = await evaluate(code, options);
        return { ok: true, text: output(value === undefined ? "" : formatValue(value)) };
      } catch (error) {
        const timedOut =
          NodeUtil.types.isNativeError(error) &&
          (timeouts.has(error) ||
            ("code" in error && error.code === "ERR_SCRIPT_EXECUTION_TIMEOUT"));
        return {
          ok: false,
          text: output(""),
          error: formatError(error),
          ...(timedOut ? { timedOut: true } : {}),
        };
      }
    },
  };
}
