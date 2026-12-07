// Thin browser layer for ADR 0015: the Rust host owns sessions and policy.
// This worker only attaches chrome.debugger to tabs created for the matching session and
// relays their CDP traffic over native messaging. Other tabs are never touched.

import type {
  BadgeColors,
  BrowserStatus,
  Build,
  FrontendConfig,
  GroupDashboard,
  GroupStatus,
  Observation,
  OwnerRecent,
  OwnerRecording,
} from "./generated/types.gen.js";
import { CleanupUnconfirmed, Groups } from "./groups.js";
import { type FrameTree, Restore, restricted } from "./restore.js";

// Bind callbacks and delayed reconnects to the platform context that created this worker.
const chrome = globalThis.chrome;

const HOST = "ai.nddev.browseruse";
const PROTOCOL = "1.3";
const ENABLED = "enabled";
// The owner's observation profile (docs/observability.md): what agent activity is collected.
const OBSERVATION = "observation";
const CONSENT = "consentRevision";
let config: FrontendConfig;
let badgeColors: BadgeColors | undefined;
let localConsented = false;
let localEnabled = true;
let localObservation: Observation;
let consented = false;
let desiredEnabled = true;
let desiredObservation: Observation;
type ManagedPolicy = {
  enabled?: boolean;
  observation?: Observation;
  enterpriseConsent?: boolean;
  consentRevision?: number;
};
let managedPolicy: ManagedPolicy = {};
let hostReady = false;
let policyGeneration = 0;
let policyDrain: Promise<void> = Promise.resolve();
const OBSERVATIONS: readonly Observation[] = ["full", "standard", "off"];
const GROUPS = "groups";
// The owner's private sites: agents still work there, but the journal keeps no content of them.
const PRIVATE = "private";

const LEGACY_RELOAD_RECEIPT = "reloadedFor";
let reloading: chrome.runtime.Port | undefined;
const OWNER = "owner:";
const PIN = "nddev-pin";
// Installed in every agent tab: remembers the element of the last right-click, for pinning.
const CONTEXT = `if (!globalThis.__nddevContext) { globalThis.__nddevContext = true; addEventListener("contextmenu", (event) => { globalThis.__nddevContextTarget = event.target; }, true); }`;
// Marks that element as the next pin, `[data-nddev-pin="N"]`, or names the pin it already is.
const PINNING = `(() => { const target = globalThis.__nddevContextTarget; if (!(target instanceof Element)) return 0; const known = Number(target.getAttribute("data-nddev-pin")); if (known) return known; const number = Math.max(0, ...[...document.querySelectorAll("[data-nddev-pin]")].map((pin) => Number(pin.getAttribute("data-nddev-pin")) || 0)) + 1; target.setAttribute("data-nddev-pin", String(number)); return number; })()`;
// This worker's scripts in agent tabs (the right-click listener, the pin marker, the ghost cursor)
// run in an isolated world of this name: the page sees none of their globals or properties, and
// shares only the DOM with them.
const WORLD = "nddev";

// Events no agent uses that flood native messaging on busy pages.
const NOISY = new Set(["Network.dataReceived", "Network.resourceChangedPriority"]);
// Setup commands a frozen or discarded tab never answers; an attach or replay waiting on one
// would hang, so each gets a deadline.
const SETUP = new Set([
  "Browser.getWindowForTarget",
  "Emulation.setEmulatedMedia",
  "Emulation.setFocusEmulationEnabled",
  "Log.enable",
  "Network.enable",
  "Page.createIsolatedWorld",
  "Page.enable",
  "Page.getFrameTree",
  "Page.setDownloadBehavior",
  "Page.setLifecycleEventsEnabled",
  "Runtime.disable",
  "Runtime.enable",
  "Runtime.runIfWaitingForDebugger",
  "Target.getTargetInfo",
  "Target.setAutoAttach",
]);

// While Chrome captures a screenshot of an agent tab, this worker's ghost cursor, the page's
// scrollbars and the text caret stay out of it; the accessibility labels a labelled screenshot
// draws stay in.
const SHOT_CSS =
  "#nddev-ghost-cursor { display: none !important } html { scrollbar-width: none !important } ::-webkit-scrollbar { display: none !important } * { caret-color: transparent !important }";
// Chrome draws a tab the owner is not looking at about once a second, and Playwright waits for
// two animation frames before each pointer action: an agent's click in such a tab took two
// seconds, and a screenshot waited for a frame. Chrome draws a tab that is being captured as if
// it were shown, so while an agent works in a tab the worker keeps a screencast of it open, of
// 8x8 pixels and at most one frame every 600 draws, whose frames go nowhere. It ends after
// AWAKE_IDLE_MS without a command, so idle agent tabs cost nothing. The agent's own screencast,
// for a recording, replaces it while it runs.

const AWAKE = { format: "jpeg", quality: 1, maxWidth: 8, maxHeight: 8, everyNthFrame: 600 };
type Awake = {
  timer: ReturnType<typeof setTimeout> | undefined;
  on: boolean;
  agent: boolean;
  focused: boolean;
};
const awake = new Map<number, Awake>();

function awakeOf(tab: number): Awake {
  let state = awake.get(tab);
  if (!state) {
    state = { timer: undefined, on: false, agent: false, focused: false };
    awake.set(tab, state);
  }
  return state;
}

async function wake(tab: number): Promise<void> {
  const state = awakeOf(tab);
  clearTimeout(state.timer);
  state.timer = setTimeout(() => void rest(tab, state), config.awakeIdleMs);
  if (!state.focused) {
    await command({ tabId: tab }, "Emulation.setFocusEmulationEnabled", { enabled: true })
      .then(() => {
        state.focused = true;
      })
      .catch(() => undefined);
  }
  if (state.on || state.agent) return;
  state.on = true;
  await command({ tabId: tab }, "Page.startScreencast", AWAKE).catch(() => {
    state.on = false;
  });
}

async function rest(tab: number, state: Awake): Promise<void> {
  if (awake.get(tab) !== state || !state.on || state.agent) return;
  state.on = false;
  await command({ tabId: tab }, "Page.stopScreencast").catch(() => undefined);
}

// A tab's debugger session ended or was replaced, and its screencast with it.
function asleep(tab: number): void {
  clearTimeout(awake.get(tab)?.timer);
  awake.delete(tab);
}

// The ghost cursor shows each agent mouse action in an agent tab and fades after 5 s. It moves only after the agent's own Input.dispatchMouseEvent, never with the owner's
// mouse. A cursor the executor installed (ghostCursor.show) follows the mouse itself and is left
// alone, and ghostCursor.hide turns this one off until the next show.
const CURSOR = `((x, y, press) => { if (!document.documentElement || document.documentElement.hasAttribute("data-nddev-cursor-off")) return; let host = document.getElementById("nddev-ghost-cursor"); if (host && !host.__nddevMove) return; if (!host) { host = document.createElement("div"); host.id = "nddev-ghost-cursor"; host.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647"; const root = host.attachShadow({ mode: "closed" }); const dot = document.createElement("div"); dot.style.cssText = "position:fixed;left:0;top:0;width:18px;height:18px;margin:-9px 0 0 -9px;border-radius:50%;background:rgba(0,0,0,.55);border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,.4);opacity:0;transition:opacity .3s,transform .1s"; root.append(dot); document.documentElement.append(host); let idle; host.__nddevMove = (x, y, press) => { dot.style.left = x + "px"; dot.style.top = y + "px"; dot.style.opacity = "1"; if (press) { dot.style.transform = "scale(.7)"; setTimeout(() => { dot.style.transform = ""; }, 150); } clearTimeout(idle); idle = setTimeout(() => { dot.style.opacity = "0"; }, 5000); }; } host.__nddevMove(x, y, press); })`;

type HostRequest =
  | {
      type: "cdp";
      id: number;
      group: string;
      tab: number;
      session?: string;
      method: string;
      params?: object;
    }
  | { type: "open"; id: number; group: string; url: string }
  | { type: "close"; id: number; group: string; tab: number }
  | { type: "claim"; id: number; group: string; recovery?: string; device?: string }
  | { type: "ownership"; id: number; ownerReview?: boolean }
  | { type: "reclaim"; id: number; group: string; recovery: string }
  | {
      type: "release";
      id: number;
      group: string;
      close: boolean;
      recovery?: string;
      handoff?: boolean;
      terminate?: boolean;
    }
  | { type: "tabs"; id: number; tabs: number[] }
  | { type: "forget"; id: number; download: number }
  | { type: "reload"; id?: undefined; version: string }
  | { type: "browserUpdateReady"; id?: undefined; version: string }
  | ({ type: "recorded"; request: number } & OwnerRecording)
  | { type: "grouped"; request: number; status?: GroupStatus | null; error?: string }
  | { type: "incompatible"; id?: undefined; contract: number }
  | { type: "frame_error"; id?: undefined; error: string }
  | { type: "journaled"; id?: undefined; request: number; lines: string[] }
  | { type: "about"; id?: undefined; version: string; commit: string }
  | { type: "features"; id?: undefined; batches?: boolean };
// One part of a host message larger than Chrome passes from a host (see `connect`).
type Part = { type: "part"; index: number; count: number; data: string };
// Every request but `reload`, which the worker answers by reloading, not with a result, and the
// host's answer to the owner's recorder button.
type Answered = Exclude<
  HostRequest,
  | { type: "reload" }
  | { type: "browserUpdateReady" }
  | { type: "recorded" }
  | { type: "grouped" }
  | { type: "incompatible" }
  | { type: "frame_error" }
  | { type: "journaled" }
  | { type: "about" }
  | { type: "features" }
>;
// The recorder of the agent group that holds the owner's tab, as the popup shows it.

class Refusal extends Error {}

let port: chrome.runtime.Port | undefined;
let development = false;
let pendingUpdate: string | undefined;
let readyUpdate: string | undefined;
let nativeRequests = 0;
let enabled = false;
type ControlSnapshot = {
  block: ReturnType<typeof controlBlock>;
  enabled: boolean;
  consentRequired: boolean;
  managedPolicy: boolean;
};
let publishedControl: ControlSnapshot | undefined;
let observation: Observation = "off";
let privateSites: string[] = [];
let retry = 1000;
// Group key -> Chrome group id. Persisted for worker restarts in this browser session.
let groups = new Map<string, number>();
let managedGroups: Groups;

