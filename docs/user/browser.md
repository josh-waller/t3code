# Built-in browser

T3 Code includes a built-in preview browser beside your conversation so you and your agents can inspect local dev servers, annotate UI issues, record flows, and test web apps without leaving the thread.

## Open and navigate

- Open the right panel in a thread and choose **Browser** (or click a running dev server in the thread's **Servers** list).
- **Local vs. remote**: On the desktop app, tabs for your local environment run natively. On web, mobile, or remote environments, tabs stream from the host's headless Chromium (~120 MB one-time download; see [Browser host setup](./remote-access.md#browser-host-setup)). On desktop, tabs you open for a remote environment can also load locally over the [preview tunnel](./remote-access.md#browser-on-a-remote-environment).
- **Find on page**: Press `mod+f` inside a desktop browser tab (or use its **⋮** menu if the page intercepts `mod+f`).
- **Default browser (macOS)**: You can set the desktop app as your [default web browser](./default-browser.md).

## Profiles, viewports, and settings

Configure defaults in **Settings → Browser**:

- **Browser profiles**: Maintain separate cookie/storage profiles and set a **Default browser profile**. Desktop users can copy signed-in cookies from Chrome, Safari, Firefox, Zen, or Helium ([Import browser sessions](./browser-import.md)).
- **Viewport, zoom & appearance**: Set **Default browser viewport** (fill, freeform, or phone/tablet presets with portrait/landscape rotation), **Default browser zoom**, and **Default browser appearance** (system/light/dark).
- **Links & search**: Configure **Open links in** and **Search engine**.

## Pick elements, annotate, and record

- **Element picker & annotations**: Pick elements or annotate regions on the page to attach them directly into the composer as inline context chips.
- **Screen recordings**: Record browser interactions directly from the tab toolbar. Configure **Browser recording frame rate**, **Show key presses in recordings**, and **Show mouse presses in recordings** in **Settings → Browser**.

## Agent browser access

Agents can open tabs, navigate, click, type, inspect accessibility snapshots, and take screenshots using T3 Code's `preview_*` tools.

- Toggle **Settings → Browser → Agent browser access** (per environment or project override; takes effect when the next agent session starts).
- **Floating preview**: By default, agent-opened tabs float over chat, and closing the right panel floats its browser tab (**Settings → Browser → Auto-show floating preview**). Turn this off to open agent tabs in the right panel instead and to close the panel without a float.
- **Take control**: Click **Take control** before interacting with an agent's tab, and release control when you want the agent to resume.

## Signed-in Chrome

Agents can also drive your everyday Chrome or Edge on the environment's machine, already signed in to your accounts. Use it for sites the built-in browser can't reach with your session: on Windows, Chrome and Edge encrypt cookies so they [can't be imported](./browser-import.md#platform-notes) into a preview profile. For local dev servers and anything that doesn't need your real accounts, the built-in browser is the better fit.

1. Open **Settings → Browser** and choose **Set up** next to **Signed-in Chrome**. Pick one environment first; the browser and profile belong to that machine.
2. Choose **Chrome** or **Edge** and the profile to use, or leave **Auto-detect** to use the profile that has the extension.
3. Install Microsoft's [Playwright Extension](https://chromewebstore.google.com/detail/playwright-mcp-bridge/mmlmfjhmonkocbjadbfplnigmagldckm) in that profile, then choose **Refresh**.
4. Optionally paste the token shown in the extension's settings. Without it, the browser asks you to approve each connection; with it, agents connect without a prompt, and only to that profile.
5. Choose **Test connection**, then **Save**, and turn on **Signed-in Chrome**.

It applies from each thread's next agent session.

- **Off by default.** It works on macOS, Windows, and Linux hosts, and only in threads running with **Full access**.
- **Its own tab group.** Each thread works in its own tab group, and ending its session closes only the tabs it opened, never your browser. Connecting still gives the agent browser-level access to the signed-in sessions in that profile, so choose a profile you are comfortable sharing.
- **Stored on the host.** A saved token is kept in the environment's encrypted secret store and never shown again; use **Clear token** to go back to approving connections in the browser. When set, Microsoft's Playwright Extension receives the token in the `connect.html` URL passed to the browser (`connect.js` strips it from the address bar via `history.replaceState`, though on a cold browser start it is present in the browser's launch arguments, matching Microsoft's official extension flow).
- Turning it off, switching browser or profile, or changing or clearing the token ends the agent sessions using it.
