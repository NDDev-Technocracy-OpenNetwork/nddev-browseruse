// The worker's own-life rules against a scripted chrome API. Each test loads a fresh worker, holds
// Chrome's answers where a race lies, and checks what the host and Chrome see.
import { expect, test, vi } from "vitest";
import { Groups } from "../src/groups.js";

type Message = Record<string, unknown>;
type Listener = (...args: unknown[]) => unknown;
type Tab = {
  id: number;
  groupId: number;
  windowId: number;
  url: string;
  autoDiscardable?: boolean;
};
type Session = { tabId: number; sessionId?: string };
type Download = {
  id: number;
  url: string;
  finalUrl: string;
  filename: string;
  state: string;
  fileSize: number;
  bytesReceived: number;
  error?: string;
};

class Event {
  readonly listeners: Listener[] = [];
  addListener(listener: Listener): void {
    this.listeners.push(listener);
  }
  fire(...args: unknown[]): void {
    for (const listener of this.listeners) listener(...args);
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// Chrome as far as the worker uses it: tabs in groups, debugger sessions, and one native port.
class Browser {
  readonly tabs = new Map<number, Tab>();
  readonly sessions = new Set<number>();
  readonly held = new Map<number, ReturnType<typeof deferred>>();
  readonly failingDetach = new Set<number>();
  readonly heldDetach = new Map<number, ReturnType<typeof deferred>>();
  // Every detach the worker attempted, whether Chrome accepted it or not.
  readonly detachAttempts: number[] = [];
  // Commands that fail, and commands whose answer waits, by method.
  readonly failing = new Set<string>();
  readonly heldCommands = new Map<string, ReturnType<typeof deferred>>();
  readonly actions: string[] = [];
  afterUngroup: ((id: number) => void) | undefined;
  readonly notifications: { id: string; message: string }[] = [];
  // Notifications Chrome still shows, by id, and the clears and focus calls the worker made.
  readonly shown = new Set<string>();
  readonly focus: string[] = [];
  readonly notificationClicked = new Event();
  readonly notificationButton = new Event();
  readonly evaluated: string[] = [];
  // Every command sent to Chrome, as "method tab" or "method tab/session".
  readonly commands: string[] = [];
  // Tabs whose frames the worker removed foreign iframes from, and cleanups that wait, by tab.
  readonly scripted: number[] = [];
  readonly heldScripts = new Map<number, ReturnType<typeof deferred>>();
  readonly insertedStyles: unknown[] = [];
  readonly removedStyles: unknown[] = [];
  readonly documents = new Map<number, string>();
  heldStyle: ReturnType<typeof deferred> | undefined;
  readonly menu = new Event();
  // Downloads Chrome knows, by id, and the files and list entries the worker removed.
  readonly downloads = new Map<number, Download>();
  readonly removed: string[] = [];
  readonly downloadCreated = new Event();
  readonly downloadChanged = new Event();
  readonly navigationTarget = new Event();
  readonly posted: Message[] = [];
  readonly port = { onMessage: new Event(), onDisconnect: new Event() };
  // The execution context of each Runtime.evaluate: 7 is the worker's isolated world.
  readonly worlds: (number | undefined)[] = [];
  // The action badge as the worker last set it, and messages from the extension's own pages.
  badge = "";
  readonly popup = new Event();
  readonly storageChanged = new Event();
  readonly alarms = new Event();
  readonly alarmCreated: (number | undefined)[] = [];
  // The owner's stored settings, an answer of local storage that waits, and the browser start
  // and install events the worker listens to.
  stored: Record<string, unknown> = { consentRevision: 1 };
  managedStored: Record<string, unknown> = {};
  hostVersion = "0.2.7";
  aboutHeld: ReturnType<typeof deferred> | undefined;
  manifest: { version: string; key?: string } = { version: "0.0.4" };
  installType: "admin" | "development" | "normal" = "normal";
  readonly updateAvailable = new Event();
  controlStartsBlank = false;
  failNextGroup = false;
  storageHeld: ReturnType<typeof deferred> | undefined;
  reloadStorageHeld: ReturnType<typeof deferred> | undefined;
  reloadStorageOperations = 0;
  reloadStorageSettlements = 0;
  reloads = 0;
  readonly startup = new Event();
  readonly installed = new Event();
  // The window of each tab group, and every tab the worker created with the window it named.
  readonly groupWindows = new Map<number, number>();
  readonly groupTitles = new Map<number, { title: string; color: string }>();
  readonly claimGroups: number[] = [];
  private readonly plannedGroups = new Map<number, number>();
  readonly explicitTabs: Tab[] = [];
  readonly attachStarted = new Set<number>();
  nextGroup = 99;
  readonly created: { url: string; windowId: number | undefined }[] = [];
  readonly events = {
    tabsCreated: new Event(),
    tabsUpdated: new Event(),
    tabsRemoved: new Event(),
    detached: new Event(),
    cdp: new Event(),
  };
  private next = 100;

  constructor(groups: Record<string, number>, tabs: [number, number][]) {
    this.groups = groups;
    for (const [id, groupId] of tabs)
      this.tabs.set(id, { id, groupId, windowId: 1, url: "https://example.test/" });
  }
  readonly groups: Record<string, number>;
  sessionStorage: Record<string, unknown> = {};

  tab(id: number): Tab {
    const tab = this.tabs.get(id);
    if (!tab) throw new Error(`No tab with id: ${id}.`);
    return tab;
  }

  // The owner drags a tab into another group, or out of every group with -1.
  move(id: number, groupId: number): void {
    this.tab(id).groupId = groupId;
    this.events.tabsUpdated.fire(id, { groupId });
  }

  // Chrome starts a download and later finishes it, as its downloads API reports them.
  download(id: number, url: string, finalUrl = url): Download {
    const item = {
      id,
      url,
      finalUrl,
      filename: "",
      state: "in_progress",
      fileSize: 0,
      bytesReceived: 0,
    };
    this.downloads.set(id, item);
    this.downloadCreated.fire({ ...item });
    return item;
  }

  finish(id: number, filename: string, state = "complete"): void {
    const item = this.downloads.get(id);
    if (!item) throw new Error(`No download ${id}`);
    Object.assign(item, { filename, state, fileSize: 5, bytesReceived: 5 });
    this.downloadChanged.fire({ id, filename: { current: filename } });
    this.downloadChanged.fire({ id, state: { current: state } });
  }

  // Chrome ends a debugger session by itself.
  end(id: number): void {
    this.sessions.delete(id);
    this.events.detached.fire({ tabId: id }, "target_closed");
  }

  api() {
    const event = () => new Event();
    return {
      storage: {
        local: {
          get: async () => {
            await this.storageHeld?.promise;
            return { ...this.stored };
          },
          set: async (values: Record<string, unknown>) => {
            Object.assign(this.stored, values);
            if ("reloadedFor" in values) {
              this.reloadStorageOperations++;
              await this.reloadStorageHeld?.promise;
              this.reloadStorageSettlements++;
            }
          },
          remove: async (key: string) => {
            delete this.stored[key];
            if (key === "reloadedFor") {
              this.reloadStorageOperations++;
              await this.reloadStorageHeld?.promise;
              this.reloadStorageSettlements++;
            }
          },
        },
        managed: {
          get: async () => ({ ...this.managedStored }),
        },
        onChanged: this.storageChanged,
        session: {
          get: async () => ({ groups: this.groups, ...this.sessionStorage }),
          set: async (values: Record<string, unknown>) =>
            Object.assign(this.sessionStorage, values),
        },
      },
      alarms: {
        create: async (_name: string, options?: { delayInMinutes?: number }) => {
          this.alarmCreated.push(options?.delayInMinutes);
        },
        clear: async () => true,
        onAlarm: this.alarms,
      },
      action: {
        setBadgeText: async ({ text }: { text: string }) => {
          this.badge = text;
        },
        setBadgeBackgroundColor: async () => {},
      },
      management: {
        getSelf: async () => ({ installType: this.installType }),
      },
      runtime: {
        id: "worker",
        getURL: (path: string) => `chrome-extension://worker/${path}`,
        getManifest: () => this.manifest,
        reload: () => {
          this.reloads++;
        },
        connectNative: () => ({
          postMessage: (message: Message) => {
            this.posted.push(message);
            if (message.type === "about") {
              const reply = () =>
                this.port.onMessage.fire({
                  type: "about",
                  version: this.hostVersion,
                  commit: "fixture",
                });
              if (this.aboutHeld) void this.aboutHeld.promise.then(reply);
              else queueMicrotask(reply);
            }
          },
          onMessage: this.port.onMessage,
          onDisconnect: this.port.onDisconnect,
        }),
        onMessage: this.popup,
        onStartup: this.startup,
        onInstalled: this.installed,
        onUpdateAvailable: this.updateAvailable,
      },
      tabs: {
        get: async (id: number) => this.tab(id),
        query: async ({ groupId }: { groupId?: number }) =>
          [...this.tabs.values()].filter((tab) => groupId === undefined || tab.groupId === groupId),
        create: async ({ url, windowId }: { url: string; windowId?: number }) => {
          const control = url.includes("group.html#");
          const planned = control ? this.claimGroups.shift() : undefined;
          const fixture = control ? undefined : this.explicitTabs.shift();
          const tab = {
            id: fixture?.id ?? this.next++,
            groupId: -1,
            windowId:
              windowId ?? (planned === undefined ? 1 : (this.groupWindows.get(planned) ?? 1)),
            url: this.controlStartsBlank && control ? "about:blank" : url,
            ...(this.controlStartsBlank && control ? { pendingUrl: url } : {}),
            ...(fixture?.autoDiscardable === undefined
              ? {}
              : { autoDiscardable: fixture.autoDiscardable }),
          };
          if (planned !== undefined) this.plannedGroups.set(tab.id, planned);
          this.created.push({ url, windowId });
          this.tabs.set(tab.id, tab);
          return tab;
        },
        group: async ({ tabIds, groupId }: { tabIds: number[]; groupId?: number }) => {
          if (this.failNextGroup) {
            this.failNextGroup = false;
            throw new Error("group failed");
          }
          // Each new group gets its own id, as in Chrome; the first one is 99.
          const target = groupId ?? this.plannedGroups.get(tabIds[0] ?? -1) ?? this.nextGroup++;
          await Bun.sleep(1);
          for (const id of tabIds) this.move(id, target);
          return target;
        },
        ungroup: async (id: number) => {
          this.move(id, -1);
          this.afterUngroup?.(id);
        },
        update: async (id: number, change?: { active?: boolean; autoDiscardable?: boolean }) => {
          if (change?.active) this.focus.push(`tab ${id}`);
          if (change?.autoDiscardable !== undefined) {
            this.tab(id).autoDiscardable = change.autoDiscardable;
            this.actions.push(`discardable ${id} ${change.autoDiscardable}`);
          }
          return this.tab(id);
        },
        remove: async (id: number) => {
          this.actions.push(`remove ${id}`);
          this.tab(id);
          this.tabs.delete(id);
          if (this.sessions.has(id)) this.end(id);
          this.events.tabsRemoved.fire(id);
        },
        onCreated: this.events.tabsCreated,
        onUpdated: this.events.tabsUpdated,
        onRemoved: this.events.tabsRemoved,
      },
      tabGroups: {
        TAB_GROUP_ID_NONE: -1,
        get: async (id: number) => ({ id, windowId: this.groupWindows.get(id) ?? 1 }),
        query: async () =>
          Array.from(
            new Set([...this.tabs.values()].map((tab) => tab.groupId).filter((id) => id >= 0)),
            (id) => ({ id, ...this.groupTitles.get(id) }),
          ),
        update: async (
          id: number,
          change?: { collapsed?: boolean; title?: string; color?: string },
        ) => {
          if (change?.collapsed === false) this.focus.push(`group ${id}`);
          if (change?.title)
            this.groupTitles.set(id, { title: change.title, color: change.color ?? "cyan" });
          return { id };
        },
        onRemoved: event(),
      },
      windows: {
        get: async (id: number) => ({ id }),
        update: async (id: number, change?: { focused?: boolean }) => {
          if (change?.focused) this.focus.push(`window ${id}`);
          return { id };
        },
      },
      debugger: {
        attach: async ({ tabId }: Session) => {
          this.attachStarted.add(tabId);
          await this.held.get(tabId)?.promise;
          if (this.sessions.has(tabId)) throw new Error("Another debugger is already attached.");
          this.actions.push(`attach ${tabId}`);
          this.sessions.add(tabId);
        },
        detach: async ({ tabId }: Session) => {
          this.detachAttempts.push(tabId);
          await this.heldDetach.get(tabId)?.promise;
          if (this.failingDetach.has(tabId)) throw new Error("Detach failed.");
          if (!this.sessions.delete(tabId)) throw new Error("Debugger is not attached.");
          this.actions.push(`detach ${tabId}`);
        },
        sendCommand: async (
          { tabId, sessionId }: Session,
          method: string,
          params?: { expression?: string; contextId?: number },
        ) => {
          if (!this.sessions.has(tabId)) throw new Error("Debugger is not attached.");
          this.commands.push(`${method} ${tabId}${sessionId ? `/${sessionId}` : ""}`);
          await this.heldCommands.get(method)?.promise;
          if (this.failing.has(method)) throw new Error(`${method} failed.`);
          if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
          if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
          if (method === "Runtime.evaluate" && params?.expression) {
            this.evaluated.push(params.expression);
            this.worlds.push(params.contextId);
            if (params.expression.includes('setAttribute("data-nddev-pin"')) {
              return { result: { value: 1 } };
            }
          }
          return method === "Target.getTargetInfo" ? { targetInfo: { targetId: `t${tabId}` } } : {};
        },
        getTargets: async () =>
          [...this.sessions].map((tabId) => ({ tabId, type: "page", id: `t${tabId}` })),
        onEvent: this.events.cdp,
        onDetach: this.events.detached,
      },
      downloads: {
        search: async ({ id }: { id: number }) => {
          const item = this.downloads.get(id);
          return item ? [{ ...item }] : [];
        },
        removeFile: async (id: number) => {
          this.removed.push(`file ${id}`);
        },
        erase: async ({ id }: { id: number }) => {
          this.removed.push(`entry ${id}`);
          return [id];
        },
        onCreated: this.downloadCreated,
        onChanged: this.downloadChanged,
      },
      scripting: {
        insertCSS: async (style: unknown) => {
          this.insertedStyles.push(style);
          await this.heldStyle?.promise;
        },
        removeCSS: async (style: unknown) => {
          this.removedStyles.push(style);
        },
        executeScript: async ({ target }: { target: { tabId: number } }) => {
          this.scripted.push(target.tabId);
          await this.heldScripts.get(target.tabId)?.promise;
          return [];
        },
      },
      webNavigation: {
        onCreatedNavigationTarget: this.navigationTarget,
        getFrame: async ({ tabId }: { tabId: number }) => ({
          documentId: this.documents.get(tabId) ?? `document-${tabId}`,
        }),
      },
      notifications: {
        create: async (id: string, options: { message: string }) => {
          this.notifications.push({ id, message: options.message });
          this.shown.add(id);
          return id;
        },
        clear: async (id: string) => this.shown.delete(id),
        getAll: async () => Object.fromEntries([...this.shown].map((id) => [id, true])),
        onClicked: this.notificationClicked,
        onButtonClicked: this.notificationButton,
      },
      i18n: { getMessage: (key: string) => key },
      contextMenus: {
        create: () => {},
        removeAll: (done: () => void) => done(),
        onClicked: this.menu,
      },
    };
  }
}

// Configuration values for these tests are explicit and do not read deployment files.
const fixtureConfig = {
  minimumHost: "0.2.7",
  lifecycle: {
    idleTimeoutMs: 300000,
    sweepIntervalMs: 1000,
    orphanGraceMs: 10000,
    groupsLimit: 32,
    sessionTabLimit: 32,
    projectTabLimit: 32,
    totalTabLimit: 48,
    warningTabs: 4,
    recordingHeartbeatMs: 10000,
    recordingLeaseMs: 30000,
  },
  consentRevision: 1,
  initialObservation: "standard",
  privateSitesLimit: 256,
  awakeIdleMs: 20000,
  setupTimeoutMs: 10000,
  commandTimeoutMs: 100,
  ownerReplyMs: 15000,
  ownerRequestsLimit: 32,
  refreshMs: 2000,
  batchEvents: 128,
  batchBytes: 4194304,
  partsBytes: 33554432,
  extensionMessageBytes: 33554432,
  guideUrl: "https://example.test/guide",
  privacyUrl: "https://example.test/privacy",
  installUrl: "https://example.test/install",
};
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  (input: RequestInfo | URL, init?: RequestInit) =>
    String(input) === "chrome-extension://worker/public-settings.json"
      ? Promise.resolve(Response.json(fixtureConfig))
      : String(input) === "chrome-extension://worker/design-values.json"
        ? Promise.resolve(
            Response.json({
              neutral: "#666666",
              warning: "#815B00",
              error: "#C50920",
              accent: "#FFD83F",
            }),
          )
        : originalFetch(input, init),
  { preconnect: originalFetch.preconnect },
);

let loads = 0;

async function boot(browser: Browser): Promise<void> {
  (globalThis as unknown as { chrome: unknown }).chrome = browser.api();
  const source = "../src/background.ts";
  await import(`${source}?worker=${loads++}`);
  await until(() => browser.posted.some((message) => message.type === "hello"));
  await Bun.sleep(1);
}

async function popup(browser: Browser, message: Message): Promise<Message> {
  return new Promise((resolve) =>
    browser.popup.fire(
      message,
      { id: "worker", url: "chrome-extension://worker/popup.html" },
      resolve,
    ),
  );
}

async function worker(groups: Record<string, number>, tabs: [number, number][]) {
  const browser = new Browser({}, tabs);
  await boot(browser);
  let id = 0;
  // Sends one host request and returns a function that waits for its answer.
  const request = (message: Message) => {
    const request = { ...message, id: ++id };
    browser.port.onMessage.fire(request);
    return () =>
      until(() =>
        browser.posted.find((posted) => posted.type === "result" && posted.id === request.id),
      );
  };
  const seeded = new Set<string>();
  const send = (message: Message) => {
    const project = String(message.group);
    const group = groups[project];
    if (message.type !== "claim" || group === undefined || seeded.has(project))
      return request(message);
    seeded.add(project);
    browser.claimGroups.push(group);
    const claimed = request(message);
    const seededClaim = (async () => {
      const first = await claimed();
      if (!first.result) return first;
      for (const [tab, area] of tabs) {
        if (area !== group) continue;
        const fixture = browser.tab(tab);
        browser.explicitTabs.push(fixture);
        await request({ type: "open", group: project, url: fixture.url })();
      }
      return request(message)();
    })();
    return () => seededClaim;
  };
  await until(() =>
    browser.posted.some((message) => message.type === "control" && message.enabled === true),
  );
  return { browser, send };
}

async function until<T>(found: () => T | undefined | false): Promise<T> {
  for (let attempt = 0; attempt < 500; attempt++) {
    const value = found();
    if (value) return value;
    await Bun.sleep(2);
  }
  throw new Error("the worker did not answer");
}

const P = 10;
const Q = 20;

test("a delayed reconnect remains in the Chrome context that created its worker", async () => {
  const first = await worker({}, []);
  first.browser.port.onDisconnect.fire();
  const second = await worker({}, []);
  const listeners = second.browser.port.onMessage.listeners.length;
  const hellos = (browser: Browser) =>
    browser.posted.filter((message) => message.type === "hello").length;
  const deadline = Date.now() + 5000;
  while (hellos(first.browser) < 2 && hellos(second.browser) < 2 && Date.now() < deadline)
    await Bun.sleep(10);
  expect(hellos(first.browser)).toBe(2);
  expect(second.browser.port.onMessage.listeners).toHaveLength(listeners);
});

test("a reconnect refuses browser work as host unavailable until the policy is ready", async () => {
  const { browser, send } = await worker({}, []);
  const about = deferred();
  browser.aboutHeld = about;
  browser.port.onDisconnect.fire();
  browser.startup.fire();
  try {
    await until(() => browser.posted.filter((message) => message.type === "hello").length === 2);
    expect(await send({ type: "claim", group: "pending" })()).toMatchObject({
      error: { code: "host_unavailable" },
    });
    expect(browser.created).toEqual([]);
  } finally {
    about.resolve();
  }
  await until(
    () =>
      browser.posted.filter((message) => message.type === "control" && message.enabled === true)
        .length === 2,
  );
  expect((await send({ type: "claim", group: "resumed" })()).result).toBeDefined();
  await popup(browser, { type: "set", enabled: false });
  expect(await send({ type: "claim", group: "disabled" })()).toMatchObject({
    error: { code: "permission_required" },
  });
});

test("a control tab that has not committed its URL is already excluded from agent authority", async () => {
  const browser = new Browser({ p: P }, [[1, P]]);
  browser.controlStartsBlank = true;
  await boot(browser);
  browser.port.onMessage.fire({ type: "claim", group: "p", id: 1 });
  const claim = await until(() =>
    browser.posted.find((message) => message.type === "result" && message.id === 1),
  );
  expect((claim.result as { tabs: unknown[] }).tabs).toHaveLength(0);
  expect([...browser.sessions]).toEqual([]);
});

test("a control tab never becomes an agent target and handoff retains the marked group", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  const claim = await send({ type: "claim", group: "p" })();
  expect((claim.result as { tabs: unknown[] }).tabs).toHaveLength(1);
  const anchor = [...browser.tabs.values()].find((tab) => tab.url.includes("group.html#"));
  expect(anchor).toBeDefined();
  expect(browser.sessions.has(anchor?.id ?? -1)).toBe(false);
  const result = await send({ type: "release", group: "p", close: false, handoff: true })();
  expect(result.result).toEqual({ released: true });
  expect(browser.tab(1).groupId).toBe(P);
  expect(browser.tabs.has(anchor?.id ?? -1)).toBe(true);
  expect(browser.sessions.size).toBe(0);
  expect((await send({ type: "ownership" })()).result).toMatchObject({
    groups: [{ state: "kept" }],
  });
});

