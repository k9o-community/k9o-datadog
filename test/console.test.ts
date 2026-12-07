/**
 * Console UI tests (no DOM; the page is rendered to static markup):
 *   - CONSOLE_ROUTES_MAP keys match manifest.surfaces.console.routes
 *   - resolveRoute (route string from the host context) and the host bridge in src/ui/host.ts
 *   - the empty state makes no API call; a selected site renders its header
 */

import { describe, expect, test } from "bun:test";
import { ConnectionSync, CONSOLE_ROUTES_MAP, resolveRoute, _statusPath, _stateForLoadError } from "../src/console.tsx";
import { ApiError as _ApiError } from "../src/ui/host.ts";
import { manifest } from "../manifest.ts";

describe("CONSOLE_ROUTES_MAP — route keys match manifest declaration", () => {
  test("the iframe serves exactly the one declared route, and no install route", () => {
    expect(Object.keys(CONSOLE_ROUTES_MAP)).toEqual(["/extensions-admin/datadog/accounts/:account_id/monitors"]);
    expect(CONSOLE_ROUTES_MAP["/extensions-admin/datadog/accounts/:account_id/monitors"]).toBe(ConnectionSync);
    expect([...(manifest.surfaces?.console?.routes ?? [])]).toEqual(Object.keys(CONSOLE_ROUTES_MAP));
  });
});

test("the status call is made with the site encoded in the query", () => {
  expect(_statusPath("us1")).toBe("/sync/status?account_id=us1");
  expect(_statusPath("a b&c")).toBe("/sync/status?account_id=a%20b%26c");
});

// ---------------------------------------------------------------------------
// Iframe route choice + Console host bridge
// ---------------------------------------------------------------------------

import { _fmtEpoch } from "../src/console.tsx";
import { createHost, applyTheme, ApiError } from "../src/ui/host.ts";

describe("resolveRoute — view from the host's route string", () => {
  test("the state page carries its account id", () => {
    expect(resolveRoute("accounts/us1/monitors")).toEqual({ view: "sync", params: { account_id: "us1" } });
    expect(resolveRoute("accounts/us%2F2/monitors")).toEqual({ view: "sync", params: { account_id: "us/2" } });
  });
  test("leading and trailing slashes are ignored", () => {
    expect(resolveRoute("/accounts/us1/monitors/").params).toEqual({ account_id: "us1" });
    expect(resolveRoute("//accounts/us1/monitors//").params).toEqual({ account_id: "us1" });
  });
  test("absent, empty or unknown routes show the state dashboard without an account", () => {
    for (const r of [undefined, "", "/", "install", "accounts/us1", "accounts//monitors", "accounts/a/b/monitors", "accounts/%E0%A4%A/monitors"]) {
      expect(resolveRoute(r)).toEqual({ view: "sync", params: {} });
    }
  });
});

test("_fmtEpoch shows a dash for a missing time", () => {
  expect(_fmtEpoch(undefined)).toBe("—");
});

type Listener = (e: { source: unknown; origin: string; data: unknown }) => void;
function fakeWindow() {
  const listeners: Listener[] = [];
  const sent: { msg: any; origin: string }[] = [];
  const parent = { postMessage: (msg: unknown, origin: string) => sent.push({ msg, origin }) };
  const win = {
    parent,
    document: { documentElement: { classList: { add() {}, remove() {} }, style: { setProperty() {} } } },
    addEventListener: (_: string, l: Listener) => listeners.push(l),
    removeEventListener: () => {},
  };
  const deliver = (origin: string, data: unknown, source: unknown = parent) => listeners.forEach((l) => l({ source, origin, data }));
  return { win: win as unknown as Window, sent, deliver };
}

describe("createHost — Console bridge", () => {
  test("acks the context, pins the Console origin and sends nothing to '*'", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: { projectSlug: "p" } });
    await host.whenReady();
    expect(sent[0]).toEqual({ msg: { type: "k9o:ext:ack" }, origin: "https://console.example" });
    host.toast("success", "Done.");
    expect(sent[1]?.origin).toBe("https://console.example");
    expect(sent.every((s) => s.origin !== "*")).toBe(true);
  });

  test("an api call resolves with the host's answer and rejects with its error", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: {} });
    const ok = host.api("GET", "/sync/status");
    const id = (sent.at(-1)!.msg.payload as { requestId: string }).requestId;
    deliver("https://console.example", { type: "k9o:host:api-response", payload: { requestId: id, ok: true, status: 200, data: { a: 1 } } });
    expect(await ok).toEqual({ status: 200, data: { a: 1 } });

    const bad = host.api("GET", "/sync/status?account_id=us1");
    const id2 = (sent.at(-1)!.msg.payload as { requestId: string }).requestId;
    deliver("https://console.example", { type: "k9o:host:api-response", payload: { requestId: id2, ok: false, status: 503, error: { code: "X", message: "down" } } });
    await expect(bad).rejects.toMatchObject({ code: "X", status: 503, message: "down" });
  });

  test("a reply from another origin or another window is ignored", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: {} });
    const p = host.api("GET", "/x");
    const id = (sent.at(-1)!.msg.payload as { requestId: string }).requestId;
    const reply = { type: "k9o:host:api-response", payload: { requestId: id, ok: true, status: 200, data: {} } };
    deliver("https://evil.example", reply);
    deliver("https://console.example", reply, {});
    let settled = false;
    void p.then(() => (settled = true), () => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    host.dispose();
    await expect(p).rejects.toBeInstanceOf(ApiError);
  });

  test("refuses to call before the Console has answered", async () => {
    const { win } = fakeWindow();
    await expect(createHost(win).api("GET", "/x")).rejects.toMatchObject({ code: "API_NO_HOST" });
  });
});

