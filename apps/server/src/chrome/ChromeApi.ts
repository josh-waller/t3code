import type { BrowserContext, Locator, Page } from "playwright-core";

const DEFAULT_SNAPSHOT_CHARS = 40_000;
const BLANK_URL = "about:blank";
/** Providers reject an image whose base64 is over 5 MB. */
const MAX_IMAGE_BYTES = 3_750_000;
const FALLBACK_JPEG_QUALITY = 80;
const CALL_ENDED = "This script's call has ended, so it can no longer drive the browser.";

const HELP = `chrome: helpers for the active tab of your tab group in the user's signed-in browser.
  await chrome.open(url?)               new tab (reuses a blank one); becomes the active tab
  await chrome.goto(url, {waitUntil?})  navigate the active tab
  await chrome.snapshot({maxChars?})    accessibility tree; elements carry [ref=e12]
  await chrome.click(target, opts?)     target is a ref ("e12") or a Playwright selector
  await chrome.fill(target, value)      set an input's value
  await chrome.press(key)               e.g. "Enter", "Control+A"
  await chrome.screenshot({fullPage?, type?})  attaches the image to this call's result
  await chrome.eval(fn, arg?)           run fn in the page and return its JSON-serializable result
  await chrome.waitFor(selectorOrMs, {timeout?})  wait for an element to be visible, or a delay
  await chrome.tabs() / chrome.use(index) / chrome.close(index?)
page, context: the active Playwright Page and its BrowserContext, for anything else.
Top-level const/let/function declarations persist between calls. Refs come from the latest snapshot.`;

export interface ChromeImage {
  readonly dataBase64: string;
  readonly mimeType: "image/png" | "image/jpeg";
}

export interface ChromeApi {
  /** The helper object the REPL exposes as `chrome`. */
  readonly chrome: Readonly<Record<string, unknown>>;
  readonly page: () => Page;
  /** Opens a call: the helpers work, and its screenshots collect, until `endCall`. */
  readonly beginCall: () => void;
  /**
   * Hands over the call's screenshots. Code still running after it, such as a script that timed
   * out, can no longer use the helpers or attach an image to a later call.
   */
  readonly endCall: () => ReadonlyArray<ChromeImage>;
}

interface Call {
  readonly images: Array<ChromeImage>;
}

export function makeChromeApi(context: BrowserContext): ChromeApi {
  let active: Page | undefined;
  let current: Call | undefined;
  // A tab the code opens itself, or a popup, is the one it most likely means next.
  context.on("page", (page) => {
    active = page;
  });

  const live = () => {
    if (current === undefined) throw new Error(CALL_ENDED);
    return current;
  };
  const openPages = () => {
    live();
    return context.pages().filter((page) => !page.isClosed());
  };
  const page = () => {
    live();
    if (active === undefined || active.isClosed()) active = openPages().at(-1);
    if (active === undefined) throw new Error("No tab is open. Call chrome.open(url) first.");
    return active;
  };
  const describe = async (target: Page) => ({ url: target.url(), title: await target.title() });
  /** Snapshot refs look like `e12`, or `f1e12` inside a frame. */
  const locate = (target: string): Locator =>
    page().locator(/^(?:f\d+)?e\d+$/.test(target) ? `aria-ref=${target}` : target);
  const pageAt = (index: number) => {
    const target = openPages()[index];
    if (target === undefined) throw new Error(`No tab at index ${index}. See chrome.tabs().`);
    return target;
  };

  const goto = async (url: string, options?: Parameters<Page["goto"]>[1]) => {
    await page().goto(url, { waitUntil: "domcontentloaded", ...options });
    return describe(page());
  };

  const chrome = {
    open: async (url?: string) => {
      const blank = openPages().find((candidate) => candidate.url() === BLANK_URL);
      active = blank ?? (await context.newPage());
      return url === undefined ? describe(active) : goto(url);
    },
    goto,
    snapshot: async (options?: { readonly maxChars?: number; readonly timeout?: number }) => {
      const target = page();
      const tree = await target.ariaSnapshot({
        mode: "ai",
        ...(options?.timeout === undefined ? {} : { timeout: options.timeout }),
      });
      const limit = options?.maxChars ?? DEFAULT_SNAPSHOT_CHARS;
      const body =
        tree.length <= limit
          ? tree
          : `${tree.slice(0, limit)}\n… [truncated ${tree.length - limit} characters; pass {maxChars} for more]`;
      return `URL: ${target.url()}\nTitle: ${await target.title()}\n\n${body}`;
    },
    click: async (target: string, options?: Parameters<Locator["click"]>[0]) => {
      await locate(target).click(options);
    },
    fill: async (target: string, value: string, options?: Parameters<Locator["fill"]>[1]) => {
      await locate(target).fill(value, options);
    },
    press: async (key: string) => {
      await page().keyboard.press(key);
    },
    screenshot: async (options?: {
      readonly fullPage?: boolean;
      readonly type?: "png" | "jpeg";
      readonly quality?: number;
    }) => {
      const call = live();
      const target = page();
      const capture = (type: "png" | "jpeg", quality: number | undefined) =>
        target.screenshot({
          type,
          fullPage: options?.fullPage ?? false,
          ...(type === "jpeg" && quality !== undefined ? { quality } : {}),
        });
      let type = options?.type ?? "png";
      let data = await capture(type, options?.quality);
      const reencoded =
        data.byteLength > MAX_IMAGE_BYTES &&
        (type === "png" || (options?.quality ?? 100) > FALLBACK_JPEG_QUALITY);
      if (reencoded) {
        if (call !== current) throw new Error(CALL_ENDED);
        type = "jpeg";
        data = await capture(type, FALLBACK_JPEG_QUALITY);
      }
      if (data.byteLength > MAX_IMAGE_BYTES) {
        throw new Error(
          `The screenshot is ${data.byteLength} bytes, over the ${MAX_IMAGE_BYTES} an image can be. Take it without fullPage, or at a lower jpeg quality.`,
        );
      }
      if (call !== current) throw new Error(CALL_ENDED);
      call.images.push({ dataBase64: data.toString("base64"), mimeType: `image/${type}` });
      return `Screenshot attached (${type}${reencoded ? ` at quality ${FALLBACK_JPEG_QUALITY}, as the original was too large` : ""}, ${data.byteLength} bytes).`;
    },
    eval: (fn: string | ((argument: unknown) => unknown), argument?: unknown) =>
      page().evaluate(fn, argument),
    waitFor: async (target: string | number, options?: { readonly timeout?: number }) => {
      if (typeof target === "number") await page().waitForTimeout(target);
      else
        await locate(target)
          .first()
          .waitFor({ state: "visible", ...options });
    },
    tabs: () =>
      Promise.all(
        openPages().map(async (target, index) => ({
          index,
          active: target === active,
          ...(await describe(target)),
        })),
      ),
    use: async (index: number) => {
      active = pageAt(index);
      return describe(active);
    },
    close: async (index?: number) => {
      const target = index === undefined ? page() : pageAt(index);
      await target.close();
      if (target === active) active = undefined;
    },
    help: () => HELP,
  };

  return {
    chrome,
    page,
    beginCall: () => {
      current = { images: [] };
    },
    endCall: () => {
      const images = current?.images ?? [];
      current = undefined;
      return images;
    },
  };
}