function managed(browser: Browser, groups = new Map<string, number>()) {
  (globalThis as unknown as { chrome: unknown }).chrome = browser.api();
  const stopped: string[] = [];
  return {
    groups: new Groups(
      fixtureConfig.lifecycle,
      groups,
      (project) => stopped.push(project),
      () => {},
    ),
    stopped,
  };
}

test("browser restore without tab membership quarantines the group instead of guessing", async () => {
  const browser = new Browser({}, [
    [1, P],
    [2, Q],
  ]);
  const first = managed(browser, new Map([["p", P]]));
  await first.groups.load();
  await first.groups.ensure("p");
  const identity = first.groups.live("p");
  if (!identity) throw new Error("group missing");
  await first.groups.remember(identity.id, 1);
  const anchor = [...browser.tabs.values()].find((tab) => tab.url.includes("group.html#"));
  expect(anchor).toBeDefined();
  // A whole browser restart has a fresh numeric ID and no storage.session mapping.
  if (anchor) {
    browser.tab(1).groupId = 778;
    anchor.groupId = 778;
  }
  browser.sessionStorage = {};
  const restored = managed(browser);
  await restored.groups.load();
  await restored.groups.recover();
  expect(browser.tabs.has(1)).toBe(true);
  expect(browser.tabs.has(anchor?.id ?? -1)).toBe(true);
  expect(browser.tabs.has(2)).toBe(true);
  expect(await restored.groups.inventory()).toMatchObject({
    groups: [{ state: "quarantined", tabs: 1, verifiedTabs: 0 }],
  });
});

test("worker recovery never closes tabs based on a legacy numeric group mapping", async () => {
  const browser = new Browser({}, [
    [1, P],
    [2, Q],
  ]);
  const owner = managed(browser, new Map([["old-task", P]]));
  await owner.groups.load();
  await owner.groups.recover();
  expect(browser.tabs.has(1)).toBe(true);
  expect(browser.tabs.has(2)).toBe(true);
  expect(browser.actions).toEqual([]);
  expect(await owner.groups.inventory(true)).toMatchObject({
    groups: [],
    owner_review: [{ project: "old-task", tabs: 1 }],
  });
});