// One life of an agent group, from the host's claim to its release. Work that can attach a tab is
// admitted only while the life is open and stays counted until it settles, so a release closes the
// life before it awaits anything and then waits for that work before it detaches.
type Life = {
  group: string;
  recovery?: string;
  owner?: string;
  open: boolean;
  close: boolean;
  work: Set<Promise<unknown>>;
};
// One debugger session of this worker on an agent tab. It ends only on Chrome's own word: this
// worker's detach or close resolved, or Chrome reported the session or the tab gone.
type Attachment = {
  life: Life;
  ended: boolean;
  // The tab left its agent group; no agent command or release closes it from then on.
  revoked: boolean;
  // Attached, but not yet confirmed in its group; agents cannot use it until it is.
  pending: boolean;
  ending?: Promise<void> | undefined;
  // The tab's target, which a reattached session must still report.
  target?: string | undefined;
  // The execution context of this worker's isolated world in the tab's current document.
  world?: number | undefined;
  // Chrome's discarding preference before agent control; release restores it.
  discardable?: boolean | undefined;
};

// Group key -> its current life.
const lives = new Map<string, Life>();
// Attached agent tab -> its attachment.
const attached = new Map<number, Attachment>();
// One attach attempt per tab, bound to the life it attaches for; a tab moved out of that life's
// group meanwhile is marked, because no attachment exists yet that a revoke could mark.
type Attaching = { life: Life; moved: boolean; done: Promise<unknown> };
const attaching = new Map<number, Attaching>();
// What each attached tab's session needs restored after Chrome detached it on its own.
const restore = new Restore();
// A reattach in progress per tab; commands and releases of the tab wait for it.
const reattaching = new Map<number, Promise<boolean>>();
// Child sessions of restricted targets, detached as they appear; their events never reach agents.
const ignored = new Set<string>();

// Sends one command; every command gets a finite deadline.
async function command(
  target: chrome.debugger.DebuggerSession,
  method: string,
  params?: object,
): Promise<unknown> {
  const sent = chrome.debugger.sendCommand(target, method, params);
  const setup = SETUP.has(method);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      sent,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => {
            report("browser.cdp.setup_timeout", "timeout");
            reject(new Error(`${method} got no answer; the tab may be frozen`));
          },
          setup ? config.setupTimeoutMs : config.commandTimeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// A detach can outlive the renderer it waits on. A timeout means the session may still exist,
// so the attachment stays held instead of being reported ended.
async function detachTab(tab: number): Promise<"detached" | "failed" | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      chrome.debugger.detach({ tabId: tab }).then(
        () => "detached" as const,
        () => "failed" as const,
      ),
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), config.setupTimeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function managedValues(value: unknown): ManagedPolicy {
  if (typeof value !== "object" || value === null) return {};
  const input = value as Record<string, unknown>;
  const observation = OBSERVATIONS.find((profile) => profile === input.observation);
  return {
    ...(typeof input.enabled === "boolean" ? { enabled: input.enabled } : {}),
    ...(observation ? { observation } : {}),
    ...(input.enterpriseConsent === true ? { enterpriseConsent: true } : {}),
    ...(Number.isSafeInteger(input.consentRevision) && Number(input.consentRevision) >= 0
      ? { consentRevision: Number(input.consentRevision) }
      : {}),
  };
}

function managedConsent(policy: ManagedPolicy): boolean {
  return (
    policy.enterpriseConsent === true &&
    (policy.consentRevision ?? 0) >= (config?.consentRevision ?? 0)
  );
}

function applyManagedOverlay(): void {
  desiredEnabled = managedPolicy.enabled ?? localEnabled;
  desiredObservation = managedPolicy.observation ?? localObservation;
  consented = managedConsent(managedPolicy) || localConsented;
}

async function readPolicy(): Promise<void> {
  const local = await chrome.storage.local.get([ENABLED, OBSERVATION, PRIVATE, CONSENT]);
  const managed = await chrome.storage.managed?.get?.().catch(() => ({}));
  managedPolicy = managedValues(managed);
  localEnabled = local[ENABLED] !== false;
  localConsented = local[CONSENT] === config.consentRevision;
  localObservation =
    OBSERVATIONS.find((profile) => profile === local[OBSERVATION]) ?? config.initialObservation;
  privateSites = Array.isArray(local[PRIVATE])
    ? (local[PRIVATE] as unknown[]).filter((site): site is string => typeof site === "string")
    : [];
  applyManagedOverlay();
}

async function load(): Promise<void> {
  config = (await fetch(chrome.runtime.getURL("public-settings.json")).then((response) => {
    if (!response.ok) throw new Error("configuration_unavailable");
    return response.json();
  })) as FrontendConfig;
  badgeColors = (await fetch(chrome.runtime.getURL("design-values.json")).then((response) =>
    response.json(),
  )) as BadgeColors;
  const install = await chrome.management.getSelf().catch(() => undefined);
  development = install?.installType === "development";
  await readPolicy();
  const session = await chrome.storage.session.get(GROUPS);
  groups = new Map(Object.entries((session[GROUPS] ?? {}) as Record<string, number>));
  managedGroups = new Groups(
    config.lifecycle,
    groups,
    (project, identity) => {
      const life = lives.get(project);
      if (
        life &&
        (life.owner === identity || (!life.owner && managedGroups.live(project)?.id === identity))
      ) {
        life.open = false;
        life.close = true;
      }
      send({ type: "group_closed", group: project, identity });
    },
    () => report("browser.group.cleanup", "cleanup_failed"),
    chrome,
    (identity, event) => {
      if (observation === "full") {
        send({ type: "ownership_event", project: identity.project, group: identity.id, event });
      }
    },
  );
  await managedGroups.load();
  setTimeout(() => {
    void managedGroups
      .recover()
      .then(saveGroups)
      .catch(() => report("browser.group.cleanup", "cleanup_failed"));
  }, config.lifecycle.orphanGraceMs);
  setInterval(() => {
    void managedGroups
      .recover()
      .then(saveGroups)
      .catch(() => report("browser.group.cleanup", "cleanup_failed"));
  }, config.lifecycle.orphanGraceMs);
  await badge();
}

function saveGroups(): Promise<void> {
  return chrome.storage.session.set({ [GROUPS]: Object.fromEntries(groups) });
}

// The contract of a connected host that refused this worker's, which the popup explains.
let hostContract: number | undefined;
const CONTRACT = 2;

// The icon tells the owner the state at a glance: the number of agent tabs, OFF, a host that is
// not running, or one that does not match.
async function badge(): Promise<void> {
  const tabs = [...attached.keys()].filter(usable).length;
  const colors = badgeColors;
  if (!colors) {
    await chrome.action.setBadgeText({ text: "!" });
    return;
  }
  const [text, color] =
    hostContract !== undefined || (hostBuild !== undefined && !hostReady)
      ? ["!", colors.error]
      : !desiredEnabled || !consented
        ? ["OFF", colors.neutral]
        : !enabled
          ? ["…", colors.warning]
          : managedGroups?.pressured()
            ? ["!", colors.warning]
            : [tabs > 0 ? String(tabs) : "", colors.accent];
  await chrome.action.setBadgeBackgroundColor({ color }).catch(() => undefined);
  await chrome.action.setBadgeText({ text });
}

// Batch adjacent CDP events without delaying command replies or exceeding the wire bounds.
const encoder = new TextEncoder();
const batchEnvelopeBytes = JSON.stringify({ type: "events", events: [] }).length;
const inlineRequestBodyBytes = 256 * 1024;

type CdpEvent = {
  type: "event";
  tab: number;
  method: string;
  params?: unknown;
  session?: string | undefined;
};

let batches = false;
let batch: CdpEvent[] = [];
let batchBytes = 0;
let batchTimer: ReturnType<typeof setTimeout> | undefined;

function wireSize(message: object): number {
  try {
    const json = JSON.stringify(message);
    // UTF-8 cannot occupy fewer bytes than the UTF-16 units of the serialized JSON.
    if (json === undefined) return Infinity;
    return json.length > config.extensionMessageBytes
      ? json.length
      : encoder.encode(json).byteLength;
  } catch {
    return Infinity;
  }
}

function post(message: object, bytes?: number): boolean {
  if (!port) return true;
  if ((bytes ?? wireSize(message)) > config.extensionMessageBytes) return false;
  port.postMessage(message);
  return true;
}

function flush(): void {
  clearTimeout(batchTimer);
  batchTimer = undefined;
  if (batch.length === 0) return;
  const events = batch;
  const bytes = batchBytes;
  batch = [];
  batchBytes = 0;
  const first = events[0];
  // The size of the envelope also bounds the single-event spelling.
  post(events.length === 1 && first ? first : { type: "events", events }, bytes);
}

function inlineBodyFits(postData: unknown, entries: unknown): boolean {
  let remaining = inlineRequestBodyBytes;
  const fits = (text: unknown) => {
    if (typeof text !== "string") return true;
    if (text.length > remaining) return false;
    remaining -= encoder.encode(text).byteLength;
    return remaining >= 0;
  };
  if (!fits(postData)) return false;
  if (!Array.isArray(entries)) return true;
  for (const entry of entries as { bytes?: unknown }[]) {
    // Each entry also occupies space for its object and array punctuation.
    remaining -= 16;
    if (remaining < 0 || !fits(entry?.bytes)) return false;
  }
  return true;
}

function omitLargeInlineBody(event: CdpEvent): CdpEvent {
  if (event.method !== "Network.requestWillBeSent" && event.method !== "Fetch.requestPaused")
    return event;
  const params = event.params as { request?: Record<string, unknown> } | undefined;
  const request = params?.request;
  if (!request) return event;
  const { postData, postDataEntries, ...metadata } = request;
  if (inlineBodyFits(postData, postDataEntries)) return event;
  return { ...event, params: { ...params, request: { ...metadata, hasPostData: true } } };
}

function forward(event: CdpEvent): void {
  const bounded = omitLargeInlineBody(event);
  const bytes = wireSize(bounded);
  if (bytes > config.extensionMessageBytes) {
    if (observation === "full")
      send({
        type: "event_omitted",
        method: event.method,
        tab: event.tab,
        sizeClass: "over_native_limit",
        omitted: "too_large",
      });
    return;
  }
  if (!batches || batchEnvelopeBytes + bytes > config.batchBytes) {
    flush();
    post(bounded, bytes);
    return;
  }
  if (batch.length > 0 && batchBytes + 1 + bytes > config.batchBytes) flush();
  batchBytes += (batch.length === 0 ? batchEnvelopeBytes : 1) + bytes;
  batch.push(bounded);
  if (batch.length >= config.batchEvents || batchBytes >= config.batchBytes) flush();
  else batchTimer ??= setTimeout(flush, 0);
}

function send(message: object): boolean {
  flush();
  return post(message);
}

