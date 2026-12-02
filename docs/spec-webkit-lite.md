# buu lite mode for WebKit browsers (Search) — spec

Status: GO WITH CHANGES (greenlight 2026-12-02); changes listed at the end are binding. Platform: macOS. Target browser: "Search" (`/Applications/Search.app`, bundle `com.officecommun.search`, WKWebExtension-based, loads Chrome MV3 extensions through a JS shim).

## Problem

buu drives tabs with `chrome.debugger` (CDP) and Playwright `connectOverCDP`. Search loads the buu extension, but its shim stubs `chrome.debugger`: `attach` and `sendCommand` reject with "debugger.attach isn't available in Search", `getTargets` returns `[]`. So `buu js` fails on the first `newPage` (`Target.createTarget`). WebKit has no CDP, so emulating Playwright's CDP use is out of scope.

## Verified facts (2026-12-02, live)

- Search reads the Chrome host folder (`~/Library/Application Support/Google/Chrome/NativeMessagingHosts/`). Binary strings list the Chrome/Chromium/Edge/Brave/Arc/Vivaldi/Opera folders.
- Search does NOT honor the fixed `key`. It gives the unpacked buu extension the ID `ahcnokffonckjanbhbpgoefoonpimhef` (from `~/Library/Application Support/Search/Extensions/installed.json`, entry with `source` = the buu `extension/` folder).
- After adding `chrome-extension://ahcnokffonckjanbhbpgoefoonpimhef/` to `allowed_origins` by hand, `buu status` shows `search ... ext 0.1.0` and `buu tabs` lists the user's tabs. `buu js` then fails with the debugger error above.
- Search's granted permissions for buu: `alarms, nativeMessaging, scripting, site:<all_urls>, storage, tabs`. No `debugger`, no `tabGroups`.
- The shim implements `scripting.executeScript` (`func`/`files`, wraps funcs as `__searchFunction`) and `tabs.*` (query, create, update, remove, reload, group). `tabs.captureVisibleTab` is not in the shim; it may be native WKWebExtension (Safari supports it). Unverified.
- Search's processed copy of the extension: `~/Library/Application Support/Search/Extensions/<id>/` (`background.js` = shim + our code, `search-shim.js`, `search-shim-content.js`). Read it to check API behavior. Never edit it.

## Goal

The same `buu js` workflow works in Search with a reduced, Playwright-like API. Main use: read logged-in pages (billing, dashboards), navigate, click, fill, screenshot. Chromium browsers keep the full Playwright path unchanged.

## Design

### 1. Install / doctor

- `buu install` also adds Search's buu ID to `allowed_origins`: read `installed.json`, take the `id` of each entry whose `source` resolves to this repo's `extension/` folder. Keep the fixed-key ID. Skip quietly if Search is not installed.
- `buu doctor`: if Search is installed and buu is loaded there, check that its ID is in the manifest; print the fix (`buu install`) if not. If buu is not loaded in Search, print one info line (not a failure).

### 2. Capability detection

- `getInfo` adds `cdp: boolean`. The extension sets it by probing once: `chrome.debugger?.attach` exists and is not Search's stub. Simplest robust probe: try `chrome.debugger.getTargets()` and check for the Search error on a no-op attach to a known-bad tab, or detect the shim (`globalThis.__searchShim`-like marker, check the shim source). Pick one, document it.
- `buu status` shows `lite` after the browser name when `cdp` is false.

### 3. Extension RPC (lite)

New methods, used only when `cdp` is false. All existing methods keep working for tab bookkeeping (`listUserTabs`, `createTab`, `claimTab`, `closeTab`, `endSession`, lent tabs, badges). `createTab`/`claimTab` must not call `chrome.debugger` in lite mode. Tab groups stay best effort (`tabGroups` absent → skip).

- `lite.navigate {tabId, url, waitUntil}` → `tabs.update`, then wait for `tabs.onUpdated` status `complete` (timeout from the call).
- `lite.exec {tabId, op, args, world}` → `scripting.executeScript` with one fixed function in the extension that runs a named op. Ops (no eval needed): `query` (count/text/innerText/value/attribute/visible/boundingBox of the Nth match), `click` (scrollIntoView, then dispatch pointerdown/mousedown/pointerup/mouseup/click, plus `.click()` fallback for elements that ignore synthetic mouse events — pick one, document it), `fill` (focus, set value via the native setter, dispatch `input` + `change`), `press` (keydown/keypress/keyup on the active element; Enter submits the form if no handler did), `select`, `check`, `scroll`, `content` (outerHTML), `text` (document.body.innerText), `snapshot` (lite aria snapshot: role/name/text tree of visible elements, capped), `waitFor` (poll a selector state).
- Selectors: CSS, plus Playwright-style `text=...`, `role=button[name="..."]` resolved in the page function (simple implementations: role from tag/ARIA role, name from aria-label/text/label/alt).
- `lite.eval {tabId, source, arg}` → run agent code in the page. Try MAIN world `(0, eval)`; if the page CSP blocks it, return a clear error that says to use the fixed ops. Do not inject `<script>` tags.
- `lite.screenshot {tabId}` → `tabs.captureVisibleTab(windowId, {format: 'png'})`. It only captures the visible tab: if the tab is not active, return the error `buu lite: screenshot needs the tab to be visible; use handoff() or claim the visible tab`. Never raise a tab on our own. If `captureVisibleTab` is missing in Search, the error says so.
- Frames: top frame only in v1 lite.
- Popups/new tabs: `tabs.onCreated` with `openerTabId` in a session → add to the session, like today.