test("applyTheme writes only custom properties", () => {
  const set: Record<string, string> = {};
  const cls = new Set<string>();
  const root = { style: { setProperty: (k: string, v: string) => (set[k] = v) }, classList: { add: (c: string) => cls.add(c), remove: (c: string) => cls.delete(c) } } as unknown as HTMLElement;
  applyTheme(root, { tokens: { "--color-text-primary": "#fff", color: "red" }, theme: "dark" });
  expect(set).toEqual({ "--color-text-primary": "#fff" });
  expect(cls.has("dark")).toBe(true);
});

describe("createHost — route from the context", () => {
  const ctx = (route?: unknown) => ({ type: "k9o:host:context", payload: route === undefined ? {} : { route } });

  test("a context without a route gives an empty route", async () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    expect(host.route()).toBe("");
    deliver("https://console.example", ctx());
    expect((await host.whenReady()).route).toBe("");
    expect(host.route()).toBe("");
  });

  test("reads the route and notifies when a later context changes it", async () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    const seen: string[] = [];
    host.onRoute((r) => seen.push(r));
    deliver("https://console.example", ctx("accounts/us1/monitors"));
    await host.whenReady();
    expect(host.route()).toBe("accounts/us1/monitors");
    deliver("https://console.example", ctx("accounts/us1/monitors"));
    deliver("https://console.example", ctx("accounts/eu1/monitors"));
    deliver("https://console.example", ctx());
    expect(seen).toEqual(["accounts/us1/monitors", "accounts/eu1/monitors", ""]);
  });

  test("a non-string route is ignored and unsubscribe stops notifications", () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    const seen: string[] = [];
    const off = host.onRoute((r) => seen.push(r));
    deliver("https://console.example", ctx(42));
    expect(host.route()).toBe("");
    off();
    deliver("https://console.example", ctx("accounts/a/state"));
    expect(seen).toEqual([]);
  });

  test("a context from another window does not change the route", () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", ctx("accounts/a/state"), {});
    expect(host.route()).toBe("");
  });
});


import { _needsSelection } from "../src/console.tsx";
import { createElement } from "react";
// @ts-expect-error react-dom/server ships no types here (only used by this test)
import { renderToStaticMarkup } from "react-dom/server";

describe("ConnectionSync page", () => {
  test("_needsSelection is true for undefined, empty and blank ids, false for a real site", () => {
    expect(_needsSelection(undefined)).toBe(true);
    expect(_needsSelection("")).toBe(true);
    expect(_needsSelection("  ")).toBe(true);
    expect(_needsSelection("us1")).toBe(false);
  });

  test("an empty site renders the empty state and issues no api() call", () => {
    const calls: unknown[][] = [];
    const host = { api: async (...a: unknown[]) => { calls.push(a); return { data: {} }; }, toast: () => {} };
    const html = renderToStaticMarkup(createElement(ConnectionSync as never, { host, params: {} } as never));
    expect(html).toContain("No site selected");
    expect(calls).toHaveLength(0);
  });

  test("with a site the page renders its header, read-only (no install or rotate controls)", () => {
    const host = { api: async () => ({ data: {} }), toast: () => {} };
    const html = renderToStaticMarkup(createElement(ConnectionSync as never, { host, params: { account_id: "us1" } } as never));
    expect(html).not.toContain("No site selected");
    expect(html).toContain("us1");
    expect(html).toContain("connection and sync");
    for (const word of ["Install", "Rotate", "Sync now", "Disconnect"]) expect(html).not.toContain(word);
    expect(html.toLowerCase()).not.toContain("product");
  });
});

describe("load errors", () => {
  test("a 404 is the empty state, not the error notice", () => {
    expect(_stateForLoadError(new _ApiError("not_found", "No Datadog site with that id is connected.", 404))).toEqual({ status: "empty" });
  });
  test("other statuses and plain errors stay on the error notice", () => {
    expect(_stateForLoadError(new _ApiError("boom", "Server broke", 500))).toEqual({ status: "error", message: "Server broke" });
    expect(_stateForLoadError(new _ApiError("x", "Denied", 403))).toEqual({ status: "error", message: "Denied" });
    expect(_stateForLoadError(new Error("offline"))).toEqual({ status: "error", message: "offline" });
  });
});