type Reported =
  | "browser.target.reattached"
  | "browser.target.restricted"
  | "browser.target.foreign_frames_removed"
  | "browser.cdp.setup_timeout"
  | "browser.group.cleanup";
type ReportedError =
  | "attach_failed"
  | "target_changed"
  | "reattach_limit"
  | "timeout"
  | "cleanup_failed"
  | "setup_failed";

// One event about this worker's own Chrome work for the host's telemetry: a fixed name, an
// outcome and a fixed error type, never anything of a page.
function report(event: Reported, error?: ReportedError, method?: string): void {
  const outcome = error === undefined ? "ok" : error === "timeout" ? "error" : "rejected";
  send({
    type: "telemetry",
    event,
    outcome,
    ...(error === undefined ? {} : { error }),
    ...(method === undefined ? {} : { method }),
  });
}

// The parts of one larger message arrive back to back; together they are at most this long.

const RECONNECT_ALARM = "nddev-reconnect";
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleReconnect(): void {
  clearTimeout(reconnectTimer);
  if (retry < 30_000) {
    reconnectTimer = setTimeout(connect, retry);
    return;
  }
  // MV3 service workers cannot keep a long timer alive. The durable alarm survives suspension.
  void chrome.alarms?.create(RECONNECT_ALARM, { delayInMinutes: retry / 60_000 });
}

chrome.alarms?.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM && !port) connect();
});

function connect(): void {
  if (port) return;
  clearTimeout(reconnectTimer);
  void chrome.alarms?.clear(RECONNECT_ALARM);
  const next = chrome.runtime.connectNative(HOST);
  port = next;
  // The message being joined on this connection: its parts so far and their length.
  let joining: { count: number; data: string[]; length: number } | undefined;
  const join = (part: Part): HostRequest | undefined => {
    if (part.index === 0) joining = { count: part.count, data: [], length: 0 };
    const whole = joining;
    if (!whole || part.count !== whole.count || part.index !== whole.data.length) {
      // A part out of order belongs to no message this worker can read.
      joining = undefined;
      return undefined;
    }
    whole.data.push(part.data);
    whole.length += part.data.length;
    if (whole.length > config.partsBytes) {
      joining = undefined;
      return undefined;
    }
    if (whole.data.length < whole.count) return undefined;
    joining = undefined;
    try {
      return JSON.parse(whole.data.join("")) as HostRequest;
    } catch {
      return undefined;
    }
  };
  next.onMessage.addListener((received: HostRequest | Part) => {
    if (port !== next) return;
    const message = received.type === "part" ? join(received) : received;
    if (!message) return;
    if (message.type === "reload") void reloadFor(message.version, next);
    else if (message.type === "browserUpdateReady") {
      if (!development && message.version === pendingUpdate) {
        readyUpdate = message.version;
        reloadWhenIdle();
      }
    } else if (message.type === "recorded") recorded.get(message.request)?.(message);
    else if (message.type === "grouped") grouped.get(message.request)?.(message);
    else if (message.type === "journaled") journaled.get(message.request)?.(message.lines);
    else if (message.type === "about") {
      hostBuild = { version: message.version, commit: message.commit };
      hostReady = compatibleHost(message.version);
      if (hostReady) retry = 1000;
      void applyPolicy();
      void aboutReply?.();
    } else if (message.type === "features") {
      batches = message.batches === true;
      retry = 1000;
    } else if (message.type === "frame_error") {
      // The host already rejected the oversized frame with its own fixed diagnostic.
    } else if (message.type === "incompatible") {
      // The host speaks another contract: nothing an agent asks can work until one is updated.
      hostContract = message.contract;
      hostReady = false;
      void applyPolicy();
    } else if (readyUpdate) {
      send({ type: "result", id: message.id, error: { code: "extension_unavailable" } });
    } else {
      nativeRequests++;
      void handle(message, next).finally(() => {
        nativeRequests--;
        reloadWhenIdle();
      });
    }
  });
  next.onDisconnect.addListener(() => {
    if (port !== next) return;
    void aboutReply?.();
    // The host owned every session; without it no agent may keep control.
    port = undefined;
    readyUpdate = undefined;
    reloading = undefined;
    batches = false;
    batch = [];
    batchBytes = 0;
    hostContract = undefined;
    hostBuild = undefined;
    hostReady = false;
    policyGeneration++;
    enabled = false;
    observation = "off";
    for (const life of lives.values()) managedGroups.orphan(life.owner);
    scheduleReconnect();
    void detachAll()
      .then(badge)
      .catch(() => report("browser.group.cleanup", "cleanup_failed"));
    retry = Math.min(retry * 2, 60_000);
  });
  const initialControl = controlSnapshot();
  publishedControl = initialControl;
  send({
    type: "hello",
    protocol: PROTOCOL,
    version: chrome.runtime.getManifest().version,
    // The host admits only this contract: every cdp and close request names its group.
    contract: CONTRACT,
    userAgent: navigator.userAgent,
    enabled: initialControl.enabled,
    controlBlock: initialControl.block,
    consentRequired: initialControl.consentRequired,
    managedPolicy: initialControl.managedPolicy,
    // The host takes agent downloads' files from this worker (see `downloads` below).
    downloads: chrome.downloads !== undefined,
    // The host may send a message larger than Chrome passes in parts this worker joins.
    parts: true,
    terminalGroups: true,
    durableOwnership: true,
    fixedFolderReload: development,
    observation,
    private: privateSites,
  });
  send({ type: "about" });
  announceUpdate();
  void badge();
}

function reloadWhenIdle(): void {
  if (!port || !readyUpdate || readyUpdate !== pendingUpdate || nativeRequests !== 0) return;
  pendingUpdate = undefined;
  chrome.runtime.reload();
}

function announceUpdate(): void {
  if (!development && pendingUpdate) {
    send({ type: "browserUpdatePending", version: pendingUpdate });
  }
}

// Check the actual unpacked files. A receipt written before reload can outlive
// its connection and suppress a reload the replacement connection still needs.
async function reloadFor(version: string, connection: chrome.runtime.Port): Promise<void> {
  if (port !== connection || reloading === connection) return;
  if (!development) {
    send({ type: "reloadSkipped", version });
    return;
  }
  reloading = connection;
  try {
    const response = await fetch(chrome.runtime.getURL("manifest.json"), { cache: "no-store" });
    const manifest: { version?: unknown } = await response.json();
    if (
      port === connection &&
      response.ok &&
      manifest.version === version &&
      chrome.runtime.getManifest().version !== version
    ) {
      // A rollback may load an older worker that still reads this key.
      await chrome.storage.local.remove(LEGACY_RELOAD_RECEIPT);
      if (port === connection) {
        chrome.runtime.reload();
        return;
      }
    }
  } catch {
    // Release the host's admission gate when this connection is staying up.
  }
  if (port === connection) {
    reloading = undefined;
    send({ type: "reloadSkipped", version });
  }
}

async function handle(message: Answered, connection: chrome.runtime.Port): Promise<void> {
  // Request IDs belong to one native connection, including replies after browser work settles.
  const answer = (reply: object) => port !== connection || send(reply);
  try {
    if (answer({ type: "result", id: message.id, result: await dispatch(message) })) return;
  } catch (error) {
    const refusal = error instanceof Refusal;
    if (
      answer({
        type: "result",
        id: message.id,
        error: {
          code: refusal ? error.message : "cdp_error",
          message: refusal ? error.message : String((error as Error).message ?? error),
        },
      })
    )
      return;
  }
  answer({
    type: "result",
    id: message.id,
    error: { code: "capacity", message: "Native result exceeds the size limit" },
  });
}

// The attachment through which an agent may still act on a tab.
// Agent downloads. Chrome refuses an extension's `Page.setDownloadBehavior`, so an agent tab's
// download is saved in the browser's own folder, and the downloads API names that file. A
// download is the agent's when its verified tab announced its URL to CDP within `BIND_MS`.
// The finished file goes to the host, which keeps a copy in
// the session and then asks for the browser's copy to go. Every other download is the owner's
// and is never touched.
const BIND_MS = 10_000;
const CANDIDATES = 64;
type Candidate = { group: string; tab: number; url: string; at: number; name?: string };
type AgentDownload = {
  group: string;
  tab: number;
  urls: string[];
  // The name the site suggested; the browser may have saved the file under another one.
  name?: string;
  steps: Promise<void>;
};
const announced: Candidate[] = [];
// A download not yet matched remembers that it ended: a small file can be complete before its
// agent tab's CDP event reaches this worker on a loaded machine.
const unmatched = new Map<number, { urls: string[]; at: number; ended?: boolean }>();
const agentDownloads = new Map<number, AgentDownload>();

function note(list: Candidate[], candidate: Candidate): void {
  const now = Date.now();
  while (list.length > 0 && (now - (list[0]?.at ?? 0) > BIND_MS || list.length >= CANDIDATES)) {
    list.shift();
  }
  list.push(candidate);
}

function claim(list: Candidate[], urls: string[]): Candidate | undefined {
  const now = Date.now();
  const index = list.findIndex((each) => now - each.at <= BIND_MS && urls.includes(each.url));
  return index < 0 ? undefined : list.splice(index, 1)[0];
}

function announce(tab: number, fields: Record<string, unknown>): void {
  const group = attached.get(tab)?.life.group;
  const url = String(fields.url ?? "");
  const name = typeof fields.suggestedFilename === "string" ? fields.suggestedFilename : undefined;
  if (!group || !url) return;
  const waiting = [...unmatched].find(([, item]) => item.urls.includes(url));
  if (waiting) {
    const [id, item] = waiting;
    unmatched.delete(id);
    const download: AgentDownload = {
      group,
      tab,
      urls: item.urls,
      ...(name ? { name } : {}),
      steps: Promise.resolve(),
    };
    agentDownloads.set(id, download);
    // Its end was reported while it was nobody's yet.
    if (item.ended) step(download, () => finish(id, download));
  } else {
    note(announced, { group, tab, url, at: Date.now(), ...(name ? { name } : {}) });
  }
}

function urlsOf(item: chrome.downloads.DownloadItem): string[] {
  return [...new Set([item.url, item.finalUrl])].filter((url): url is string => Boolean(url));
}

async function finish(id: number, download: AgentDownload): Promise<void> {
  agentDownloads.delete(id);
  const [item] = await chrome.downloads.search({ id }).catch(() => []);
  if (!item) return;
  const complete = item.state === "complete";
  send({
    type: "download",
    group: download.group,
    id,
    urls: download.urls,
    ...(download.name ? { name: download.name } : {}),
    state: complete ? "complete" : "interrupted",
    ...(complete ? { path: item.filename } : { error: item.error ?? "interrupted" }),
  });
}