### 4. Kernel (lite)

- When the browser has `cdp: false`, the kernel does not start Playwright. It builds a `LitePage` object per tab that sends RPC through the host. `page`, `newPage()`, `usePage()`, `state`, `print`, `shot()`, `handoff()` keep their names.
- `LitePage` API (subset of Playwright, same signatures where possible): `goto(url, {waitUntil})`, `url()`, `title()`, `reload()`, `goBack()`, `content()`, `evaluate(fnOrString, arg)` (functions are sent as source), `screenshot({path})`, `waitForTimeout(ms)`, `waitForLoadState()`, `waitForSelector(sel, {state, timeout})`, `click(sel)`, `fill(sel, v)`, `press(sel, key)`, `selectOption`, `check`, `textContent`, `innerText`, `inputValue`, `locator(sel)` and `getByRole(role, {name})`, `getByText(text)`, `getByLabel(text)`, `getByPlaceholder(text)` returning a `LiteLocator` with `click, fill, press, textContent, innerText, inputValue, count, nth, first, last, isVisible, waitFor, ariaSnapshot, all, locator`. Locators auto-wait (poll) up to the action timeout like Playwright.
- `page.locator('body').ariaSnapshot()` works (lite snapshot format, YAML-like lines `- role "name"`).
- Anything else on `page` throws `buu lite: <method> is not supported in <browser>; supported: ...`. `context` and `browser` are `null` in lite mode, with the same message on access if feasible.
- `handoff()` reuses the existing marker/card path. Check that it uses only `scripting` + `tabs`; replace any CDP use in lite mode.
- `buu cdp-url` fails in lite mode with a clear message.

### 5. Docs and skill

- `docs/spec.md`: one short "Lite mode (WebKit)" section linking this file.
- `skill/SKILL.md` (and the README): a short "Search (lite mode)" section: what works, what does not (trusted input, iframes, network, Playwright `context`), screenshot needs the visible tab.

## Non-goals

CDP emulation. Trusted input events. Iframes. Network interception. Downloads. Multiple frames. Web Inspector protocol. Any change to the Chromium path behavior.

## Acceptance tests