test("membership from a release that inferred popup ownership cannot authorize cleanup", async () => {
  const { browser, send } = await worker({ p: P }, []);
  const recovery = "a".repeat(64);
  await send({ type: "claim", group: "p", recovery })();
  await send({ type: "open", group: "p", url: "about:blank" })();
  browser.sessionStorage = { ownedGroupMembers: browser.sessionStorage.createdGroupMembers };
  const restored = managed(browser);
  await restored.groups.load();
  expect(await restored.groups.inventory()).toMatchObject({
    groups: [{ state: "quarantined", tabs: 1, verifiedTabs: 0 }],
  });
  await expect(restored.groups.reclaim("p", recovery)).rejects.toThrow();
  await restored.groups.recover();
  expect(browser.tabs.has(101)).toBe(true);
  expect(browser.actions).not.toContain("remove 101");
});

test("a copied control marker is not proof that the session created that tab", async () => {
  const { browser, send } = await worker({ p: P }, []);
  const recovery = "a".repeat(64);
  await send({ type: "claim", group: "p", recovery })();
  await send({ type: "open", group: "p", url: "about:blank" })();
  const anchor = browser.tab(100);
  browser.tabs.delete(anchor.id);
  browser.tabs.set(30, { ...anchor, id: 30 });
  const restored = managed(browser);
  await restored.groups.load();
  expect(await restored.groups.inventory()).toMatchObject({
    groups: [{ state: "quarantined", tabs: 1 }],
  });
  await expect(restored.groups.reclaim("p", recovery)).rejects.toThrow();
  await restored.groups.recover();
  expect(browser.tabs.has(30)).toBe(true);
  expect(browser.tabs.has(101)).toBe(true);
});

test("one-tab projects share the global warning and capacity", async () => {
  const browser = new Browser({}, []);
  const groups = new Groups(
    {
      ...fixtureConfig.lifecycle,
      sessionTabLimit: 1,
      projectTabLimit: 1,
      totalTabLimit: 3,
      warningTabs: 2,
    },
    new Map(),
    () => {},
    () => {},
    browser.api() as unknown as typeof chrome,
  );
  await groups.load();
  for (const project of ["first", "second", "third", "fourth"]) {
    await groups.ensure(project);
    const identity = groups.live(project);
    if (!identity) throw new Error("missing group");
    if (project === "fourth") {
      await expect(groups.remember(identity.id, 200)).rejects.toThrow("group_capacity");
      continue;
    }
    const tab = 200 + ["first", "second", "third"].indexOf(project);
    await groups.remember(identity.id, tab);
    expect((await groups.inventory()).warning).toBe(project !== "first");
  }
});

test("recovery retains its marker record while a browser window has not restored yet", async () => {
  const browser = new Browser({}, [
    [1, P],
    [2, Q],
  ]);
  const first = managed(browser, new Map([["p", P]]));
  await first.groups.load();
  await first.groups.ensure("p");
  const saved = [...browser.tabs.values()]
    .filter((tab) => tab.id === 1 || tab.url.includes("group.html#"))
    .map((tab) => ({ ...tab, groupId: 887 }));
  for (const tab of saved) browser.tabs.delete(tab.id);
  const recovered = managed(browser);
  await recovered.groups.load();
  await recovered.groups.recover();
  expect((browser.stored.ownedGroups as { groups: unknown[] }).groups).toHaveLength(1);
  for (const tab of saved) browser.tabs.set(tab.id, tab);
  await recovered.groups.recover();
  expect(browser.tabs.has(1)).toBe(true);
  expect(browser.tabs.has(2)).toBe(true);
  expect(await recovered.groups.inventory()).toMatchObject({
    groups: [{ state: "orphaned", tabs: 1, verifiedTabs: 0 }],
  });
});

test("taking back or navigating the control tab ends its old group without deleting that tab", async () => {
  for (const action of ["move", "navigate", "remove"]) {
    const browser = new Browser({}, [
      [1, P],
      [2, Q],
    ]);
    const owner = managed(browser, new Map([["p", P]]));
    await owner.groups.load();
    await owner.groups.ensure("p");
    const anchor = [...browser.tabs.values()].find((tab) => tab.url.includes("group.html#"));
    if (!anchor) throw new Error("control tab missing");
    if (action === "move") {
      anchor.groupId = Q;
      owner.groups.moved(anchor.id, Q);
    } else if (action === "navigate") {
      anchor.url = "https://example.test/owner";
      owner.groups.navigated(anchor.id, anchor.url);
    } else {
      browser.tabs.delete(anchor.id);
      owner.groups.removed(anchor.id);
    }
    expect(browser.tabs.has(1)).toBe(true);
    expect(owner.stopped).toEqual(["p"]);
    expect(browser.tabs.has(2)).toBe(true);
    if (action !== "remove") expect(browser.tabs.has(anchor.id)).toBe(true);
  }
});

test("owner changes during control-tab retirement preserve that tab", async () => {
  for (const action of ["regroup", "window", "navigate"]) {
    const browser = new Browser({}, [
      [1, P],
      [2, Q],
    ]);
    const owner = managed(browser, new Map([["p", P]]));
    await owner.groups.load();
    await owner.groups.ensure("p");
    const anchor = [...browser.tabs.values()].find((tab) => tab.url.includes("group.html#"));
    if (!anchor) throw new Error("control tab missing");
    browser.afterUngroup = (id) => {
      if (id !== anchor.id) return;
      if (action === "regroup") browser.move(id, Q);
      else if (action === "window") anchor.windowId = 2;
      else anchor.url = "https://example.test/owner";
    };
    await owner.groups.closeId(anchor.url.split("#")[1] ?? "", true);
    expect(browser.tabs.has(1)).toBe(true);
    expect(browser.tabs.has(2)).toBe(true);
    expect(browser.tabs.has(anchor.id)).toBe(true);
    expect(browser.actions).not.toContain(`remove ${anchor.id}`);
    expect(await owner.groups.inventory()).toMatchObject({ groups: [] });
  }
});

test("duplicated markers make recovery non-destructive and refuse a replacement group", async () => {
  const browser = new Browser({}, [
    [1, P],
    [2, Q],
  ]);
  const first = managed(browser, new Map([["p", P]]));
  await first.groups.load();
  await first.groups.ensure("p");
  const anchor = [...browser.tabs.values()].find((tab) => tab.url.includes("group.html#"));
  if (!anchor) throw new Error("control tab missing");
  browser.tabs.set(999, { ...anchor, id: 999, groupId: Q });
  const recovered = managed(browser);
  await recovered.groups.load();
  await recovered.groups.recover();
  const refusal: unknown = await recovered.groups.ensure("p").catch((error: unknown) => error);
  expect(String(refusal)).toContain("group_ownership_conflict");
  expect(browser.tabs.size).toBe(4);
  expect(browser.actions).toEqual([]);
});

test("a conflict left by a failed release clears when its control tab is abandoned", async () => {
  const browser = new Browser({}, [
    [1, P],
    [2, Q],
  ]);
  const owner = managed(browser, new Map([["p", P]]));
  await owner.groups.load();
  await owner.groups.ensure("p");
  const identity = owner.groups.live("p");
  if (!identity) throw new Error("group missing");
  const anchor = [...browser.tabs.values()].find((tab) => tab.url.includes("group.html#"));
  if (!anchor) throw new Error("control tab missing");
  browser.tabs.set(999, { ...anchor, id: 999, groupId: Q });
  await expect(owner.groups.closeId(identity.id, true)).rejects.toThrow("group_ownership_conflict");
  expect(owner.groups.conflicted(identity.id)).toBe(true);
  browser.tabs.delete(anchor.id);
  owner.groups.removed(anchor.id);
  await Bun.sleep(30);
  expect(await owner.groups.inventory()).toMatchObject({ groups: [{ state: "abandoned" }] });
  await owner.groups.ensure("p");
  const replacement = owner.groups.live("p");
  expect(replacement).toBeDefined();
  expect(replacement?.id).not.toBe(identity.id);
});

test("abandoned generations do not exhaust bounded group storage", async () => {
  const browser = new Browser({}, []);
  const owner = managed(browser);
  await owner.groups.load();
  for (let index = 0; index < fixtureConfig.lifecycle.groupsLimit; index++) {
    browser.failNextGroup = true;
    await expect(owner.groups.ensure(`old-${index}`)).rejects.toThrow();
  }
  expect((browser.stored.ownedGroups as { groups: unknown[] }).groups).toHaveLength(
    fixtureConfig.lifecycle.groupsLimit,
  );
  await owner.groups.ensure("fresh");
  expect(owner.groups.live("fresh")).toBeDefined();
  expect((browser.stored.ownedGroups as { groups: unknown[] }).groups.length).toBeLessThanOrEqual(
    fixtureConfig.lifecycle.groupsLimit,
  );
});

test("a lost host leaves verified membership for reclaim and does not touch owner tabs", async () => {
  const { browser, send } = await worker({ p: P }, []);
  const recovery = "a".repeat(64);
  await send({ type: "claim", group: "p", recovery })();
  await send({ type: "open", group: "p", url: "about:blank" })();
  browser.tabs.set(1, { id: 1, groupId: P, windowId: 1, url: "https://example.test/owner" });
  browser.tabs.set(2, { id: 2, groupId: P, windowId: 1, url: "https://example.test/owner" });
  browser.move(2, -1);
  browser.port.onDisconnect.fire();
  await until(() => browser.sessions.size === 0);
  const restored = managed(browser);
  await restored.groups.load();
  expect(await restored.groups.inventory()).toMatchObject({
    groups: [{ state: "orphaned", verifiedTabs: 1 }],
  });
  await expect(restored.groups.reclaim("p", "b".repeat(64))).rejects.toThrow();
  await restored.groups.reclaim("p", recovery);
  expect(browser.actions).toContain("remove 101");
  expect(browser.tabs.has(1)).toBe(true);
  expect(browser.tabs.has(2)).toBe(true);
  expect(browser.sessions.size).toBe(0);
});

test("a capture stylesheet is removed from its original document on success and failure", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  for (const fails of [false, true]) {
    if (fails) browser.failing.add("Page.captureScreenshot");
    await send({ type: "cdp", group: "p", tab: 1, method: "Page.captureScreenshot" })();
    expect(browser.removedStyles).toEqual(browser.insertedStyles);
  }
  const styles = browser.insertedStyles as {
    css: string;
    target: { tabId: number; documentIds: string[] };
  }[];
  expect(styles).toHaveLength(2);
  expect(styles[0]?.target).toEqual({ tabId: 1, documentIds: ["document-1"] });
  expect(styles[0]?.css).not.toBe(styles[1]?.css);
  expect(browser.evaluated.some((script) => script.includes("nddev-screenshot-style"))).toBe(false);
});

test("a tab taken back during capture preparation receives no screenshot and loses only its own stylesheet", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  const style = deferred();
  browser.heldStyle = style;
  const shot = send({ type: "cdp", group: "p", tab: 1, method: "Page.captureScreenshot" });
  await until(() => browser.insertedStyles.length === 1);
  browser.move(1, -1);
  browser.documents.set(1, "replacement-document");
  style.resolve();
  expect(await shot()).toMatchObject({ error: { code: "target_closed" } });
  expect(browser.commands).not.toContain("Page.captureScreenshot 1");
  expect(browser.removedStyles).toEqual(browser.insertedStyles);
});

test("overlapping captures have independently removable document stylesheets", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  const capture = deferred();
  browser.heldCommands.set("Page.captureScreenshot", capture);
  const first = send({ type: "cdp", group: "p", tab: 1, method: "Page.captureScreenshot" });
  const second = send({ type: "cdp", group: "p", tab: 1, method: "Page.captureScreenshot" });
  await until(() => browser.insertedStyles.length === 2);
  expect(browser.removedStyles).toEqual([]);
  capture.resolve();
  await Promise.all([first(), second()]);
  expect(browser.removedStyles).toHaveLength(2);
  expect(new Set(browser.removedStyles.map((style) => (style as { css: string }).css)).size).toBe(
    2,
  );
});