// The host kept the file: the browser's copy and its entry in the download list go.
async function forget(id: number): Promise<object> {
  await chrome.downloads.removeFile(id).catch(() => undefined);
  await chrome.downloads.erase({ id }).catch(() => undefined);
  return {};
}

chrome.downloads?.onCreated.addListener((item) => {
  const urls = urlsOf(item);
  const now = Date.now();
  for (const [id, waiting] of unmatched) if (now - waiting.at > BIND_MS) unmatched.delete(id);
  const direct = claim(announced, urls);
  if (direct) {
    agentDownloads.set(item.id, {
      group: direct.group,
      tab: direct.tab,
      urls,
      ...(direct.name ? { name: direct.name } : {}),
      steps: Promise.resolve(),
    });
    return;
  }
  if (unmatched.size < CANDIDATES) unmatched.set(item.id, { urls, at: now });
});

function step(download: AgentDownload, next: () => Promise<void>): void {
  download.steps = download.steps.then(next).catch(() => undefined);
}

chrome.downloads?.onChanged.addListener((delta) => {
  const state = delta.state?.current;
  const ended = state === "complete" || state === "interrupted";
  const download = agentDownloads.get(delta.id);
  if (!download) {
    const waiting = unmatched.get(delta.id);
    if (waiting && ended) waiting.ended = true;
    return;
  }
  if (ended) step(download, () => finish(delta.id, download));
});

function usable(tab: number): Attachment | undefined {
  const attachment = attached.get(tab);
  return attachment &&
    !attachment.revoked &&
    !attachment.pending &&
    attachment.life.open &&
    managedGroups.owns(attachment.life.owner, tab)
    ? attachment
    : undefined;
}

// Counts work for a life until it settles. Callers check that the life is open in the same
// synchronous turn, so a release that closes it cannot miss the work.
function admitted<T>(life: Life, work: Promise<T>): Promise<T> {
  life.work.add(work);
  const settled = () => life.work.delete(work);
  work.then(settled, settled);
  return work;
}

async function drained(life: Life): Promise<void> {
  while (life.work.size > 0) await Promise.allSettled([...life.work]);
}

// The lives of a group that still hold attachments, in addition to its current one.
function holding(group: string): Set<Life> {
  return new Set(
    [...attached.values()].map(({ life }) => life).filter((life) => life.group === group),
  );
}

async function dispatch(message: Answered): Promise<unknown> {
  // Releasing stays possible while the owner's switch is off, so the host can finish closing, and
  // so does removing the browser's copy of an agent download the host already kept.
  if (
    !enabled &&
    message.type !== "release" &&
    message.type !== "forget" &&
    message.type !== "ownership"
  ) {
    throw new Refusal(controlBlock());
  }
  switch (message.type) {
    case "ownership":
      return managedGroups.inventory(message.ownerReview);
    case "reclaim":
      await managedGroups.reclaim(message.group, message.recovery).catch((error: unknown) => {
        throw new Refusal(
          error instanceof CleanupUnconfirmed ? "cleanup_unconfirmed" : "target_closed",
        );
      });
      await saveGroups();
      return { recovery: message.recovery };
    case "cdp": {
      // The command belongs to exactly the attachment it found: after every wait and right before
      // every command or record, that attachment must still hold the tab. A later life's
      // attachment of the same tab never receives an earlier command, nor its recorded setup.
      const held = usable(message.tab);
      // A request of another group, or one without its group, never acts on this attachment.
      if (!held || held.life.group !== message.group) throw new Refusal("target_closed");
      const still = (): void => {
        if (usable(message.tab) !== held) throw new Refusal("target_closed");
      };
      const parameters = message.params as { targetId?: string } | undefined;
      if (
        (message.method.startsWith("Target.") &&
          !["Target.getTargetInfo", "Target.setAutoAttach"].includes(message.method)) ||
        ((message.method === "Target.getTargetInfo" ||
          message.method === "Browser.getWindowForTarget") &&
          parameters?.targetId !== undefined) ||
        (message.method.startsWith("Browser.") && message.method !== "Browser.getWindowForTarget")
      )
        throw new Refusal("invalid_request");
      const params =
        message.method === "Target.setAutoAttach"
          ? {
              ...message.params,
              filter: [{ type: "iframe" }, { type: "worker" }, { exclude: true }],
            }
          : message.params;
      const current = await chrome.tabs.get(message.tab).catch(() => undefined);
      if (!current || !inLife(message.tab, held.life, current)) throw new Refusal("target_closed");
      still();
      if (message.method === "NDDev.notifyOwner") return notifyOwner(message.tab, message.params);
      if (message.method === "NDDev.clearOwner") return clearOwner(message.tab);
      await reattaching.get(message.tab);
      still();
      if (!message.session) {
        // An agent's own screencast replaces the worker's; any other command wakes the tab.
        if (message.method === "Page.startScreencast") {
          // The worker's screencast ends first, so the agent's starts afresh and gets its first
          // frame at once, as without the worker.
          const state = awakeOf(message.tab);
          state.agent = true;
          if (state.on) {
            state.on = false;
            await command({ tabId: message.tab }, "Page.stopScreencast").catch(() => undefined);
            still();
          }
        } else {
          await wake(message.tab);
          still();
        }
      }
      const target: chrome.debugger.DebuggerSession = { tabId: message.tab };
      if (message.session) target.sessionId = message.session;
      if (message.method === "Runtime.enable") {
        // Chrome reports execution contexts only when Runtime goes from disabled to enabled. A
        // later client of the tab, such as a replacement executor or a raw CDP session, would
        // otherwise never learn them, and its evaluations would wait forever.
        await command(target, "Runtime.disable").catch(() => undefined);
        still();
      }
      if (message.session) {
        const result = (await command(target, message.method, params)) ?? {};
        still();
        return result;
      }
      if (message.method === "Page.captureScreenshot") {
        const frame = await chrome.webNavigation
          .getFrame({ tabId: message.tab, frameId: 0 })
          .catch(() => undefined);
        still();
        // The extension stylesheet is outside the document's inline-style policy. Pin removal
        // to this exact document, and give concurrent captures separate removable leases.
        const hide = frame?.documentId
          ? {
              target: { tabId: message.tab, documentIds: [frame.documentId] },
              css: `${SHOT_CSS}\n/* capture ${crypto.randomUUID()} */`,
              origin: "USER" as const,
            }
          : undefined;
        try {
          if (hide) await chrome.scripting.insertCSS(hide).catch(() => undefined);
          still();
          const result = (await command(target, message.method, message.params)) ?? {};
          still();
          return result;
        } finally {
          if (hide) await chrome.scripting.removeCSS(hide).catch(() => undefined);
        }
      }
      // Setup that would outgrow what a reattach can restore is refused before Chrome sees it; the
      // room is held from here until the answer, so concurrent setup shares the bounds.
      const release = restore.reserve(message.tab, message.method, params);
      if (!release) throw new Refusal("capacity");
      try {
        const chromeParams = restore.chromeParams(message.tab, message.method, params);
        const result = (await command(target, message.method, chromeParams)) ?? {};
        still();
        if (message.method === "Input.dispatchMouseEvent") point(message.tab, message.params);
        if (message.method === "Page.stopScreencast" && !message.session) {
          // The agent's screencast ended, and with it the worker's; the next command wakes it.
          const state = awakeOf(message.tab);
          state.agent = false;
          state.on = false;
        }
        return restore.record(message.tab, message.method, params, result);
      } finally {
        release();
      }
    }
    case "open": {
      const life = lives.get(message.group);
      if (!life?.open) throw new Refusal("target_closed");
      return admitted(life, opened(life, message.url));
    }
    case "close": {
      const held = usable(message.tab);
      if (
        !held ||
        held.life.group !== message.group ||
        !managedGroups.owns(held.life.owner, message.tab)
      )
        throw new Refusal("target_closed");
      const current = await chrome.tabs.get(message.tab).catch(() => undefined);
      if (
        !current ||
        usable(message.tab) !== held ||
        groupKey(current.groupId) !== message.group ||
        !managedGroups.owns(held.life.owner, message.tab) ||
        managedGroups.isOwnerPage(current.pendingUrl ?? current.url)
      )
        throw new Refusal("target_closed");
      await chrome.tabs.remove(message.tab);
      return {};
    }
    case "claim": {
      // A claim continues an open life or starts the next one; nothing else starts a life. The
      // next life starts only once every earlier life of the group settled its work and ended
      // every attachment. One still owned, after a release that failed or is still running,
      // refuses the claim; it is never taken over.
      let life = lives.get(message.group);
      if (!life?.open) {
        const earlier = holding(message.group);
        if (life) earlier.add(life);
        for (const previous of earlier) await drained(previous);
        await Promise.allSettled(
          [...attached.values()]
            .filter((held) => earlier.has(held.life))
            .flatMap((held) => (held.ending ? [held.ending] : [])),
        );
        if ([...attached.values()].some((held) => earlier.has(held.life))) {
          throw new Refusal("busy");
        }
        // A concurrent claim may have started the next life meanwhile.
        const current = lives.get(message.group);
        life = current?.open
          ? current
          : {
              group: message.group,
              ...(message.recovery === undefined ? {} : { recovery: message.recovery }),
              open: true,
              close: false,
              work: new Set(),
            };
        lives.set(message.group, life);
      }
      if (life.recovery !== message.recovery) throw new Refusal("busy");
      await admitted(life, managedGroups.ensure(message.group, message.recovery, message.device));
      const owner = managedGroups.live(message.group)?.id;
      if (!life.open) {
        if (owner) await managedGroups.closeId(owner, true);
        throw new Refusal("target_closed");
      }
      if (owner) life.owner = owner;
      const tabs = await owned(life);
      const result = [];
      for (const tab of tabs) {
        if (tab.id === undefined) continue;
        // A tab that closed or left the group during the claim is not part of it.
        const target = await attach(tab.id, life).catch((error) => {
          if (life.open && error instanceof Refusal && error.message === "target_closed") return;
          throw error;
        });
        if (target !== undefined) result.push({ tab: tab.id, target });
      }
      return { tabs: result, owner };
    }
    case "release": {
      // The life closes before anything is awaited, so no later work of it can attach a tab. The
      // group is released once its admitted work settled and every tab it attached is confirmed
      // out of this worker's control. A tab that is not stays owned and fails the release, so the
      // host keeps closing. A tab the owner took back is detached, never closed.
      // The lives to end are fixed here: the current one and any earlier one still holding a tab.
      // A life a later claim starts is not among them.
      const recovery = message.close ? message.recovery : undefined;
      const ending = holding(message.group);
      for (const old of ending) {
        if (recovery !== undefined && old.recovery !== recovery) ending.delete(old);
      }
      const current = lives.get(message.group);
      const life = recovery === undefined || current?.recovery === recovery ? current : undefined;
      if (life) {
        life.open = false;
        life.close = message.close;
        ending.add(life);
      }
      const closeGroup = async () => {
        if (recovery !== undefined) {
          await managedGroups.closeGeneration(message.group, recovery).catch(() => {
            throw new Refusal("cleanup_unconfirmed");
          });
        } else if (life?.owner) {
          await managedGroups.closeLife(life.owner, message.close);
        }
      };
      if (message.terminate) {
        if (!message.close) throw new Refusal("invalid_request");
        await closeGroup();
        for (const [tab, attachment] of [...attached]) {
          if (ending.has(attachment.life)) await relinquish(tab, attachment, !attachment.revoked);
        }
      }
      for (const old of ending) await drained(old);
      const failures: unknown[] = [];
      for (const [tab, attachment] of [...attached]) {
        if (!ending.has(attachment.life)) continue;
        const close = message.close && !attachment.revoked;
        await relinquish(tab, attachment, close).catch((error) => failures.push(error));
      }
      if (failures.length > 0) throw failures[0];
      if (message.close || message.handoff) {
        if (!message.terminate) await closeGroup();
        await saveGroups();
      }
      return {
        released: true,
        ...(message.terminate ? { terminated: true } : {}),
        ...(recovery === undefined ? {} : { recovery }),
      };
    }
    case "tabs": {
      const result = [];
      for (const id of message.tabs) {
        const held = usable(id);
        if (!held) continue;
        const tab = await chrome.tabs.get(id).catch(() => undefined);
        if (!tab || !inLife(id, held.life, tab) || usable(id) !== held) continue;
        // The current main-frame loader identifies the document agents see now.
        const tree = (await command({ tabId: id }, "Page.getFrameTree").catch(() => undefined)) as
          | { frameTree?: { frame?: { loaderId?: string } } }
          | undefined;
        if (usable(id) !== held) continue;
        const document = tree?.frameTree?.frame?.loaderId;
        result.push({ tab: id, url: tab.url ?? "", title: tab.title ?? "", document });
      }
      return { tabs: result };
    }
    case "forget":
      return forget(message.download);
  }
}