Unit (no browser): lite selector engine and ops on a jsdom-free fixture (run the page function in Node with a tiny fake DOM only if cheap; otherwise test the kernel → RPC mapping with a fake extension). Existing tests stay green (`npm test` or the repo's test command).

Live in Search (the integrator runs these; the worker may run them read-only if Search is connected):
1. `buu install && buu doctor` green; manifest has both IDs.
2. `buu status` shows `search ... lite`.
3. `buu js "await page.goto('https://example.com'); return await page.title()"` → `"Example Domain"`.
4. `buu js "print(await page.locator('body').ariaSnapshot())"` prints a role tree.
5. `buu claim <id>` of a visible tab, then `await shot()` writes a PNG of that tab.
6. Click + fill on a test page (e.g. `https://httpbin.org/forms/post`): fill a field, read it back with `inputValue`.
7. `buu end` closes session tabs and leaves claimed tabs open.
8. Chrome/Dia unchanged: the existing e2e test passes.

## Build order

1. Install/doctor ID handling + `getInfo.cdp` + status label.
2. Extension lite RPC (navigate, exec ops, eval, screenshot) — guard all `chrome.debugger` calls in lite mode.
3. Kernel `LitePage`/`LiteLocator`, error messages.
4. Tests, docs, skill.

## Greenlight changes (binding; reviewer gpt-6.2-astra, 2026-12-02)

Verdict: GO WITH CHANGES. Where these rows differ from the sections above, these rows win.

| Area | Verified fact → exact spec change |
|---|---|
| Detection | Use `globalThis.__searchShim === true` **in the extension worker** to select Search lite; remove the bad-tab attach probe. Search sets the marker before buu loads, supplies debugger methods when the native namespace is missing, rejects attach/detach/sendCommand with method-specific errors, and resolves `getTargets()` to `[]`. `shim:13–14,68,2747–2758,2991–2993`; processed `background.js:69,5648` |
| `executeScript` / MAIN | Correct §3 to say worker `func` calls and MAIN injections pass unchanged to native WebKit when `executeScript` exists. `__searchFunction` serialization belongs to the embedded-frame relay. Add a live MAIN-world identity test and a separate CSP-blocked `evaluate` test; forwarding `world` alone proves neither outcome. `shim:1628–1643,2150–2165,4286–4299` |
| Screenshot | The shim supplies no `tabs.captureVisibleTab` implementation. Make acceptance #5 conditional on native availability and successful capture; verify the requested tab is active in its own window, discard the result if the active tab changes during capture, and test the unavailable/inactive errors without raising a tab. `shim:3031–3038,3142–3216,4385`; `docs/spec-webkit-lite.md:42,73`; `docs/spec.md:132–135` |
| Tab events / navigation | `onCreated` and `onUpdated` wrap existing native events; Search queues delivery, filters offscreen creations, and enriches URL/title/favicon fields. Register the navigation waiter **before** `tabs.update`, match the target tab and navigation, define supported `waitUntil` values, and clean up on completion, failure, close, or timeout. `shim:4472–4503,4509–4522,4865–4899`; `docs/spec-webkit-lite.md:38,49` |
| Popups / groups | Today CDP `Page.windowOpen` takes priority over `openerTabId`; popup adoption also attaches the debugger. In lite, skip the CDP wait and attach, adopt only a verified session opener, and leave unattributed tabs alone. Skip grouping explicitly when ungranted, since Search supplies group APIs even though buu’s installed grants omit `tabGroups`. `ext:686–695,720–749`; `shim:2486–2489,3184–3195`; Search `installed.json:1` |
| Storage / badges | `storage.session` is a native dependency; the shim wraps an existing `set` and supplies no session-area fallback. Badge text, background color, title and badge-text reads also depend on native APIs; the shim’s text-*color* stub is unrelated. Add a worker-restart persistence check and observe per-tab `ON → RUN → ON`, `WAIT`, and reset across two tabs. `shim:1802,3227–3230,3273–3277,3411–3414,4525`; `ext:37–66,97–121,645` |
| Handoff | Replace the lite marker lookup with the `LitePage.tabId`, validated against the requesting session. The kernel writes the marker via Playwright, the host reads it via CDP `Runtime.evaluate`, and the extension sends that through `chrome.debugger`. Reuse the isolated card, runtime Continue message, toolbar, reveal, and timeout path; test with a real Continue or toolbar click because `test.cardClick` itself uses CDP. `host/kernel.ts:79–90`; `host/hub.ts:171–202`; `ext:379–381,404–425,439–447,610–615,627–635`; `docs/spec.md:142–149` |
| Lent tabs / cleanup | Toolbar lending itself uses tabs, storage and badges. **Claim attaches**; taking back a claimed tab **detaches**, as do close and end-session paths. Gate startup debugger restoration, attach/detach helpers and debugger listeners in lite while retaining ownership, close protection, `takenBack` notification and kernel cancellation. Test `claim --lent`, take-back during a call, and end with the user tab still open. `ext:44–55,221–238,312–345,450–451,538–558,587–605,657–679,690–703`; `host/hub.ts:99–110`; `docs/spec.md:157–164` |
| Host / CLI | Carry `cdp` through handshake, status, registry and worker initialization; default a missing field to the existing Chromium behavior. Skip the lite relay and `connectOverCDP`, create through `Hub.createTab`, claim by **tab ID** instead of URL, and validate session ownership on every lite tab RPC. `cdp-url` currently prints the registry URL directly. `host/main.ts:60–88`; `host/registry.ts:5–12`; `host/hub.ts:118–121,144–158,269–278`; `host/kernel.ts:169–194`; `cli/main.ts:88–90,101–108` |
| Install / acceptance | Search’s enabled entry matches this repo’s extension path and the stated grants; the installed Chrome host manifest already contains both IDs, but reinstall currently overwrites it with the fixed ID alone. Keep source-matched discovery and verify both origins after reinstall. Remove “read-only” from the live install/navigation/claim/end instructions, target Search explicitly, and label the existing e2e as **Chrome for Testing**; it can skip when Chrome is missing and does not exercise Dia. Search `installed.json:1`; Chrome `NativeMessagingHosts/dev.agentropy.buu.json:7–8`; `cli/install.ts:30–48`; `cli/doctor.ts:50`; `docs/spec-webkit-lite.md:68–76`; `test/e2e.test.ts:1,182` |