test("an attach the owner interrupts by moving the tab is never published and ends", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  browser.held.set(1, deferred());
  const claim = send({ type: "claim", group: "p" });
  await until(() => browser.attachStarted.has(1));
  browser.move(1, -1);
  browser.held.get(1)?.resolve();
  expect(await claim()).toMatchObject({ result: { tabs: [] } });
  await until(() => !browser.sessions.has(1));
  expect(
    await send({ type: "cdp", group: "p", tab: 1, method: "Runtime.evaluate" })(),
  ).toMatchObject({
    error: { code: "target_closed" },
  });
});

test("a pending attach of one life is never reused by another", async () => {
  const { browser, send } = await worker({ p: P, q: Q }, [[1, P]]);
  browser.held.set(1, deferred());
  const claimP = send({ type: "claim", group: "p" });
  await until(() => browser.attachStarted.has(1));
  browser.move(1, Q);
  expect(await send({ type: "claim", group: "q" })()).toMatchObject({ result: { tabs: [] } });
  browser.held.get(1)?.resolve();
  expect(await claimP()).toMatchObject({ result: { tabs: [] } });
  await until(() => !browser.sessions.has(1));
  // Even after life p's attachment ends, moving the tab grants life q no authority.
  expect(await send({ type: "claim", group: "q" })()).toMatchObject({
    result: { tabs: [] },
  });
  expect(browser.sessions.has(1)).toBe(false);
});

test("release waits for an attach in flight, and nothing attaches after it", async () => {
  const { browser, send } = await worker({ p: P }, []);
  await send({ type: "claim", group: "p" })();
  browser.held.set(101, deferred());
  const opening = send({ type: "open", group: "p", url: "about:blank" });
  await until(() => browser.attachStarted.has(101));
  const release = send({ type: "release", group: "p", close: false });
  await Bun.sleep(20);
  expect(
    browser.posted.some((posted) => posted.result && "released" in (posted.result as object)),
  ).toBe(false);
  browser.held.get(101)?.resolve();
  await opening();
  expect(await release()).toMatchObject({ result: { released: true } });
  expect(browser.sessions.size).toBe(0);
  // A tab the owner adds to the released group stays untouched.
  browser.tabs.set(2, { id: 2, groupId: P, windowId: 1, url: "https://example.test/" });
  browser.events.tabsCreated.fire(browser.tab(2));
  browser.move(2, P);
  await Bun.sleep(20);
  expect(browser.actions).not.toContain("attach 2");
});

test("a failed detach keeps the tab owned until Chrome reports the end", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  expect(await send({ type: "claim", group: "p" })()).toMatchObject({
    result: { tabs: [{ tab: 1 }] },
  });
  browser.failingDetach.add(1);
  expect(await send({ type: "release", group: "p", close: false })()).toMatchObject({
    error: { code: "cdp_error" },
  });
  // The next life waits for the old one: it neither starts nor takes the tab over.
  expect(await send({ type: "claim", group: "p" })()).toMatchObject({ error: { code: "busy" } });
  browser.end(1);
  expect(await send({ type: "release", group: "p", close: false })()).toMatchObject({
    result: { released: true },
  });
  browser.failingDetach.clear();
  expect(await send({ type: "claim", group: "p" })()).toMatchObject({
    result: { tabs: [{ tab: 1 }] },
  });
});

test("a closing release never closes a tab the owner took back", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  browser.tabs.set(2, { id: 2, groupId: P, windowId: 1, url: "https://example.test/owner" });
  browser.move(1, -1);
  expect(await send({ type: "release", group: "p", close: true })()).toMatchObject({
    result: { released: true },
  });
  expect(browser.actions).not.toContain("remove 2");
  expect(browser.actions).not.toContain("remove 1");
  expect(browser.tabs.has(1)).toBe(true);
  expect(browser.sessions.size).toBe(0);
});

test("the owner pins an element only in an agent tab", async () => {
  const { browser, send } = await worker({ p: P }, [
    [1, P],
    [9, -1],
  ]);
  await send({ type: "claim", group: "p" })();
  // Attaching installs the listener that remembers the element of a right-click, in the worker's
  // isolated world, which the page cannot see.
  const listener = browser.evaluated.findIndex((expression) =>
    expression.includes("__nddevContextTarget"),
  );
  expect(listener).toBeGreaterThanOrEqual(0);
  expect(browser.worlds[listener]).toBe(7);
  browser.menu.fire({ menuItemId: "nddev-pin" }, { id: 1 });
  await until(() => browser.notifications.find((note) => note.id === "pin:1"));
  expect(browser.notifications.find((note) => note.id === "pin:1")?.message).toBe(
    "Pinned as nddevPinnedElem1.",
  );
  // A tab outside every agent group is never evaluated; the owner learns why.
  browser.menu.fire({ menuItemId: "nddev-pin" }, { id: 9 });
  await until(() => browser.notifications.find((note) => note.id === "pin:9"));
  expect(browser.notifications.find((note) => note.id === "pin:9")?.message).toContain(
    "Only tabs in an agent group",
  );
  // Only the pin itself reaches the page's own world, by its one name.
  const named = browser.evaluated.filter((expression) => expression.includes("nddevPinnedElem"));
  expect(named).toEqual([
    `globalThis.nddevPinnedElem1 = document.querySelector('[data-nddev-pin="1"]')`,
  ]);
  expect(browser.worlds[browser.evaluated.indexOf(named[0] ?? "")]).toBeUndefined();
});

test("an owner notification ends with the agent's hold on its tab", async () => {
  const { browser, send } = await worker({ p: P }, [
    [1, P],
    [2, P],
  ]);
  await send({ type: "claim", group: "p" })();
  const notify = (tab: number) =>
    send({
      type: "cdp",
      group: "p",
      tab,
      method: "NDDev.notifyOwner",
      params: { reason: "Pass it" },
    })();
  expect(await notify(1)).toMatchObject({ result: { notification: "owner:1" } });
  expect(await notify(2)).toMatchObject({ result: { notification: "owner:2" } });
  expect(browser.shown).toEqual(new Set(["owner:1", "owner:2"]));
  // The owner takes tab 2 out of the agent group: its check is no agent's any more.
  browser.move(2, -1);
  await until(() => !browser.shown.has("owner:2"));
  // The session releases the rest without closing tabs: nothing stays to ask for a person.
  await send({ type: "release", group: "p", close: false })();
  await until(() => browser.shown.size === 0);
  expect(browser.tabs.has(1)).toBe(true);
});

test("an owner notification opens its tab, its group and its window", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  browser.focus.length = 0;
  await send({ type: "cdp", group: "p", tab: 1, method: "NDDev.notifyOwner", params: {} })();
  browser.notificationClicked.fire("owner:1");
  await until(() => browser.focus.includes("window 1"));
  expect(browser.focus).toEqual([`group ${P}`, "tab 1", "window 1"]);
  expect(browser.shown.has("owner:1")).toBe(false);
  // Its button does the same; a notification for a tab that is gone opens nothing.
  await send({ type: "cdp", group: "p", tab: 1, method: "NDDev.notifyOwner", params: {} })();
  browser.focus.length = 0;
  browser.notificationButton.fire("owner:1", 0);
  await until(() => browser.focus.includes("window 1"));
  browser.focus.length = 0;
  browser.notificationClicked.fire("owner:77");
  await Bun.sleep(20);
  expect(browser.focus).toEqual([]);
});

test("a new worker clears the owner notifications an earlier one left", async () => {
  const browser = new Browser({ p: P }, [[1, P]]);
  browser.shown.add("owner:1");
  browser.shown.add("pin:1");
  (globalThis as unknown as { chrome: unknown }).chrome = browser.api();
  const source = "../src/background.ts";
  await import(`${source}?worker=${loads++}`);
  await until(() => !browser.shown.has("owner:1"));
  expect(browser.shown).toEqual(new Set(["pin:1"]));
});

test("the host and the popup learn the owner's stored settings, even when the browser start comes first", async () => {
  // A browser start or an extension update fires its event before local storage answers. The
  // first hello must still carry the switch, the observation profile and the private sites the
  // owner chose, or the host would record what the owner turned off.
  const browser = new Browser({}, []);
  browser.stored = { enabled: false, observation: "off", private: ["bank.example"] };
  browser.storageHeld = deferred();
  (globalThis as unknown as { chrome: unknown }).chrome = browser.api();
  const source = "../src/background.ts";
  await import(`${source}?worker=${loads++}`);
  browser.startup.fire();
  browser.installed.fire();
  const replies: Message[] = [];
  browser.popup.fire(
    { type: "get" },
    { id: "worker", url: "chrome-extension://worker/popup.html" },
    (reply: Message) => replies.push(reply),
  );
  await Bun.sleep(20);
  expect(browser.posted.filter((message) => message.type === "hello")).toEqual([]);
  expect(replies).toEqual([]);
  browser.storageHeld.resolve();
  await until(() => replies.length > 0);
  const hellos = browser.posted.filter((message) => message.type === "hello");
  expect(hellos).toHaveLength(1);
  expect(hellos[0]).toMatchObject({
    enabled: false,
    observation: "off",
    private: ["bank.example"],
  });
  expect(replies[0]).toMatchObject({
    enabled: false,
    observation: "off",
    privateSites: ["bank.example"],
  });
});

test("agent tabs opened at once for an area without a group share one new group", async () => {
  const { browser, send } = await worker({}, []);
  await send({ type: "claim", group: "p" })();
  const answers = await Promise.all(
    [1, 2, 3, 4].map(() => send({ type: "open", group: "p", url: "about:blank" })()),
  );
  expect(answers.map((answer) => answer.error)).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
  const groups = new Set(browser.created.map((_, index) => browser.tab(100 + index).groupId));
  expect(groups.size).toBe(1);
});

test("events of one burst reach a host that takes batches as one message, in order", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  // Before the host announces batches, every event goes on its own.
  browser.events.cdp.fire({ tabId: 1 }, "Network.webSocketFrameReceived", {
    requestId: "w",
    response: { payloadData: "a" },
  });
  expect(browser.posted.at(-1)).toMatchObject({
    type: "event",
    method: "Network.webSocketFrameReceived",
  });
  browser.port.onMessage.fire({ type: "features", batches: true });
  const before = browser.posted.length;
  for (let i = 0; i < 300; i++) {
    browser.events.cdp.fire({ tabId: 1 }, "Network.webSocketFrameReceived", {
      requestId: "w",
      response: { payloadData: String(i) },
    });
  }
  // Full batches go at once; the rest waits for the end of the task.
  const full = browser.posted.slice(before);
  expect(full.map((message) => (message.events as unknown[]).length)).toEqual([128, 128]);
  // Any other message sends the waiting events first.
  const answer = send({ type: "tabs", tabs: [1] });
  await answer();
  const after = browser.posted.slice(before + 2);
  expect(after[0]).toMatchObject({ type: "events" });
  expect(after[0]?.events).toHaveLength(44);
  expect(after[1]).toMatchObject({ type: "result" });
  const payloads = browser.posted
    .slice(before)
    .flatMap((message) =>
      message.type === "events"
        ? (message.events as { params: { response: { payloadData: string } } }[])
        : [],
    )
    .map((event) => event.params.response.payloadData);
  expect(payloads).toEqual(Array.from({ length: 300 }, (_, i) => String(i)));
});