function inLife(id: number, life: Life, tab: chrome.tabs.Tab): boolean {
  return (
    managedGroups.owns(life.owner, id) &&
    groups.get(life.group) === tab.groupId &&
    !managedGroups.isAnchor(id) &&
    !managedGroups.isOwnerPage(tab.pendingUrl ?? tab.url)
  );
}

async function owned(life: Life): Promise<chrome.tabs.Tab[]> {
  const id = groups.get(life.group);
  if (id === undefined) return [];
  const exists = await chrome.tabGroups.get(id).catch(() => undefined);
  if (!exists) {
    if (groups.get(life.group) === id) groups.delete(life.group);
    await saveGroups();
    return [];
  }
  return (await chrome.tabs.query({ groupId: id })).filter(
    (tab) => tab.id !== undefined && inLife(tab.id, life, tab),
  );
}

// An agent tab the host asked for. A tab created for a life that ended meanwhile is closed again
// when that life's release closes its tabs.
async function opened(life: Life, url: string): Promise<unknown> {
  if (managedGroups.isOwnerPage(url)) throw new Refusal("invalid_request");
  const owner = life.owner;
  if (!owner) throw new Refusal("target_closed");
  // A tab of an agent area that exists opens in that area's window, so it never shows up in the
  // window the owner works in on its way there.
  const area = await managedGroups.area(owner);
  if (!life.open || !area) throw new Refusal("target_closed");
  let unreserve: () => void;
  try {
    unreserve = managedGroups.reserveTab(owner);
  } catch {
    throw new Refusal("capacity");
  }
  try {
    const tab = await chrome.tabs.create({ url, active: false, windowId: area.windowId });
    if (tab.id === undefined) throw new Refusal("target_closed");
    const id = tab.id;
    if (!life.open) throw new Refusal("target_closed");
    unreserve();
    await managedGroups.remember(owner, id).catch(() => {
      throw new Refusal("capacity");
    });
    const currentArea = await managedGroups.area(owner);
    const current = await chrome.tabs.get(id).catch(() => undefined);
    if (
      !life.open ||
      currentArea?.id !== area.id ||
      !current ||
      current.windowId !== area.windowId ||
      current.groupId >= 0 ||
      !managedGroups.owns(owner, id) ||
      managedGroups.isOwnerPage(current.pendingUrl ?? current.url)
    )
      throw new Refusal("target_closed");
    await chrome.tabs.group({ tabIds: [id], groupId: area.id });
    return { tab: id, target: await attach(id, life) };
  } finally {
    unreserve();
  }
}

function attach(tab: number, life: Life): Promise<unknown> {
  if (!life.open || !managedGroups.owns(life.owner, tab))
    return Promise.reject(new Refusal("target_closed"));
  const current = attaching.get(tab);
  if (current) return current.life === life ? current.done : Promise.reject(new Refusal("busy"));
  const attempt: Attaching = { life, moved: false, done: Promise.resolve() };
  attempt.done = admitted(
    life,
    (async () => {
      let attachment = attached.get(tab);
      // A tab another life still holds stays with that life until its release ends it.
      if (attachment && attachment.life !== life) throw new Refusal("busy");
      if (!attachment) {
        await removeForeignFrames(tab, life);
        // Frame cleanup admits nothing. The attach itself needs exactly this life, still its
        // group's open life, and a tab that did not move and is in that group now.
        const before = await chrome.tabs.get(tab).catch(() => undefined);
        if (
          !life.open ||
          lives.get(life.group) !== life ||
          attempt.moved ||
          !before ||
          !inLife(tab, life, before)
        )
          throw new Refusal("target_closed");
        await chrome.debugger.attach({ tabId: tab }, PROTOCOL);
        // The session exists from here on, so it is recorded before anything else is awaited:
        // Chrome's report of its end then finds it, and a release of this life waits for this
        // work and detaches it.
        attachment = { life, ended: false, revoked: attempt.moved, pending: true };
        attached.set(tab, attachment);
        const now = await chrome.tabs.get(tab).catch(() => undefined);
        if (attachment.ended) throw new Refusal("target_closed");
        if (attempt.moved || !now || !inLife(tab, life, now)) {
          // The owner moved the tab during the attach: it was never usable, and the session ends.
          attachment.revoked = true;
          void relinquish(tab, attachment, false).catch(() => undefined);
          throw new Refusal("target_closed");
        }
        attachment.pending = false;
        attachment.discardable = now.autoDiscardable;
        void badge();
        restore.startSession(tab);
        await chrome.tabs.update(tab, { autoDiscardable: false }).catch(() => undefined);
        await remember(tab, () => usable(tab) === attachment);
      }
      if (usable(tab) !== attachment || lives.get(life.group) !== life)
        throw new Refusal("target_closed");
      const info = (await command({ tabId: tab }, "Target.getTargetInfo")) as {
        targetInfo: { targetId?: string };
      };
      // A claim or an open reports only the attachment it holds now: the same record, of the
      // group's current open life, neither moved out nor still unconfirmed.
      if (usable(tab) !== attachment || lives.get(life.group) !== life)
        throw new Refusal("target_closed");
      attachment.target = info.targetInfo.targetId;
      return info.targetInfo;
    })(),
  ).finally(() => {
    if (attaching.get(tab) === attempt) attaching.delete(tab);
  });
  attaching.set(tab, attempt);
  return attempt.done;
}

// Ends this worker's control of one attachment by closing its tab or detaching from it. Only a
// resolved close or detach, or Chrome's own report that this session or tab ended, removes the
// attachment; otherwise it stays owned and the original failure stands.
function relinquish(tab: number, attachment: Attachment, close: boolean): Promise<void> {
  if (attachment.ended) return Promise.resolve();
  // A record that no longer holds its tab never acts, so it cannot end a later attachment.
  if (attached.get(tab) !== attachment) return Promise.reject(new Refusal("target_closed"));
  attachment.ending ??= (async () => {
    try {
      // A reattach in progress ends first, so the session it may create is the one detached.
      await reattaching.get(tab);
      // What held during the wait is decided again: an attachment that ended or no longer holds
      // its tab never acts, and a tab the owner took back meanwhile is detached, never closed.
      if (attachment.ended) return;
      if (attached.get(tab) !== attachment) throw new Refusal("target_closed");
      if (!close)
        await chrome.tabs
          .update(tab, { autoDiscardable: attachment.discardable ?? true })
          .catch(() => undefined);
      if (close && !attachment.revoked && managedGroups.owns(attachment.life.owner, tab)) {
        const current = await chrome.tabs.get(tab).catch(() => undefined);
        if (
          current &&
          !attachment.revoked &&
          managedGroups.owns(attachment.life.owner, tab) &&
          groupKey(current.groupId) === attachment.life.group &&
          !managedGroups.isOwnerPage(current.pendingUrl ?? current.url)
        )
          await chrome.tabs.remove(tab);
        else {
          const detached = await detachTab(tab);
          if (detached === "timeout") throw new Refusal("timeout");
          if (detached === "failed") throw new Error("detach_failed");
        }
      } else {
        const detached = await detachTab(tab);
        if (detached === "timeout") throw new Refusal("timeout");
        if (detached === "failed") throw new Error("detach_failed");
      }
    } catch (error) {
      if (!attachment.ended) throw error;
    }
    ended(tab, attachment);
  })().finally(() => {
    attachment.ending = undefined;
  });
  return attachment.ending;
}

// Records the end of exactly this attachment, never of a later one on the same tab.
function ended(tab: number, attachment: Attachment): void {
  attachment.ended = true;
  if (attached.get(tab) !== attachment) return;
  attached.delete(tab);
  asleep(tab);
  void badge();
  restore.endSession(tab);
  // No agent holds the tab any more, so nobody would clear its check or act on it.
  void chrome.notifications.clear(`${OWNER}${tab}`).catch(() => undefined);
}

// Removes other extensions' frames from an agent tab before a debugger session starts on it:
// Chrome refuses to attach to a tab that holds one, and detaches from a tab when one navigates.
// Per ADR 0015 only the current agent life's own tab is touched, and only those frame elements:
// the life must still be its group's open life, the tab must be in that group now, and a
// reattach must still hold the tab's attachment. A stale continuation touches nothing.
async function removeForeignFrames(
  tab: number,
  life: Life,
  attachment?: Attachment,
): Promise<void> {
  const current = await chrome.tabs.get(tab).catch(() => undefined);
  const authorized = () =>
    current !== undefined &&
    life.open &&
    lives.get(life.group) === life &&
    inLife(tab, life, current) &&
    (attachment === undefined || (attached.get(tab) === attachment && !attachment.revoked));
  // Best effort: a page that refuses scripts still gets its attach attempt.
  await Promise.resolve()
    .then(() => {
      if (!authorized()) return [];
      return chrome.scripting.executeScript({
        target: { tabId: tab, allFrames: true },
        func: (own: string) => {
          let removed = 0;
          let walked = 0;
          const remove = (root: Document | ShadowRoot): void => {
            if (walked >= 5000 || removed >= 64) return;
            for (const frame of root.querySelectorAll("iframe")) {
              const source = frame.src || frame.getAttribute("src") || "";
              if (
                source.startsWith("chrome-extension://") &&
                !source.startsWith(`chrome-extension://${own}/`)
              ) {
                frame.remove();
                removed++;
                if (removed >= 64) return;
              }
            }
            for (const element of root.querySelectorAll("*")) {
              if (++walked >= 5000 || removed >= 64) return;
              const shadow =
                element instanceof HTMLElement ? chrome.dom.openOrClosedShadowRoot(element) : null;
              if (shadow) remove(shadow);
            }
          };
          remove(document);
          return removed;
        },
        args: [chrome.runtime.id],
      });
    })
    .then((results) => {
      const removed = results.reduce((sum, frame) => sum + (Number(frame.result) || 0), 0);
      if (removed > 0) report("browser.target.foreign_frames_removed");
    })
    .catch(() => undefined);
}

function closeAll(): void {
  for (const life of lives.values()) life.open = false;
}

// The owner's switch and a lost host end every life at once and then the attachments of exactly
// those lives, never of a life a later claim starts. A tab whose detach fails stays owned, so the
// release of its group retries and reports it.
async function detachAll(closeTabs = false): Promise<void> {
  const ending = new Set([...lives.values(), ...[...attached.values()].map(({ life }) => life)]);
  for (const life of ending) {
    life.open = false;
    life.close = closeTabs;
  }
  if (closeTabs) {
    // Disabling control closes verified tabs before draining their CDP work.
    const attempts = await Promise.allSettled(
      [...ending].flatMap((life) =>
        life.owner ? [managedGroups.closeLife(life.owner, true)] : [],
      ),
    );
    if (attempts.some((attempt) => attempt.status === "rejected"))
      report("browser.group.cleanup", "cleanup_failed");
    await saveGroups().catch(() => report("browser.group.cleanup", "cleanup_failed"));
  }
  await Promise.all([...ending].map(drained));
  await Promise.all(
    [...attached]
      .filter(([, attachment]) => ending.has(attachment.life))
      .map(([tab, attachment]) => relinquish(tab, attachment, false).catch(() => undefined)),
  );
}

function groupKey(groupId: number | undefined): string | undefined {
  for (const [key, id] of groups) if (id === groupId) return key;
  return undefined;
}

// Moves the ghost cursor toward the newest agent mouse point. Rapid actions keep at most one
// trailing update per tab instead of queuing one debugger round trip for every event.
const cursorSteps = new Map<number, Promise<unknown>>();
const cursorPending = new Map<number, { x: number; y: number; press: boolean }>();

function point(tab: number, params: object | undefined): void {
  const { type, x, y } = (params ?? {}) as { type?: unknown; x?: unknown; y?: unknown };
  if (
    type === "mouseWheel" ||
    typeof x !== "number" ||
    typeof y !== "number" ||
    !Number.isFinite(x + y)
  )
    return;
  cursorPending.set(tab, { x, y, press: type === "mousePressed" });
  if (cursorSteps.has(tab)) return;
  const next = (async () => {
    for (;;) {
      const latest = cursorPending.get(tab);
      if (!latest) return;
      cursorPending.delete(tab);
      const expression = `${CURSOR}(${latest.x}, ${latest.y}, ${latest.press})`;
      await inWorld(tab, expression).catch(() => undefined);
    }
  })();
  cursorSteps.set(tab, next);
  void next.finally(() => {
    if (cursorSteps.get(tab) === next) cursorSteps.delete(tab);
    if (cursorPending.has(tab) && !cursorSteps.has(tab))
      point(tab, {
        type: cursorPending.get(tab)?.press ? "mousePressed" : "mouseMoved",
        x: cursorPending.get(tab)?.x,
        y: cursorPending.get(tab)?.y,
      });
  });
}

// Evaluates in this worker's isolated world of the tab's main frame. Chrome keeps one world of a
// name per frame, the one `remember` installs into; its context changes with each document, so a
// stale one is asked for again once.
async function inWorld(
  tab: number,
  expression: string,
  returnByValue = false,
): Promise<{ result?: { value?: unknown } }> {
  const attachment = attached.get(tab);
  if (!attachment) throw new Refusal("target_closed");
  for (let attempt = 0; ; attempt++) {
    if (attachment.world === undefined) {
      const { frameTree } = (await command({ tabId: tab }, "Page.getFrameTree")) as {
        frameTree: { frame: { id: string } };
      };
      const { executionContextId } = (await command({ tabId: tab }, "Page.createIsolatedWorld", {
        frameId: frameTree.frame.id,
        worldName: WORLD,
      })) as { executionContextId: number };
      attachment.world = executionContextId;
    }
    try {
      return (await command({ tabId: tab }, "Runtime.evaluate", {
        expression,
        contextId: attachment.world,
        returnByValue,
      })) as { result?: { value?: unknown } };
    } catch (error) {
      attachment.world = undefined;
      if (attempt > 0) throw error;
    }
  }
}

// A check in an agent tab that only a person passes, such as a CAPTCHA. One notification per tab
// names the agent and the site and stays until the owner opens the tab from it, the agent clears
// it, or the agent's hold on the tab ends: its session closed, the tab left the agent group, or
// it closed. A notification never outlives the check it asks for. The agent keeps working.
async function notifyOwner(tab: number, params?: object): Promise<{ notification: string }> {
  const reason = (params as { reason?: unknown } | undefined)?.reason;
  const page = await chrome.tabs.get(tab);
  const id = `${OWNER}${tab}`;
  await chrome.notifications.create(id, {
    type: "basic",
    iconUrl: "icons/icon-128.png",
    title: `Agent ${attached.get(tab)?.life.group} needs you`,
    message:
      typeof reason === "string" && reason.trim() !== ""
        ? reason.trim().slice(0, 200)
        : "A check in its tab needs a person.",
    contextMessage: page.url ? new URL(page.url).host : "",
    buttons: [{ title: "Open the tab" }],
    requireInteraction: true,
  });
  return { notification: id };
}

// The owner opens the tab a notification asks for: its group is expanded, the tab made active and
// its window brought forward or, where the desktop refuses focus, marked for attention.
async function openForOwner(tab: number): Promise<void> {
  const page = await chrome.tabs.get(tab).catch(() => undefined);
  if (!page) return;
  if (page.groupId >= 0) {
    await chrome.tabGroups.update(page.groupId, { collapsed: false }).catch(() => undefined);
  }
  await chrome.tabs.update(tab, { active: true }).catch(() => undefined);
  await chrome.windows
    .update(page.windowId, { focused: true, drawAttention: true })
    .catch(() => undefined);
}

async function clearOwner(tab: number): Promise<object> {
  await chrome.notifications.clear(`${OWNER}${tab}`);
  return {};
}

// The element of a right-click in an agent tab is remembered there, for the owner's pin. Each of
// its two commands goes out only while `admitted` still holds.
async function remember(tab: number, admitted: () => boolean): Promise<void> {
  if (!admitted()) return;
  await command({ tabId: tab }, "Page.addScriptToEvaluateOnNewDocument", {
    source: CONTEXT,
    worldName: WORLD,
  }).catch(() => undefined);
  if (!admitted()) return;
  await inWorld(tab, CONTEXT).catch(() => undefined);
}

// The owner points an agent at an element: right-click, "Pin this element for your agent".
// Only tabs in an agent group can be pinned; the agent lists the pins with pinnedElements().
async function pin(tab: number): Promise<void> {
  const attachment = usable(tab);
  const id = `pin:${tab}`;
  if (!attachment) {
    await chrome.notifications.create(id, {
      type: "basic",
      iconUrl: "icons/icon-128.png",
      title: "Agent pin",
      message:
        "Only tabs in an agent group can be pinned; move this tab into the agent's group first.",
    });
    return;
  }
  const { result } = await inWorld(tab, PINNING, true);
  const number = typeof result?.value === "number" ? result.value : 0;
  // Agent code reaches the pin as `globalThis.nddevPinnedElemN` too: the page's own world gets that
  // one name, only once the owner pinned.
  if (number > 0) {
    await command({ tabId: tab }, "Runtime.evaluate", {
      expression: `globalThis.nddevPinnedElem${number} = document.querySelector('[data-nddev-pin="${number}"]')`,
    }).catch(() => undefined);
  }
  await chrome.notifications.create(id, {
    type: "basic",
    iconUrl: "icons/icon-128.png",
    title: `Agent ${attachment.life.group}`,
    message: number
      ? `Pinned as nddevPinnedElem${number}.`
      : "Right-click the element itself to pin it.",
  });
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: PIN,
      title: chrome.i18n.getMessage("pinElement"),
      contexts: ["all"],
    });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === PIN && tab?.id !== undefined) void pin(tab.id).catch(() => undefined);
});

function ownerOpened(id: string): void {
  if (!id.startsWith(OWNER)) return;
  void chrome.notifications.clear(id).catch(() => undefined);
  void openForOwner(Number(id.slice(OWNER.length)));
}
chrome.notifications.onClicked.addListener(ownerOpened);
chrome.notifications.onButtonClicked?.addListener((id) => ownerOpened(id));

// Owner notifications of an earlier worker point at checks and holds this worker does not know;
// they are cleared rather than left to open a tab no agent watches.
void chrome.notifications
  .getAll?.()
  .then((all) =>
    Promise.all(
      Object.keys(all ?? {})
        .filter((id) => id.startsWith(OWNER))
        .map((id) => chrome.notifications.clear(id)),
    ),
  )
  .catch(() => undefined);