test("oversized request bodies are omitted and later events and replies still arrive", async () => {
  const { browser, send } = await worker({ p: P, q: Q }, [
    [1, P],
    [2, Q],
  ]);
  await send({ type: "claim", group: "p" })();
  await send({ type: "claim", group: "q" })();
  expect(await popup(browser, { type: "accept", profile: "full" })).toMatchObject({
    observation: "full",
  });
  browser.port.onMessage.fire({ type: "features", batches: true });

  const start = browser.posted.length;
  browser.events.cdp.fire({ tabId: 1 }, "Network.requestWillBeSent", {
    requestId: "large",
    request: {
      url: "https://example.test/upload",
      hasPostData: true,
      postData: "x".repeat(fixtureConfig.extensionMessageBytes + 1),
      postDataEntries: [{ bytes: "eA==" }],
    },
  });
  browser.events.cdp.fire({ tabId: 2 }, "Network.requestWillBeSent", {
    requestId: "small",
    request: { url: "https://example.test/upload", postData: "x" },
  });
  await send({ type: "tabs", tabs: [2] })();

  const messages = browser.posted.slice(start);
  expect(messages.map((message) => message.type)).toEqual(["events", "result"]);
  expect(messages[0]?.events).toEqual([
    expect.objectContaining({
      tab: 1,
      params: {
        requestId: "large",
        request: { url: "https://example.test/upload", hasPostData: true },
      },
    }),
    expect.objectContaining({
      tab: 2,
      params: {
        requestId: "small",
        request: { url: "https://example.test/upload", postData: "x" },
      },
    }),
  ]);
});

test("a large WebSocket event leaves a content-free marker and the other session keeps running", async () => {
  const { browser, send } = await worker({ p: P, q: Q }, [
    [1, P],
    [2, Q],
  ]);
  await send({ type: "claim", group: "p" })();
  await send({ type: "claim", group: "q" })();
  await popup(browser, { type: "accept", profile: "full" });
  browser.port.onMessage.fire({ type: "features", batches: true });

  const method = "Network.webSocketFrameReceived";
  const start = browser.posted.length;
  browser.events.cdp.fire({ tabId: 1 }, method, {
    requestId: "synthetic-request",
    response: { payloadData: "x".repeat(fixtureConfig.extensionMessageBytes + 1) },
  });
  browser.events.cdp.fire({ tabId: 2 }, method, {
    requestId: "next",
    response: { payloadData: "small" },
  });
  await send({ type: "tabs", tabs: [2] })();

  const messages = browser.posted.slice(start);
  expect(messages.map((message) => message.type)).toEqual(["event_omitted", "event", "result"]);
  expect(messages[0]).toEqual({
    type: "event_omitted",
    tab: 1,
    method,
    sizeClass: "over_native_limit",
    omitted: "too_large",
  });
  expect(messages[1]).toMatchObject({ method, tab: 2, params: { requestId: "next" } });
  expect(browser.sessions.has(2)).toBe(true);
});

test("event batches are split by their serialized UTF-8 bytes", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  browser.port.onMessage.fire({ type: "features", batches: true });
  const payload = '😊"\\'.repeat(160_000);
  const start = browser.posted.length;
  for (let i = 0; i < 6; i++) {
    browser.events.cdp.fire({ tabId: 1 }, "Network.webSocketFrameReceived", {
      requestId: String(i),
      response: { payloadData: payload },
    });
  }
  await send({ type: "tabs", tabs: [1] })();
  const messages = browser.posted.slice(start);
  expect(messages.map((message) => message.type)).toEqual(["events", "events", "result"]);
  const batches = messages.slice(0, -1);
  const encoder = new TextEncoder();
  expect(
    batches.every(
      (message) => encoder.encode(JSON.stringify(message)).byteLength <= fixtureConfig.batchBytes,
    ),
  ).toBe(true);
  const ids = batches.flatMap((message) =>
    (message.events as { params: { requestId: string } }[]).map((event) => event.params.requestId),
  );
  expect(ids).toEqual(["0", "1", "2", "3", "4", "5"]);
});

test("a new agent tab opens in its area's window, not in the window the owner works in", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  browser.groupWindows.set(P, 2);
  await send({ type: "claim", group: "p" })();
  await send({ type: "open", group: "p", url: "about:blank" })();
  expect(browser.created).toEqual([
    { url: expect.stringContaining("group.html#"), windowId: undefined },
    { url: "https://example.test/", windowId: 2 },
    { url: "about:blank", windowId: 2 },
  ]);
  // The first tab of an area that does not exist yet opens where Chrome puts new tabs.
  await send({ type: "claim", group: "q" })();
  await send({ type: "open", group: "q", url: "about:blank" })();
  expect(browser.created.slice(3)).toEqual([
    { url: expect.stringContaining("group.html#"), windowId: undefined },
    { url: "about:blank", windowId: 1 },
  ]);
});

test("Runtime.enable makes Chrome report the page's execution contexts again", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  const runtime = () => browser.commands.filter((sent) => /^Runtime\.(en|dis)able/.test(sent));
  await send({ type: "cdp", group: "p", tab: 1, method: "Runtime.enable" })();
  expect(runtime()).toEqual(["Runtime.disable 1", "Runtime.enable 1"]);
  // A child session gets the same on that session.
  await send({ type: "cdp", group: "p", tab: 1, session: "frame", method: "Runtime.enable" })();
  expect(runtime().slice(2)).toEqual(["Runtime.disable 1/frame", "Runtime.enable 1/frame"]);
});

test("another extension's frame is detached and never reaches the host", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  const before = browser.posted.length;
  const foreign = { type: "iframe", url: "chrome-extension://abcdefghijklmnop/menu.html" };
  browser.events.cdp.fire({ tabId: 1 }, "Target.attachedToTarget", {
    sessionId: "foreign",
    targetInfo: foreign,
  });
  browser.events.cdp.fire({ tabId: 1, sessionId: "foreign" }, "Runtime.consoleAPICalled", {});
  browser.events.cdp.fire({ tabId: 1 }, "Target.detachedFromTarget", { sessionId: "foreign" });
  browser.events.cdp.fire({ tabId: 1 }, "Network.dataReceived", {});
  browser.events.cdp.fire({ tabId: 1 }, "Target.attachedToTarget", {
    sessionId: "frame",
    targetInfo: { type: "iframe", url: "https://example.test/frame" },
  });
  await until(() => browser.commands.includes("Target.detachFromTarget 1"));
  const events = browser.posted.slice(before).filter((posted) => posted.type === "event");
  expect(events.map((posted) => posted.method)).toEqual(["Target.attachedToTarget"]);
  expect(events[0]?.params).toMatchObject({ sessionId: "frame" });
  expect(browser.posted.slice(before).filter((posted) => posted.type === "telemetry")).toEqual([
    { type: "telemetry", event: "browser.target.restricted", outcome: "ok" },
  ]);
});

test("a tab Chrome detaches on its own is attached again with its setup", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  for (const method of ["Page.enable", "Network.enable", "Network.disable", "Runtime.enable"])
    await send({ type: "cdp", group: "p", tab: 1, method })();
  browser.events.cdp.fire({ tabId: 1 }, "Target.attachedToTarget", {
    sessionId: "frame",
    targetInfo: { type: "iframe", url: "https://example.test/frame" },
  });
  browser.commands.length = 0;
  browser.scripted.length = 0;
  const before = browser.posted.length;
  browser.end(1);
  await until(() => browser.sessions.has(1) && browser.commands.includes("Runtime.evaluate 1"));
  const posted = browser.posted.slice(before);
  expect(posted.some((message) => message.type === "detached")).toBe(false);
  await until(() => browser.posted.slice(before).find((message) => message.type === "telemetry"));
  expect(browser.posted.slice(before).filter((message) => message.type === "telemetry")).toEqual([
    { type: "telemetry", event: "browser.target.reattached", outcome: "ok" },
  ]);
  expect(posted.filter((message) => message.type === "event").map((event) => event.method)).toEqual(
    ["Runtime.executionContextsCleared", "Target.detachedFromTarget"],
  );
  // The replay keeps Playwright's order and drops what it disabled.
  expect(browser.commands.filter((sent) => sent.endsWith("able 1"))).toEqual([
    "Page.enable 1",
    "Runtime.enable 1",
  ]);
  expect(browser.scripted).toEqual([1]);
  expect(
    await send({ type: "cdp", group: "p", tab: 1, method: "Runtime.evaluate" })(),
  ).toMatchObject({
    result: {},
  });
});

test("a nonessential replay failure is reported while the tab stays usable", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  await send({ type: "cdp", group: "p", tab: 1, method: "Page.enable" })();
  await send({
    type: "cdp",
    group: "p",
    tab: 1,
    method: "Network.setCacheDisabled",
    params: { cacheDisabled: true },
  })();
  browser.failing.add("Network.setCacheDisabled");
  const before = browser.posted.length;
  browser.end(1);
  await until(() =>
    browser.posted
      .slice(before)
      .find(
        (message) => message.type === "telemetry" && message.event === "browser.target.reattached",
      ),
  );
  expect(browser.posted.slice(before).find((message) => message.type === "telemetry")).toEqual({
    type: "telemetry",
    event: "browser.target.reattached",
    outcome: "rejected",
    error: "setup_failed",
    method: "Network.setCacheDisabled",
  });
  expect(browser.sessions.has(1)).toBe(true);
  expect(
    await send({ type: "cdp", group: "p", tab: 1, method: "Runtime.evaluate" })(),
  ).toMatchObject({
    result: {},
  });
});

test("an exhausted replay budget fails closed when later essential setup is skipped", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  await send({ type: "cdp", group: "p", tab: 1, method: "Network.enable" })();
  await send({
    type: "cdp",
    group: "p",
    tab: 1,
    method: "Network.setCacheDisabled",
    params: { cacheDisabled: true },
  })();
  await send({ type: "cdp", group: "p", tab: 1, method: "Page.enable" })();
  const held = deferred();
  browser.heldCommands.set("Network.enable", held);
  browser.commands.length = 0;
  const before = browser.posted.length;
  vi.useFakeTimers();
  try {
    browser.end(1);
    for (let step = 0; step < 20 && !browser.commands.includes("Network.enable 1"); step++)
      await vi.advanceTimersByTimeAsync(1);
    expect(browser.commands).toContain("Network.enable 1");
    await vi.advanceTimersByTimeAsync(100);
    for (let step = 0; step < 5; step++) await vi.advanceTimersByTimeAsync(0);
  } finally {
    vi.useRealTimers();
  }
  await until(() =>
    browser.posted
      .slice(before)
      .find((message) => message.type === "telemetry" && message.error === "setup_failed"),
  );
  expect(
    browser.posted.slice(before).find((message) => message.type === "telemetry"),
  ).toMatchObject({
    event: "browser.target.reattached",
    error: "setup_failed",
    method: "Page.enable",
  });
  expect(browser.sessions.has(1)).toBe(false);
  expect(browser.detachAttempts).toContain(1);
});

test("a tab Chrome keeps detaching is given up after a few reattaches", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  const restored = () => browser.commands.filter((sent) => sent === "Runtime.evaluate 1").length;
  for (let round = 1; round <= 5; round++) {
    browser.end(1);
    await until(() => browser.sessions.has(1) && restored() === round + 1);
  }
  browser.end(1);
  expect(
    await until(() => browser.posted.find((posted) => posted.type === "detached")),
  ).toMatchObject({ tab: 1, reason: "target_closed" });
  expect(browser.posted.filter((posted) => posted.type === "telemetry").at(-1)).toEqual({
    type: "telemetry",
    event: "browser.target.reattached",
    outcome: "rejected",
    error: "reattach_limit",
  });
  expect(
    await send({ type: "cdp", group: "p", tab: 1, method: "Runtime.evaluate" })(),
  ).toMatchObject({
    error: { code: "target_closed" },
  });
});

test("foreign frames are removed only from tabs in the agent group", async () => {
  const { browser, send } = await worker({ p: P, q: Q }, [
    [1, P],
    [2, Q],
  ]);
  await send({ type: "claim", group: "p" })();
  expect(browser.scripted).toEqual([1]);
});

test("a stale life or a tab that left its group gets no frame removal", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  await send({ type: "release", group: "p", close: false })();
  browser.scripted.length = 0;
  // The released life's tab moves out and back; no later attach of that life touches it.
  browser.move(1, -1);
  browser.move(1, P);
  await Bun.sleep(30);
  expect(browser.scripted).toEqual([]);
  // Moving the tab back does not restore its creation proof.
  await send({ type: "claim", group: "p" })();
  expect(browser.scripted).toEqual([]);
});