// A removed tab ends its debugger session; Chrome may report the removal before the detach.
chrome.tabs.onRemoved.addListener((tab) => {
  managedGroups?.removed(tab);
  void chrome.notifications.clear(`${OWNER}${tab}`);
  const attachment = attached.get(tab);
  if (!attachment) return;
  ended(tab, attachment);
  send({ type: "detached", tab, reason: "target_closed" });
});

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tab = source.tabId;
  if (tab === undefined || !usable(tab) || NOISY.has(method)) return;
  if (source.sessionId && ignored.has(source.sessionId)) return;
  const fields = (params ?? {}) as Record<string, unknown>;
  if (method === "Target.attachedToTarget") {
    const info = fields.targetInfo as { url?: string; type?: string } | undefined;
    if (
      (info?.type !== "iframe" && info?.type !== "worker") ||
      restricted(info.url, [chrome.runtime.id])
    ) {
      // Another extension's frame or a browser page: one command to it ends the whole tab
      // session. It is detached on the session that reported it, which also lets it run on.
      const child = String(fields.sessionId);
      ignored.add(child);
      report("browser.target.restricted");
      void command(source, "Target.detachFromTarget", { sessionId: child }).catch(() => undefined);
      return;
    }
  }
  if (method === "Target.detachedFromTarget" && ignored.delete(String(fields.sessionId))) return;
  // The worker's own screencast frames go nowhere: they are answered and dropped.
  if (method === "Page.screencastFrame" && !source.sessionId && !awake.get(tab)?.agent) {
    void command(source, "Page.screencastFrameAck", { sessionId: fields.sessionId }).catch(
      () => undefined,
    );
    return;
  }
  if (method === "Page.downloadWillBegin") announce(tab, fields);
  restore.track(tab, !source.sessionId, method, fields);
  forward({ type: "event", tab, session: source.sessionId, method, params });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  const tab = source.tabId;
  const attachment = tab === undefined ? undefined : attached.get(tab);
  if (tab === undefined || !attachment) return;
  // Chrome detached a live agent tab on its own, most often because another extension's frame
  // navigated in it. The tab is attached again and restored, a few times in a row at most.
  const live = reason === "target_closed" && usable(tab) && !reattaching.has(tab);
  if (live && restore.mayReattach(tab, Date.now())) {
    const attempt = admitted(attachment.life, reattach(tab, attachment))
      .then(({ outcome, error, method }) => {
        report("browser.target.reattached", error, method);
        settle(tab, attachment, reason, outcome);
        return outcome === "restored";
      })
      .finally(() => {
        if (reattaching.get(tab) === attempt) reattaching.delete(tab);
      });
    reattaching.set(tab, attempt);
    return;
  }
  if (live) report("browser.target.reattached", "reattach_limit");
  lose(tab, attachment, reason);
});

function lose(tab: number, attachment: Attachment, reason: string): void {
  ended(tab, attachment);
  send({ type: "detached", tab, reason });
}

// What a reattach left behind: the tab restored; no session of this worker on it; or a session
// it attached but could neither restore nor detach. A tab not restored names why, for telemetry.
type Outcome = "restored" | "gone" | "held";
type Reattached = {
  outcome: Outcome;
  error?: "attach_failed" | "target_changed" | "setup_failed";
  method?: string;
};

// Agents lose a tab that was not restored. A session this worker still holds is never counted as
// ended: it stays recorded, out of agents' reach, until a detach resolves or Chrome reports its
// end, so a release cannot confirm while it lives.
function settle(tab: number, attachment: Attachment, reason: string, outcome: Outcome): void {
  if (outcome === "restored" || attachment.ended) return;
  if (outcome === "gone") {
    lose(tab, attachment, reason);
    return;
  }
  attachment.revoked = true;
  send({ type: "detached", tab, reason });
}

// Attaches a tab again after Chrome detached it on its own and restores what agents saw: the old
// session's contexts and child sessions are reported gone, frames that vanished meanwhile are
// detached, and Playwright's setup is replayed. Exactly this attachment must still be current
// before the attach and after every later wait; a tab whose target changed, that left its agent
// group or whose life closed meanwhile gets no further command and is detached again.
async function reattach(tab: number, attachment: Attachment): Promise<Reattached> {
  const current = () => usable(tab) === attachment;
  asleep(tab);
  send({ type: "event", tab, method: "Runtime.executionContextsCleared", params: {} });
  for (const child of restore.takeChildren(tab))
    send({ type: "event", tab, method: "Target.detachedFromTarget", params: { sessionId: child } });
  await removeForeignFrames(tab, attachment.life, attachment);
  // Frame cleanup admits nothing; the attach itself needs this attachment still current.
  if (!current()) return { outcome: "gone", error: "attach_failed" };
  try {
    await chrome.debugger.attach({ tabId: tab }, PROTOCOL);
  } catch {
    return { outcome: "gone", error: "attach_failed" };
  }
  let error: "attach_failed" | "target_changed" | "setup_failed" = "attach_failed";
  let failedMethod: string | undefined;
  // A session of this worker exists from here on. It ends only through a detach that resolved or
  // Chrome's own report, never because a step failed.
  const step = async <T>(work: () => Promise<T>): Promise<T> => {
    if (!current()) throw new Refusal("target_closed");
    const value = await work();
    if (!current()) throw new Refusal("target_closed");
    return value;
  };
  try {
    const info = (await step(() => command({ tabId: tab }, "Target.getTargetInfo"))) as {
      targetInfo: { targetId?: string };
    };
    if (info.targetInfo.targetId !== attachment.target) {
      error = "target_changed";
      throw new Refusal("target_closed");
    }
    const { frameTree } = (await step(() => command({ tabId: tab }, "Page.getFrameTree"))) as {
      frameTree: FrameTree;
    };
    for (const frameId of restore.takeRemovedFrames(tab, frameTree))
      send({
        type: "event",
        tab,
        method: "Page.frameDetached",
        params: { frameId, reason: "remove" },
      });
    const replayed = await restore.replay(
      tab,
      (method, params) => step(() => command({ tabId: tab }, method, params)),
      config.commandTimeoutMs,
    );
    if (replayed.essential) {
      error = "setup_failed";
      failedMethod = replayed.essentialMethod ?? replayed.failed[0];
      throw new Refusal("target_closed");
    }
    await step(() => remember(tab, current));
    return {
      outcome: "restored",
      ...(replayed.failed.length > 0
        ? { error: "setup_failed" as const, method: replayed.failed[0] }
        : {}),
    };
  } catch {
    // The cleanup acts only for this attachment: once Chrome reported its session ended, or the
    // tab belongs to another attachment, the session is not this worker's to detach.
    if (attachment.ended || attached.get(tab) !== attachment) return { outcome: "gone", error };
    const outcome = (await detachTab(tab)) === "detached" ? ("gone" as const) : ("held" as const);
    return { outcome, error, ...(failedMethod === undefined ? {} : { method: failedMethod }) };
  }
}

// Group membership and opener events never grant authority. Moving out revokes it.
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  const url = tab?.pendingUrl ?? change.url;
  if (url !== undefined) managedGroups?.navigated(tabId, url);
  if (change.groupId !== undefined) managedGroups?.moved(tabId, change.groupId);
  const protectedPage = url !== undefined && managedGroups?.isOwnerPage(url);
  const pending = attaching.get(tabId);
  if (
    pending &&
    (protectedPage ||
      (change.groupId !== undefined && pending.life.group !== groupKey(change.groupId)))
  )
    pending.moved = true;
  const attachment = attached.get(tabId);
  if (
    attachment &&
    (protectedPage ||
      (change.groupId !== undefined && attachment.life.group !== groupKey(change.groupId)))
  ) {
    // Out of its agent group, whether the owner took it back or Chrome is closing it: from now on
    // no agent command or release closes the tab.
    attachment.revoked = true;
    void revoke(tabId, attachment);
  }
});

// Closing tabs and windows also clears their group; that is a closed target
// reported by onDetach, not the owner moving the tab out of the agent area.
// The owner taking a tab back ended agent access to it already; the detach follows, and one that
// fails keeps the attachment owned, so the release of its group retries it.
async function revoke(tabId: number, attachment: Attachment): Promise<void> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  const window = tab && (await chrome.windows.get(tab.windowId).catch(() => undefined));
  if (!tab || !window) return;
  if (attached.get(tabId) !== attachment || attachment.ended || attachment.ending) return;
  send({ type: "detached", tab: tabId, reason: "revoked" });
  await relinquish(tabId, attachment, false).catch(() => undefined);
}

chrome.tabGroups.onRemoved.addListener((group) => {
  const key = groupKey(group.id);
  if (key === undefined) return;
  groups.delete(key);
  void saveGroups();
});