test("a reattach that cannot restore or detach keeps its session until a release detaches it", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  browser.failing.add("Page.getFrameTree");
  browser.failingDetach.add(1);
  const before = browser.posted.length;
  browser.end(1);
  await until(() => browser.posted.slice(before).find((posted) => posted.type === "detached"));
  // The new session lives on; no release may confirm the tab is out of this worker's control.
  expect(browser.sessions.has(1)).toBe(true);
  expect(await send({ type: "release", group: "p", close: false })()).toMatchObject({
    error: { code: "cdp_error" },
  });
  expect(await send({ type: "claim", group: "p" })()).toMatchObject({ error: { code: "busy" } });
  browser.failingDetach.delete(1);
  expect(await send({ type: "release", group: "p", close: false })()).toMatchObject({
    result: { released: true },
  });
  expect(browser.sessions.has(1)).toBe(false);
});

test("a release that waited for a reattach never closes a tab the owner took back", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  browser.held.set(1, deferred());
  browser.end(1);
  await Bun.sleep(5);
  const release = send({ type: "release", group: "p", close: true });
  await Bun.sleep(5);
  browser.move(1, -1);
  browser.held.get(1)?.resolve();
  await release();
  await Bun.sleep(10);
  expect(browser.actions).not.toContain("remove 1");
  expect(browser.tabs.has(1)).toBe(true);
});

test("a reattach that lost its tab while waiting replays nothing into it", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  await send({ type: "cdp", group: "p", tab: 1, method: "Page.enable" })();
  const info = deferred();
  browser.heldCommands.set("Target.getTargetInfo", info);
  browser.commands.length = 0;
  browser.end(1);
  await until(() => browser.sessions.has(1));
  browser.move(1, -1);
  info.resolve();
  await until(() => !browser.sessions.has(1));
  await Bun.sleep(10);
  expect(browser.commands).not.toContain("Page.enable 1");
  expect(browser.commands).not.toContain("Runtime.evaluate 1");
});

test("a revoke that waited for a reattach acts on nothing the reattach ended", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  browser.held.set(1, deferred());
  browser.end(1);
  await Bun.sleep(5);
  // The owner takes the tab back while the reattach waits for Chrome.
  browser.move(1, -1);
  await Bun.sleep(5);
  browser.held.get(1)?.resolve();
  await until(() => browser.posted.find((posted) => posted.type === "detached"));
  await Bun.sleep(20);
  // The reattach detached its own new session once; nothing acted on the tab afterwards.
  expect(browser.detachAttempts).toEqual([1]);
  expect(browser.actions).not.toContain("remove 1");
});

test("setup a reattach could not restore in full is refused before it reaches Chrome", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  const script = "Page.addScriptToEvaluateOnNewDocument";
  for (let index = 0; index < 256; index++)
    await send({
      type: "cdp",
      group: "p",
      tab: 1,
      method: script,
      params: { source: `${index}` },
    })();
  browser.commands.length = 0;
  expect(
    await send({ type: "cdp", group: "p", tab: 1, method: script, params: { source: "over" } })(),
  ).toMatchObject({ error: { code: "capacity" } });
  expect(browser.commands).toEqual([]);
});

test("of two setup commands in flight for the last slot exactly one is admitted", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  const script = "Page.addScriptToEvaluateOnNewDocument";
  for (let index = 0; index < 255; index++)
    await send({
      type: "cdp",
      group: "p",
      tab: 1,
      method: script,
      params: { source: `${index}` },
    })();
  const held = deferred();
  browser.heldCommands.set(script, held);
  const before = browser.commands.filter((sent) => sent.startsWith(script)).length;
  const first = send({ type: "cdp", group: "p", tab: 1, method: script, params: { source: "a" } });
  await until(
    () => browser.commands.filter((sent) => sent.startsWith(script)).length === before + 1,
  );
  const second = send({ type: "cdp", group: "p", tab: 1, method: script, params: { source: "b" } });
  expect(await second()).toMatchObject({ error: { code: "capacity" } });
  held.resolve();
  expect(await first()).toMatchObject({ result: {} });
  expect(browser.commands.filter((sent) => sent.startsWith(script)).length).toBe(256 + 1);
});

test("a tab that moves during frame cleanup is never attached", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  const cleanup = deferred();
  browser.heldScripts.set(1, cleanup);
  const claim = send({ type: "claim", group: "p" });
  await until(() => browser.scripted.includes(1));
  browser.move(1, -1);
  cleanup.resolve();
  expect(await claim()).toMatchObject({ result: { tabs: [] } });
  expect(browser.actions).not.toContain("attach 1");
});

test("a reattach that loses its tab between the pin script's two commands sends no second", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  const pin = deferred();
  browser.heldCommands.set("Page.addScriptToEvaluateOnNewDocument", pin);
  browser.commands.length = 0;
  browser.end(1);
  await until(() => browser.commands.includes("Page.addScriptToEvaluateOnNewDocument 1"));
  browser.move(1, -1);
  pin.resolve();
  await until(() => !browser.sessions.has(1));
  await Bun.sleep(10);
  expect(browser.commands).not.toContain("Runtime.evaluate 1");
});

test("a failed reattach never detaches a new owner attachment after its tab moves", async () => {
  const { browser, send } = await worker({ p: P, q: Q }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  await send({ type: "claim", group: "q" })();
  const tree = deferred();
  browser.heldCommands.set("Page.getFrameTree", tree);
  browser.end(1);
  await until(() => browser.commands.includes("Page.getFrameTree 1"));
  // Chrome ends this session too; after the move, a foreign debugger attaches.
  browser.end(1);
  browser.move(1, Q);
  browser.sessions.add(1);
  const attempts = browser.detachAttempts.length;
  tree.resolve();
  await Bun.sleep(20);
  expect(browser.detachAttempts.length).toBe(attempts);
  expect(browser.sessions.has(1)).toBe(true);
  expect(
    await send({ type: "cdp", group: "q", tab: 1, method: "Runtime.evaluate" })(),
  ).toMatchObject({
    error: { code: "target_closed" },
  });
});

test("a command held while its life ends never reaches the next life's attachment", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  const disable = deferred();
  browser.heldCommands.set("Runtime.disable", disable);
  const enable = send({ type: "cdp", group: "p", tab: 1, method: "Runtime.enable" });
  await until(() => browser.commands.includes("Runtime.disable 1"));
  expect(await send({ type: "release", group: "p", close: false })()).toMatchObject({
    result: { released: true },
  });
  await send({ type: "claim", group: "p" })();
  browser.heldCommands.delete("Runtime.disable");
  browser.commands.length = 0;
  disable.resolve();
  expect(await enable()).toMatchObject({ error: { code: "target_closed" } });
  expect(browser.commands).not.toContain("Runtime.enable 1");
});

test("setup answered after its life ended is never recorded for the next life", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  const answer = deferred();
  browser.heldCommands.set("Page.enable", answer);
  const enable = send({ type: "cdp", group: "p", tab: 1, method: "Page.enable" });
  await until(() => browser.commands.includes("Page.enable 1"));
  await send({ type: "release", group: "p", close: false })();
  await send({ type: "claim", group: "p" })();
  browser.heldCommands.delete("Page.enable");
  answer.resolve();
  expect(await enable()).toMatchObject({ error: { code: "target_closed" } });
  // A reattach of the new life replays nothing the old one set up.
  browser.commands.length = 0;
  browser.end(1);
  await until(() => browser.sessions.has(1) && browser.commands.includes("Runtime.evaluate 1"));
  expect(browser.commands).not.toContain("Page.enable 1");
});

test("a command waiting for a reattach that failed is refused, not sent to the tab", async () => {
  const { browser, send } = await worker({ p: P, q: Q }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  browser.commands.length = 0;
  browser.held.set(1, deferred());
  browser.end(1);
  await Bun.sleep(5);
  const waiting = send({ type: "cdp", group: "p", tab: 1, method: "Runtime.evaluate" });
  await Bun.sleep(5);
  browser.move(1, Q);
  browser.held.get(1)?.resolve();
  expect(await waiting()).toMatchObject({ error: { code: "target_closed" } });
  // The old command went nowhere; life q's own attach then sends only its pin script.
  expect(browser.commands).not.toContain("Runtime.evaluate 1");
});

test("a command or close of another group never acts on the tab", async () => {
  const { browser, send } = await worker({ p: P, q: Q }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  await send({ type: "claim", group: "q" })();
  // The owner moves p's tab into q; neither group may claim it now.
  browser.move(1, Q);
  await send({ type: "release", group: "p", close: false })();
  await send({ type: "claim", group: "q" })();
  expect(browser.sessions.has(1)).toBe(false);
  browser.commands.length = 0;
  // Requests p queued earlier arrive now: they refuse instead of acting on q's attachment.
  expect(
    await send({ type: "cdp", group: "p", tab: 1, method: "Runtime.evaluate" })(),
  ).toMatchObject({ error: { code: "target_closed" } });
  expect(await send({ type: "close", group: "p", tab: 1 })()).toMatchObject({
    error: { code: "target_closed" },
  });
  // A request without its group never acts either.
  expect(await send({ type: "cdp", tab: 1, method: "Runtime.evaluate" })()).toMatchObject({
    error: { code: "target_closed" },
  });
  expect(browser.commands).toEqual([]);
  expect(browser.tabs.has(1)).toBe(true);
  expect(
    await send({ type: "cdp", group: "q", tab: 1, method: "Runtime.evaluate" })(),
  ).toMatchObject({ error: { code: "target_closed" } });
});

// A tab the owner is not looking at is drawn about once a second; while the agent works in it the
// worker keeps it drawn with a screencast of its own, whose frames never reach the agent, and
// yields to the agent's own screencast.
test("an agent tab stays drawn while the agent works in it", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  const cdp = (method: string) => send({ type: "cdp", group: "p", tab: 1, method, params: {} })();
  const casts = () => browser.commands.filter((command) => command.includes("Screencast 1"));
  await cdp("Runtime.evaluate");
  await cdp("Input.dispatchMouseEvent");
  expect(casts()).toEqual(["Page.startScreencast 1"]);
  // Its frame is answered and dropped.
  const before = browser.posted.length;
  browser.events.cdp.fire({ tabId: 1 }, "Page.screencastFrame", { sessionId: 4, data: "" });
  await Bun.sleep(10);
  expect(browser.commands).toContain("Page.screencastFrameAck 1");
  expect(
    browser.posted.slice(before).some((message) => message.method === "Page.screencastFrame"),
  ).toBe(false);
  // The agent's own screencast replaces it, and its frames reach the agent.
  await cdp("Page.startScreencast");
  browser.events.cdp.fire({ tabId: 1 }, "Page.screencastFrame", { sessionId: 5, data: "" });
  await until(() => browser.posted.find((message) => message.method === "Page.screencastFrame"));
  await cdp("Page.stopScreencast");
  await cdp("Runtime.evaluate");
  expect(casts()).toEqual([
    "Page.startScreencast 1",
    "Page.stopScreencast 1",
    "Page.startScreencast 1",
    "Page.stopScreencast 1",
    "Page.startScreencast 1",
  ]);
});

// A host of another contract says so; the badge and the popup tell the owner why nothing works.
test("a host of another contract is shown to the owner", async () => {
  const { browser } = await worker({ p: P }, [[1, P]]);
  browser.port.onMessage.fire({ type: "incompatible", contract: 3 });
  await until(() => browser.badge === "!");
  const status = await new Promise<Record<string, unknown>>((reply) =>
    browser.popup.fire(
      { type: "get" },
      { id: "worker", url: "chrome-extension://worker/popup.html" },
      reply,
    ),
  );
  expect(status).toMatchObject({ connected: true, hostContract: 3 });
});

// An agent tab's download is told to the host with its finished file, and only the host's word
// that it kept a copy lets the browser's copy and its list entry go.
test("an agent tab's download goes to the host, and the browser copy only once the host kept it", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  browser.events.cdp.fire({ tabId: 1 }, "Page.downloadWillBegin", {
    guid: "g1",
    url: "https://example.test/final.pdf",
    frameId: "t1",
    suggestedFilename: "final.pdf",
  });
  browser.download(5, "https://example.test/export", "https://example.test/final.pdf");
  browser.finish(5, "/home/owner/Downloads/final.pdf");
  const reported = await until(() => browser.posted.find((posted) => posted.type === "download"));
  expect(reported).toEqual({
    type: "download",
    group: "p",
    id: 5,
    urls: ["https://example.test/export", "https://example.test/final.pdf"],
    name: "final.pdf",
    state: "complete",
    path: "/home/owner/Downloads/final.pdf",
  });
  expect(browser.removed).toEqual([]);
  expect(await send({ type: "forget", download: 5 })()).toMatchObject({ result: {} });
  expect(browser.removed).toEqual(["file 5", "entry 5"]);
});