// The owner's switch in the action popup: disabling detaches every agent tab
// and the host refuses new work until it is enabled again.
// The intent reaches the host at once; ending the attachments may take longer or partly fail.
// Compare numeric release versions; prereleases and unknown builds require an update.
function compatibleHost(version: string): boolean {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return false;
  // An unpacked worker can receive a reload before a replacement host answers "about".
  const manifest = chrome.runtime.getManifest();
  if (development && manifest.version !== version) return false;
  const actual = version.split(".").map(Number);
  const minimum = config.minimumHost.split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    const a = actual[index] ?? 0;
    const b = minimum[index] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

function controlBlock():
  | "permission_required"
  | "managed_policy"
  | "consent_required"
  | "extension_unavailable"
  | "host_unavailable"
  | undefined {
  if (enabled) return undefined;
  if (!desiredEnabled)
    return managedPolicy.enabled === false ? "managed_policy" : "permission_required";
  if (!consented) return "consent_required";
  if (hostContract !== undefined || (hostBuild !== undefined && !hostReady)) {
    return "extension_unavailable";
  }
  return "host_unavailable";
}

function controlSnapshot(): ControlSnapshot {
  return {
    block: controlBlock(),
    enabled,
    consentRequired: !consented,
    managedPolicy: Object.keys(managedPolicy).length > 0,
  };
}

function publishControl(): void {
  if (!port) return;
  const current = controlSnapshot();
  if (
    publishedControl &&
    current.block === publishedControl.block &&
    current.enabled === publishedControl.enabled &&
    current.consentRequired === publishedControl.consentRequired &&
    current.managedPolicy === publishedControl.managedPolicy
  )
    return;
  publishedControl = current;
  send({
    type: "control",
    enabled: current.enabled,
    controlBlock: current.block,
    consentRequired: current.consentRequired,
    managedPolicy: current.managedPolicy,
  });
}

async function applyPolicy(): Promise<void> {
  const generation = ++policyGeneration;
  const allowed = consented && hostReady && hostContract === undefined;
  const nextObservation = allowed ? desiredObservation : "off";
  const nextEnabled = allowed && desiredEnabled;
  if (observation !== nextObservation) {
    observation = nextObservation;
    send({ type: "observation", profile: observation });
  }
  if (!nextEnabled && enabled) {
    // Admission and the host's policy close before awaiting a possibly slow detach.
    enabled = false;
    closeAll();
    policyDrain = policyDrain.catch(() => undefined).then(() => detachAll(true));
  }
  if (!nextEnabled) publishControl();
  await policyDrain;
  if (generation !== policyGeneration) return;
  enabled = nextEnabled;
  publishControl();
  await badge();
}

async function setObservation(profile: Observation): Promise<void> {
  // Revocation reaches the host immediately. A failed save must never restore collection.
  localObservation = profile;
  applyManagedOverlay();
  await applyPolicy();
  await chrome.storage.local.set({ [OBSERVATION]: profile });
}

async function accept(profile: Observation): Promise<void> {
  await chrome.storage.local.set({ [CONSENT]: config.consentRevision, [OBSERVATION]: profile });
  localObservation = profile;
  localConsented = true;
  applyManagedOverlay();
  await applyPolicy();
}

async function setEnabled(value: boolean): Promise<void> {
  localEnabled = value;
  applyManagedOverlay();
  await applyPolicy();
  await chrome.storage.local.set({ [ENABLED]: value });
  if (!port) connect();
}

// The owner's recorder button: the host runs `recorder.start()`, `stop()` or `status()` in the
// session of the agent group that holds the owner's tab, as `recorder start` does for an agent,
// so an agent later reads what the owner did. The popup names its tab only when it is opened as
// a page of its own (tests); otherwise it is the active tab of the last focused window.

const recorded = new Map<number, (answer: OwnerRecording) => void>();
type GroupAnswer = { status?: GroupStatus | null; error?: string };
const grouped = new Map<number, (answer: GroupAnswer) => void>();
let groupRequests = 0;
let records = 0;

async function groupOwner(id: string, action: string): Promise<GroupDashboard> {
  const generation = policyGeneration;
  const identity = managedGroups.identity(id);
  const base: GroupDashboard = {
    identity: identity ?? null,
    connected: port !== undefined && hostReady,
    observation,
    status: null,
    error: null,
  };
  if (!identity) return { ...base, error: "unavailable" };
  if (managedGroups.conflicted(id)) return { ...base, error: "ownership_conflict" };
  if (!base.connected) return base;
  if (recorded.size + journaled.size + grouped.size >= config.ownerRequestsLimit)
    return { ...base, error: "request_failed" };
  const request = ++groupRequests;
  const result = await new Promise<GroupAnswer>((done) => {
    const timer = setTimeout(() => finish({ error: "timeout" }), config.ownerReplyMs);
    function finish(answer: GroupAnswer): void {
      clearTimeout(timer);
      grouped.delete(request);
      done(answer);
    }
    grouped.set(request, finish);
    send({ type: "group", request, group: identity.project, identity: id, action });
  });
  if (result.error) {
    if (result.error === "session_not_found" && action !== "status")
      await managedGroups.closeId(id, action === "close");
    return {
      ...base,
      error: result.error === "session_not_found" ? "unavailable" : "request_failed",
    };
  }
  const status = result.status
    ? {
        ...result.status,
        metrics:
          generation === policyGeneration && observation !== "off"
            ? (result.status.metrics ?? null)
            : null,
      }
    : null;
  return { ...base, connected: port !== undefined && hostReady, observation, status };
}

async function record(action: string, tab: number | undefined): Promise<OwnerRecording> {
  const id =
    tab ?? (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id ?? -1;
  const held = usable(id);
  if (!held) return { error: "no_agent_tab" };
  if (!port) return { error: "extension_unavailable" };
  if (recorded.size + journaled.size + grouped.size >= config.ownerRequestsLimit)
    return { error: "busy" };
  const request = ++records;
  return new Promise((done) => {
    const timer = setTimeout(() => finish({ error: "timeout" }), config.ownerReplyMs);
    function finish(answer: OwnerRecording): void {
      clearTimeout(timer);
      recorded.delete(request);
      done(answer);
    }
    recorded.set(request, finish);
    send({ type: "record", request, group: held.life.group, action });
  });
}

// The popup's view of the owner's tab: the agent group it belongs to, the newest steps the
// journal holds of that group, and the site the owner may keep private.
const journaled = new Map<number, (lines: string[]) => void>();
let journals = 0;

async function tabOf(tab: number | undefined): Promise<chrome.tabs.Tab | undefined> {
  if (tab !== undefined) return chrome.tabs.get(tab).catch(() => undefined);
  return (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
}

function siteOf(url: string | undefined): string | undefined {
  try {
    const parsed = new URL(url ?? "");
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed.hostname.toLowerCase()
      : undefined;
  } catch {
    return undefined;
  }
}

async function recent(tab: number | undefined): Promise<OwnerRecent> {
  const id = (await tabOf(tab))?.id ?? -1;
  const held = usable(id);
  if (!held) return { error: "no_agent_tab" };
  if (!port) return { error: "extension_unavailable" };
  if (observation === "off") return { lines: [] };
  if (recorded.size + journaled.size + grouped.size >= config.ownerRequestsLimit)
    return { error: "busy" };
  const request = ++journals;
  return new Promise((done) => {
    const timer = setTimeout(() => finish(undefined), config.ownerReplyMs);
    function finish(lines: string[] | undefined): void {
      clearTimeout(timer);
      journaled.delete(request);
      done(lines ? { lines } : { error: "timeout" });
    }
    journaled.set(request, finish);
    send({ type: "journal", request, group: held.life.group });
  });
}

async function setPrivate(sites: string[]): Promise<void> {
  privateSites = [...new Set(sites)].sort().slice(0, config.privateSitesLimit);
  send({ type: "private", sites: privateSites });
  await chrome.storage.local.set({ [PRIVATE]: privateSites });
}

// The connected host's build, asked for once per connection; the popup's footer names it.
let hostBuild: Build | undefined;
let aboutReply: (() => void) | undefined;
let askingAbout: Promise<void> | undefined;

async function about(): Promise<void> {
  if (hostBuild || !port) return;
  askingAbout ??= new Promise<void>((done) => {
    const finish = () => {
      clearTimeout(timer);
      aboutReply = undefined;
      done();
    };
    const timer = setTimeout(finish, 1000);
    aboutReply = finish;
    send({ type: "about" });
  });
  const pending = askingAbout;
  try {
    await pending;
  } finally {
    if (askingAbout === pending) askingAbout = undefined;
  }
}

async function status(tab: number | undefined): Promise<BrowserStatus> {
  const [owner] = await Promise.all([tabOf(tab), about()]);
  const site = siteOf(owner?.url);
  const group = owner?.id === undefined ? undefined : usable(owner.id)?.life.group;
  return {
    enabled,
    observation: desiredObservation,
    connected: port !== undefined && hostBuild !== undefined,
    consentRequired: !consented,
    ...(Object.keys(managedPolicy).length > 0
      ? {
          managedPolicy: true,
          managedControl: managedPolicy.enabled !== undefined,
          managedObservation: managedPolicy.observation !== undefined,
        }
      : {}),
    hostUpdateRequired: hostBuild !== undefined && !hostReady,
    ...(hostContract === undefined ? {} : { hostContract }),
    tabs: [...attached.keys()].filter(usable).length,
    privateSites,
    version: chrome.runtime.getManifest().version,
    hasTab: owner !== undefined,
    ...(hostBuild ? { host: hostBuild } : {}),
    ...(site ? { site } : {}),
    ...(group ? { group } : {}),
  };
}

chrome.storage.onChanged.addListener((_changes, area) => {
  if (area !== "managed") return;
  void loaded
    .then(async () => {
      await readPolicy();
      await applyPolicy();
      await badge();
    })
    .catch(() => undefined);
});

chrome.runtime.onMessage.addListener(
  (
    message: {
      type?: string;
      enabled?: boolean;
      profile?: string;
      action?: string;
      tab?: number;
      site?: string;
      id?: string;
    },
    sender,
    reply,
  ) => {
    // Only this extension's own pages (the popup) may change the switch.
    if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL("")))
      return false;
    const tab = typeof message.tab === "number" ? message.tab : undefined;
    // Every answer reflects, and every change starts from, the owner's stored settings.
    const answer = (work: () => Promise<unknown>): true => {
      void loaded
        .then(work)
        .then(reply)
        .catch(() => reply({ error: "configuration_unavailable" }));
      return true;
    };
    if (
      message.type === "group" &&
      typeof message.id === "string" &&
      /^[a-f0-9]{32}$/.test(message.id) &&
      sender.url === `${chrome.runtime.getURL("group.html")}#${message.id}` &&
      (message.action === "status" || message.action === "close" || message.action === "keep")
    ) {
      const id = message.id;
      const action = message.action;
      return answer(() => groupOwner(id, action));
    }
    if (message.type === "set" && typeof message.enabled === "boolean") {
      const value = message.enabled;
      return answer(() => setEnabled(value).then(() => status(tab)));
    }
    const profile = OBSERVATIONS.find((each) => each === message.profile);
    if (message.type === "accept" && profile) {
      return answer(() => accept(profile).then(() => status(tab)));
    }
    if (message.type === "observe" && profile && consented) {
      return answer(() => setObservation(profile).then(() => status(tab)));
    }
    if (message.type === "private" && (message.action === "add" || message.action === "remove")) {
      const site = message.site?.toLowerCase();
      const add = message.action === "add";
      return answer(() =>
        setPrivate(
          add
            ? site
              ? [...privateSites, site]
              : privateSites
            : privateSites.filter((each) => each !== site),
        ).then(() => status(tab)),
      );
    }
    if (message.type === "recent") return answer(() => recent(tab));
    if (
      message.type === "record" &&
      (message.action === "start" || message.action === "stop" || message.action === "status")
    ) {
      const action = message.action;
      return answer(() => record(action, tab));
    }
    if (message.type === "get") return answer(() => status(tab));
    return false;
  },
);

// The owner's stored settings, read once per worker. Nothing reaches the host before them: a
// browser start or an update fires its event before storage answers, and a hello with the
// defaults would let the host record what the owner turned off. Unreadable storage leaves the
// defaults.
const loaded = load();
// Storage/configuration failure leaves control disabled and collects nothing.
void loaded.catch(() => badge());

// Browser start and install/update/reload each start the worker; all of them connect once the
// settings are known.
function start(): void {
  void loaded.then(connect).catch(() => undefined);
}
chrome.runtime.onStartup.addListener(start);
chrome.runtime.onInstalled.addListener(start);
chrome.runtime.onUpdateAvailable.addListener(({ version }) => {
  pendingUpdate = version;
  void loaded.then(announceUpdate).catch(() => undefined);
});
start();