// A small file can be complete before the agent tab's CDP event reaches the worker, on a loaded
// machine: the download is still the agent's, and it goes to the host once the event arrives.
test("a download that finished before its agent tab announced it still goes to the host", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  browser.download(9, "https://example.test/small.bin");
  browser.finish(9, "/home/owner/Downloads/small (1).bin");
  await Bun.sleep(10);
  expect(browser.posted.find((posted) => posted.type === "download")).toBeUndefined();
  browser.events.cdp.fire({ tabId: 1 }, "Page.downloadWillBegin", {
    guid: "g9",
    url: "https://example.test/small.bin",
    frameId: "t1",
    suggestedFilename: "small.bin",
  });
  const reported = await until(() => browser.posted.find((posted) => posted.type === "download"));
  expect(reported).toMatchObject({
    group: "p",
    id: 9,
    name: "small.bin",
    state: "complete",
    path: "/home/owner/Downloads/small (1).bin",
  });
});

test("an opener event cannot give the session an owner tab, its contents or its download", async () => {
  const { browser, send } = await worker({ p: P }, []);
  await send({ type: "claim", group: "p" })();
  await send({ type: "open", group: "p", url: "about:blank" })();
  browser.tabs.set(30, { id: 30, groupId: -1, windowId: 2, url: "https://example.test/file" });
  browser.navigationTarget.fire({ sourceTabId: 101, tabId: 30, url: browser.tab(30).url });
  expect(browser.tab(30).groupId).toBe(-1);
  browser.move(30, P);
  browser.tabs.set(31, { id: 31, groupId: P, windowId: 1, url: "https://example.test/owner" });
  browser.events.tabsCreated.fire(browser.tab(31));
  browser.download(6, "https://example.test/file");
  browser.finish(6, "/home/owner/Downloads/file.csv");
  expect(await send({ type: "claim", group: "p" })()).toMatchObject({
    result: { tabs: [{ tab: 101 }] },
  });
  expect(await send({ type: "tabs", tabs: [30, 31] })()).toMatchObject({ result: { tabs: [] } });
  expect(await send({ type: "cdp", group: "p", tab: 30, method: "Page.navigate" })()).toMatchObject(
    {
      error: { code: "target_closed" },
    },
  );
  expect(await send({ type: "release", group: "p", close: true })()).toMatchObject({
    result: { released: true },
  });
  expect(browser.posted.find((posted) => posted.type === "download")).toBeUndefined();
  expect(browser.actions).not.toContain("attach 30");
  expect(browser.actions).not.toContain("attach 31");
  expect(browser.tabs.has(30)).toBe(true);
  expect(browser.tabs.has(31)).toBe(true);
  expect(browser.tabs.has(101)).toBe(false);
});

// The owner's own downloads, in tabs of no agent, are never reported or removed.
test("a download no agent tab announced stays the owner's", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  browser.events.cdp.fire({ tabId: 1 }, "Page.downloadWillBegin", {
    guid: "g1",
    url: "https://example.test/agent.pdf",
  });
  browser.download(7, "https://owner.test/mine.pdf");
  browser.finish(7, "/home/owner/Downloads/mine.pdf");
  browser.download(8, "https://example.test/failed.pdf");
  browser.events.cdp.fire({ tabId: 1 }, "Page.downloadWillBegin", {
    guid: "g2",
    url: "https://example.test/failed.pdf",
  });
  browser.finish(8, "", "interrupted");
  const failed = await until(() => browser.posted.find((posted) => posted.type === "download"));
  expect(failed).toMatchObject({
    id: 8,
    state: "interrupted",
    urls: ["https://example.test/failed.pdf"],
  });
  await Bun.sleep(20);
  expect(browser.posted.filter((posted) => posted.type === "download")).toHaveLength(1);
  expect(browser.removed).toEqual([]);
});

test("an upgrade pauses collection without overwriting saved Full, control or private sites", async () => {
  const browser = new Browser({}, []);
  browser.stored = { enabled: false, observation: "full", private: ["bank.example"] };
  await boot(browser);
  expect(browser.posted.find((message) => message.type === "hello")).toMatchObject({
    enabled: false,
    observation: "off",
  });
  expect(await popup(browser, { type: "get" })).toMatchObject({
    enabled: false,
    observation: "full",
    consentRequired: true,
    privateSites: ["bank.example"],
  });
  expect(browser.stored).toEqual({
    enabled: false,
    observation: "full",
    private: ["bank.example"],
  });
  expect(
    browser.posted.some((message) => message.type === "observation" && message.profile !== "off"),
  ).toBe(false);
  expect(await popup(browser, { type: "accept", profile: "full" })).toMatchObject({
    enabled: false,
    observation: "full",
    consentRequired: false,
  });
  expect(browser.stored).toEqual({
    enabled: false,
    observation: "full",
    private: ["bank.example"],
    consentRevision: 1,
  });
});

test("a saved Off stays Off after consent and a worker restart", async () => {
  const browser = new Browser({}, []);
  browser.stored = { enabled: true, observation: "off" };
  await boot(browser);
  expect(await popup(browser, { type: "accept", profile: "off" })).toMatchObject({
    enabled: true,
    observation: "off",
    consentRequired: false,
  });
  expect(
    browser.posted.some((message) => message.type === "observation" && message.profile !== "off"),
  ).toBe(false);
  const next = new Browser({}, []);
  next.stored = { ...browser.stored };
  await boot(next);
  expect(await popup(next, { type: "get" })).toMatchObject({
    enabled: true,
    observation: "off",
    consentRequired: false,
  });
});

test("an older host stays paused even after consent until a compatible build answers", async () => {
  const browser = new Browser({}, []);
  browser.hostVersion = "0.0.1-alpha.1";
  browser.stored = { enabled: true, observation: "off" };
  await boot(browser);
  expect(await popup(browser, { type: "accept", profile: "full" })).toMatchObject({
    enabled: false,
    hostUpdateRequired: true,
  });
  expect(
    browser.posted.some((message) => message.type === "control" && message.enabled === true),
  ).toBe(false);
  expect(
    browser.posted.some((message) => message.type === "observation" && message.profile !== "off"),
  ).toBe(false);
  browser.port.onMessage.fire({ type: "about", version: "0.2.7", commit: "fixture" });
  expect(await popup(browser, { type: "get" })).toMatchObject({
    enabled: true,
    hostUpdateRequired: false,
    observation: "full",
  });
  const messages = browser.posted.filter(
    (message) => message.type === "control" || message.type === "observation",
  );
  expect(messages).toMatchObject([
    { type: "control", enabled: false, controlBlock: "extension_unavailable" },
    { type: "observation", profile: "full" },
    { type: "control", enabled: true },
  ]);
});

test("a managed worker ignores Chrome's injected key for host compatibility and disk reload", async () => {
  const browser = new Browser({}, []);
  browser.installType = "admin";
  browser.manifest = { version: "0.2.15", key: "injected" };
  await boot(browser);

  expect(browser.posted.find((message) => message.type === "hello")).toMatchObject({
    fixedFolderReload: false,
  });
  expect(await popup(browser, { type: "get" })).toMatchObject({ enabled: true });
  browser.port.onMessage.fire({ type: "reload", version: "0.2.14" });
  expect(browser.posted).toContainEqual({ type: "reloadSkipped", version: "0.2.14" });
  expect(browser.reloads).toBe(0);

  browser.port.onMessage.fire({ type: "incompatible", contract: 99 });
  expect(await popup(browser, { type: "get" })).toMatchObject({ enabled: false });
});

test("a staged browser update waits for the matching host and the worker's active request", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  const held = deferred();
  const method = "Page.enable";
  browser.heldCommands.set(method, held);
  const answer = send({ type: "cdp", group: "p", tab: 1, method });
  try {
    await until(() => browser.commands.some((command) => command.startsWith(method)));
    browser.updateAvailable.fire({ version: "1.2.3" });
    await until(() => browser.posted.some((message) => message.type === "browserUpdatePending"));
    expect(browser.posted).toContainEqual({ type: "browserUpdatePending", version: "1.2.3" });
    browser.port.onMessage.fire({ type: "browserUpdateReady", version: "1.2.2" });
    expect(browser.reloads).toBe(0);
    browser.port.onMessage.fire({ type: "browserUpdateReady", version: "1.2.3" });
    expect(browser.reloads).toBe(0);
  } finally {
    held.resolve();
  }
  await answer();
  await until(() => browser.reloads === 1);
  browser.port.onMessage.fire({ type: "browserUpdateReady", version: "1.2.3" });
  expect(browser.reloads).toBe(1);
  expect(browser.stored.consentRevision).toBe(1);
});

test("a staged update is reannounced on the replacement native connection", async () => {
  const browser = new Browser({}, []);
  browser.installType = "admin";
  await boot(browser);
  browser.updateAvailable.fire({ version: "1.2.3" });
  await until(() => browser.posted.some((message) => message.type === "browserUpdatePending"));
  const prior = browser.port.onMessage.listeners.at(-1);
  browser.port.onDisconnect.fire();
  prior?.({ type: "browserUpdateReady", version: "1.2.3" });
  expect(browser.reloads).toBe(0);
  await expect
    .poll(
      () => browser.posted.filter((message) => message.type === "browserUpdatePending").length,
      {
        timeout: 4000,
      },
    )
    .toBe(2);
  browser.port.onMessage.fire({ type: "browserUpdateReady", version: "1.2.3" });
  expect(browser.reloads).toBe(1);
});

test("an unpacked worker leaves admission off on the first legacy rollback connection", async () => {
  const browser = new Browser({}, []);
  browser.hostVersion = "0.2.14";
  browser.installType = "development";
  browser.manifest = { version: "0.2.15" };
  browser.stored = { consentRevision: 1, enabled: true, observation: "standard" };
  await boot(browser);

  expect(browser.posted.find((message) => message.type === "hello")).toMatchObject({
    enabled: false,
  });
  expect(await popup(browser, { type: "get" })).toMatchObject({
    enabled: false,
    hostUpdateRequired: true,
  });
  expect(browser.posted.some((message) => message.type === "control" && message.enabled)).toBe(
    false,
  );
});

test("a disconnected rollback request cannot suppress reload on its replacement port", async () => {
  const browser = new Browser({}, []);
  browser.hostVersion = "0.2.14";
  browser.installType = "development";
  browser.manifest = { version: "0.2.15" };
  browser.stored = { consentRevision: 1, enabled: true, reloadedFor: "0.2.15" };
  const held = deferred();
  browser.reloadStorageHeld = held;
  const fetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    (input: RequestInfo | URL, options?: RequestInit) =>
      String(input) === "chrome-extension://worker/manifest.json"
        ? Promise.resolve(Response.json({ version: "0.2.14" }))
        : fetch(input, options),
    { preconnect: fetch.preconnect },
  );

  try {
    await boot(browser);
    browser.port.onMessage.fire({ type: "reload", version: "0.2.14" });
    await until(() => browser.reloadStorageOperations === 1);
    browser.port.onDisconnect.fire();
    await expect
      .poll(() => browser.posted.filter((message) => message.type === "hello").length, {
        timeout: 4000,
      })
      .toBe(2);
    expect(browser.reloads).toBe(0);
    browser.port.onMessage.fire({ type: "reload", version: "0.2.14" });
    held.resolve();

    await expect.poll(() => browser.reloads).toBe(1);
    expect(browser.stored.reloadedFor).toBeUndefined();
    expect(browser.posted.some((message) => message.type === "reloadSkipped")).toBe(false);
  } finally {
    held.resolve();
    globalThis.fetch = fetch;
  }
});

test("generated pin and disconnect orders leave only the current reload eligible", async () => {
  const fetch = globalThis.fetch;
  const settlementOrders = [
    ["old", "replacement"],
    ["replacement", "old"],
  ] as const;
  try {
    for (const target of ["0.2.14", "0.2.16"]) {
      for (const order of settlementOrders) {
        const trace = `${target}: ${order.join(" then ")}`;
        const browser = new Browser({}, []);
        browser.hostVersion = target;
        browser.installType = "development";
        browser.manifest = { version: "0.2.15" };
        browser.stored = { consentRevision: 1, enabled: true, reloadedFor: target };
        const gates = { old: deferred(), replacement: deferred() };
        let published = browser.manifest.version;
        globalThis.fetch = Object.assign(
          (input: RequestInfo | URL, options?: RequestInit) =>
            String(input) === "chrome-extension://worker/manifest.json"
              ? Promise.resolve(Response.json({ version: published }))
              : fetch(input, options),
          { preconnect: fetch.preconnect },
        );

        try {
          await boot(browser);
          const reload = () => browser.port.onMessage.fire({ type: "reload", version: target });
          reload();
          await until(() => browser.posted.some((message) => message.type === "reloadSkipped"));
          expect(browser.reloads, trace).toBe(0);
          expect(browser.reloadStorageOperations, trace).toBe(0);

          published = target;
          browser.reloadStorageHeld = gates.old;
          reload();
          await until(() => browser.reloadStorageOperations === 1);
          expect(browser.stored.reloadedFor, trace).toBeUndefined();
          expect(browser.reloads, trace).toBe(0);

          browser.port.onDisconnect.fire();
          await expect
            .poll(() => browser.posted.filter((message) => message.type === "hello").length, {
              timeout: 4000,
            })
            .toBe(2);
          browser.reloadStorageHeld = gates.replacement;
          reload();
          await until(() => browser.reloadStorageOperations === 2);
          expect(browser.reloads, trace).toBe(0);

          let expected = 0;
          let settlements = 0;
          for (const step of order) {
            gates[step].resolve();
            settlements++;
            await until(() => browser.reloadStorageSettlements === settlements);
            await Promise.resolve();
            if (step === "replacement") expected = 1;
            expect(browser.reloads, trace).toBe(expected);
            expect(browser.stored.reloadedFor, trace).toBeUndefined();
          }
        } finally {
          gates.old.resolve();
          gates.replacement.resolve();
        }
      }
    }
  } finally {
    globalThis.fetch = fetch;
  }
}, 20_000);

test("popup requests share a bounded budget and replies release it", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  const requests = Array.from({ length: 32 }, () => popup(browser, { type: "recent", tab: 1 }));
  await until(() => browser.posted.filter((message) => message.type === "journal").length === 32);
  expect(await popup(browser, { type: "record", action: "status", tab: 1 })).toMatchObject({
    error: "busy",
  });
  for (const message of browser.posted.filter((message) => message.type === "journal")) {
    browser.port.onMessage.fire({ type: "journaled", request: message.request, lines: [] });
  }
  expect(await Promise.all(requests)).toHaveLength(32);
  const next = popup(browser, { type: "recent", tab: 1 });
  await until(() => browser.posted.filter((message) => message.type === "journal").length === 33);
  browser.port.onMessage.fire({
    type: "journaled",
    request: browser.posted.at(-1)?.request,
    lines: [],
  });
  expect(await next).toMatchObject({ lines: [] });
});

test("ordinary command, release and detach failures are bounded and reconnect still answers", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  const heldCommand = deferred();
  browser.heldCommands.set("Runtime.evaluate", heldCommand);
  const command = send({
    type: "cdp",
    group: "p",
    tab: 1,
    method: "Runtime.evaluate",
    params: { expression: "1" },
  });
  await until(() => browser.commands.some((entry) => entry.startsWith("Runtime.evaluate 1")));
  const release = send({ type: "release", group: "p", close: false });
  const [commandAnswer, releaseAnswer] = await Promise.all([command(), release()]);
  expect(["timeout", "target_closed"]).toContain(
    (commandAnswer.error as { code?: string } | undefined)?.code,
  );
  expect(releaseAnswer.result).toEqual({ released: true });
  expect(browser.sessions.size).toBe(0);
});

test("a removed control tab abandons only its generation, preserves sites and permits replacement", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  const anchor = [...browser.tabs.values()].find((tab) => tab.url.includes("group.html#"));
  if (!anchor) throw new Error("control tab missing");
  browser.tabs.delete(anchor.id);
  browser.events.tabsRemoved.fire(anchor.id);
  await Bun.sleep(30);
  expect(browser.tabs.has(1)).toBe(true);
  expect(browser.actions).not.toContain("remove 1");
  const closed = await send({ type: "release", group: "p", close: true })();
  expect(closed.result ?? closed.error).toBeDefined();
  expect(browser.tabs.has(1)).toBe(true);
  browser.claimGroups.push(P);
  expect((await send({ type: "claim", group: "p" })()).result).toBeDefined();
});

test("managed policy gates control, overrides local choices and reverts when removed", async () => {
  const browser = new Browser({}, []);
  browser.stored = { consentRevision: 0, enabled: true, observation: "full" };
  browser.managedStored = {
    enabled: false,
    observation: "standard",
    enterpriseConsent: true,
    consentRevision: 1,
  };
  await boot(browser);
  expect(await popup(browser, { type: "get" })).toMatchObject({
    enabled: false,
    consentRequired: false,
    managedControl: true,
    managedObservation: true,
    managedPolicy: true,
  });
  browser.managedStored = {};
  browser.storageChanged.fire({}, "managed");
  await Bun.sleep(30);
  const reverted = await popup(browser, { type: "get" });
  expect(reverted.managedControl).not.toBe(true);
  expect(reverted.managedObservation).not.toBe(true);
  expect(browser.posted.filter((message) => message.type === "control")).not.toHaveLength(0);
});

test("live managed policy changes reach the host while control stays enabled", async () => {
  const browser = new Browser({}, []);
  browser.stored = { consentRevision: 1, enabled: true, observation: "full" };
  await boot(browser);
  await until(() =>
    browser.posted.some((message) => message.type === "control" && message.enabled),
  );
  const controls = () => browser.posted.filter((message) => message.type === "control");
  const beforeAdd = controls().length;
  browser.managedStored = {
    observation: "standard",
    enterpriseConsent: true,
    consentRevision: 1,
  };
  browser.storageChanged.fire({}, "managed");
  await until(() => controls().length > beforeAdd && controls().at(-1)?.managedPolicy === true);
  expect(controls().at(-1)).toMatchObject({ enabled: true, managedPolicy: true });
  const beforeRemove = controls().length;
  browser.managedStored = {};
  browser.storageChanged.fire({}, "managed");
  await until(() => controls().length > beforeRemove && controls().at(-1)?.managedPolicy === false);
  expect(controls().at(-1)).toMatchObject({ enabled: true, managedPolicy: false });
});

test("accepting consent reaches the host while owner control remains off", async () => {
  const browser = new Browser({}, []);
  browser.stored = { enabled: false };
  await boot(browser);
  await popup(browser, { type: "accept", profile: "full" });
  expect(browser.posted.filter((message) => message.type === "control").at(-1)).toMatchObject({
    enabled: false,
    controlBlock: "permission_required",
    consentRequired: false,
  });
});

test("a corrupt owned-group registry is quarantined without stopping the worker", async () => {
  for (const corrupt of [null, "corrupt"]) {
    const browser = new Browser({}, []);
    browser.stored.ownedGroups = corrupt;
    await boot(browser);
    await until(() =>
      browser.posted.some((message) => message.type === "control" && message.enabled === true),
    );
    expect(await popup(browser, { type: "get" })).toMatchObject({ enabled: true });
  }
});

test("empty and invalid managed storage keep the normal interactive consent gate", async () => {
  for (const managedStored of [
    {},
    { enterpriseConsent: true, consentRevision: 0 },
    { enabled: "yes" },
  ]) {
    const browser = new Browser({}, []);
    browser.stored = {};
    browser.managedStored = managedStored;
    await boot(browser);
    expect(await popup(browser, { type: "get" })).toMatchObject({
      enabled: false,
      consentRequired: true,
    });
    expect(browser.posted.some((message) => message.type === "control" && message.enabled)).toBe(
      false,
    );
  }
});

test("observation off answers recent locally without a host journal request", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  await popup(browser, { type: "accept", profile: "off" });
  const before = browser.posted.filter((message) => message.type === "journal").length;
  expect(await popup(browser, { type: "recent", tab: 1 })).toEqual({ lines: [] });
  expect(browser.posted.filter((message) => message.type === "journal")).toHaveLength(before);
});

test("owned tabs disable discarding on attach and restore it on release", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  expect(browser.actions).toContain("discardable 1 false");
  await send({ type: "release", group: "p", close: false })();
  expect(browser.actions).toContain("discardable 1 true");
});

test("release restores a tab's original discarding preference", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  browser.tab(1).autoDiscardable = false;
  await send({ type: "claim", group: "p" })();
  expect(browser.actions).toContain("discardable 1 false");
  await send({ type: "release", group: "p", close: false })();
  expect(browser.actions.filter((action) => action === "discardable 1 false")).toHaveLength(2);
  expect(browser.actions).not.toContain("discardable 1 true");
});

test("long reconnects use a durable MV3 alarm after exponential backoff", async () => {
  const browser = new Browser({}, []);
  await boot(browser);
  // Healthy about answers would reset the backoff; hold later ones so the backoff itself is visible.
  browser.aboutHeld = deferred();
  vi.useFakeTimers();
  try {
    const hellos = () => browser.posted.filter((message) => message.type === "hello").length;
    const initial = hellos();
    for (const wait of [1000, 2000, 4000, 8000, 16000]) {
      const before = hellos();
      browser.port.onDisconnect.fire();
      await vi.advanceTimersByTimeAsync(wait);
      expect(hellos()).toBe(before + 1);
    }
    browser.port.onDisconnect.fire();
    await vi.advanceTimersByTimeAsync(0);
    expect(browser.alarmCreated.at(-1)).toBeCloseTo(32_000 / 60_000, 5);
    const before = hellos();
    browser.alarms.fire({ name: "nddev-reconnect" });
    expect(hellos()).toBe(before + 1);
    expect(hellos()).toBeGreaterThan(initial);
  } finally {
    vi.useRealTimers();
  }
});

test("a failed control-tab group creation abandons only that identity and replacement succeeds", async () => {
  const browser = new Browser({}, []);
  const owner = managed(browser);
  await owner.groups.load();
  browser.failNextGroup = true;
  await expect(owner.groups.ensure("p")).rejects.toThrow();
  expect(await owner.groups.inventory()).toMatchObject({ groups: [{ state: "abandoned" }] });
  const controls = () =>
    [...browser.tabs.values()].filter((tab) => tab.url.includes("group.html#"));
  expect(controls()).toHaveLength(1);
  await owner.groups.ensure("p");
  expect(controls().length).toBeGreaterThanOrEqual(2);
  expect(owner.groups.live("p")).toBeDefined();
});

test("a held detach makes release fail closed in finite time without ending the session", async () => {
  const { browser, send } = await worker({ p: P }, [[1, P]]);
  await send({ type: "claim", group: "p" })();
  const held = deferred();
  browser.heldDetach.set(1, held);
  vi.useFakeTimers();
  let answer: () => Promise<Message>;
  try {
    answer = send({ type: "release", group: "p", close: false });
    for (let attempt = 0; attempt < 100 && !browser.detachAttempts.includes(1); attempt++)
      await vi.advanceTimersByTimeAsync(10);
    expect(browser.detachAttempts).toContain(1);
    await vi.advanceTimersByTimeAsync(10_000);
  } finally {
    vi.useRealTimers();
  }
  const release = await answer();
  expect(release.error).toMatchObject({ code: "timeout" });
  expect(browser.sessions.has(1)).toBe(true);
  expect(browser.detachAttempts.filter((tab) => tab === 1)).toHaveLength(1);
  held.resolve();
});
