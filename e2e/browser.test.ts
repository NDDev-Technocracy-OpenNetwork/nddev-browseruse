// Real-browser acceptance for ADR 0015. It launches an isolated Chrome for
// Testing profile with the unpacked nddev-browseruse extension, registers the built host
// for that profile only and drives the agent CLI against a local fixture.
// A separate Playwright pipe connection observes the browser independently.

import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright-core";
import { afterAll, beforeAll, expect, test } from "vitest";
import { launchFixture } from "./launch.js";

const windows = process.platform === "win32";
const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const chromeExecutable = required("NDDEV_BROWSERUSE_TEST_CHROME");
const binary = required("NDDEV_BROWSERUSE_TEST_HOST");
const extensionSource =
  process.env.NDDEV_BROWSERUSE_TEST_EXTENSION ?? join(repository, "packages/desktop/extension");
const executorSource =
  process.env.NDDEV_BROWSERUSE_TEST_EXECUTOR ?? join(repository, "packages/executor/executor.ts");
const root = mkdtempSync(join(tmpdir(), "nddev-browseruse-acceptance-"));
// Socket paths must fit sun_path; the run's own directory keeps it isolated. On Windows the
// temporary directory lies in the user's local application data, as the host requires.
const runtime = mkdtempSync(
  join(windows ? tmpdir() : (process.env.XDG_RUNTIME_DIR ?? "/tmp"), "nddev-bu-"),
);
// Executors name the CDP socket in their endpoint; on Windows the host hands them the
// drive-less path.
const cdpEndpoint = windows
  ? join(runtime, "cdp.sock")
      .replace(/^[A-Za-z]:/, "")
      .replaceAll("\\", "/")
  : `${runtime}/cdp.sock`;

// A session's area: on disk under the state directory, in this host's own root, named by its
// runtime directory (runtime::sessions_directory).
function area(project: string): string {
  const state = windows
    ? join(process.env.LOCALAPPDATA ?? "", "nddev-browseruse")
    : join(root, "state", "nddev-browseruse");
  const key = createHash("sha256").update(runtime).digest("hex").slice(0, 16);
  return join(state, "sessions", key, project);
}

const profile = join(root, "profile");
// The same layout `just install` creates: the host finds its extension files
// next to `bin/`, so an update can reload the unpacked build.
const prefix = join(root, "prefix");
const hostBinary = join(prefix, "bin", windows ? "nddev-browseruse.exe" : "nddev-browseruse");
const installed = join(prefix, "extension");
// Another extension that injects its own page as a frame, as password managers do.
const foreign = join(repository, "e2e/foreign-extension");
const hostLog = join(root, "host.log");
const extensionId = "lcdkocghcaakekcaeopjanfbohpfacbk";
const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  XDG_CONFIG_HOME: join(root, "config"),
  XDG_STATE_HOME: join(root, "state"),
  NDDEV_BROWSERUSE_DEVICE: "",
  NDDEV_BROWSERUSE_PHONE: "",
  NDDEV_BROWSERUSE_RUNTIME_DIR: "",
  ADB_SERVER_SOCKET: "",
  ANDROID_ADB_SERVER_PORT: "",
};

let observer: BrowserContext;
// A plain CDP client of the test browser, there only to give downloads back their default
// behavior, which Playwright's observer replaced with its own folder and file names.
let defaults: Browser | undefined;
const downloadsFolder = join(root, "downloads");
// The CLI's configuration directory, beside the host configuration that `install` wrote.
let configuration: string;
let fixture: ReturnType<typeof Bun.serve>;
let origin: string;
let requests = 0;
const served = { once: 0 };
let delayedResponse: (() => void) | undefined;
let finishDeadlineNavigation: (() => void) | undefined;
function releaseDelayedResponse(): void {
  delayedResponse?.();
}

function required(name: string): string {
  const value = process.env[name];
  if (!value || !isAbsolute(value)) throw new Error(`${name} must be an absolute path`);
  return value;
}

// Windows socket files are reparse points that `stat` cannot follow.
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

type Result = { code: number; body: Record<string, unknown> };

// The part of the extension API the popup page's evaluations use.
type ChromeTabs = {
  tabs: {
    query(info: object): Promise<{ id?: number; url?: string }[]>;
    getCurrent(): Promise<{ id?: number } | undefined>;
  };
};

async function cli(...args: string[]): Promise<Result> {
  const child = Bun.spawn([binary, ...args], { env, stdout: "pipe", stderr: "ignore" });
  const text = await new Response(child.stdout).text();
  const result = { code: await child.exited, body: JSON.parse(text) as Record<string, unknown> };
  // CI diagnostics: only the stable error code and message, never agent code or page data.
  if (
    process.env.NDDEV_BROWSERUSE_E2E_DIAGNOSTICS === "1" &&
    typeof result.body.error === "string"
  ) {
    console.error(`cli ${args[0]} refused: ${result.body.error} (${result.body.message})`);
  }
  return result;
}

// A session's executor starts with it; like an agent that waits, scenarios run once the session
// reports its executor ready, so a slow start never spends a run's deadline.
async function opened(project: string): Promise<Result> {
  const result = await cli("session", "new", project);
  const ready = Date.now() + 45_000;
  for (;;) {
    const listed: unknown = (await cli("session", "list")).body;
    const sessions = Array.isArray(listed) ? (listed as Record<string, unknown>[]) : [];
    if (sessions.some((session) => session.project === project && session.executor === true)) {
      return result;
    }
    if (result.code !== 0 || Date.now() > ready) {
      throw new Error(
        `the executor of ${project} did not report ready: ${JSON.stringify(result.body)}`,
      );
    }
    await Bun.sleep(100);
  }
}

// An execution's protocol answer, with its text split the way an agent reads it: `value` is what
// the code returned and `notices` the warnings and page errors printed before it.
async function run(project: string, code: string, ...flags: string[]): Promise<Result> {
  const result = await cli("-s", project, "-e", code, "--json", ...flags);
  const output = typeof result.body.output === "string" ? result.body.output : "";
  const marker = output.lastIndexOf("[return value] ");
  result.body.value = marker < 0 ? undefined : output.slice(marker + "[return value] ".length);
  result.body.notices = output
    .split("\n")
    .filter((line) => line.startsWith("[WARNING]") || line.startsWith("[PAGE ERROR]"));
  return result;
}

function tabs(result: Result): { target: string; document: string; url: string }[] {
  return result.body.tabs as { target: string; document: string; url: string }[];
}

// Query the real Saved Tab Group model, rather than equating an empty tab strip with deletion.
// This fixture uses Chromium's file-backed loopback sync, with no account or remote sync service.
async function savedGroups(inspector: Page): Promise<{ guid: string; title: string }[]> {
  type Node = {
    SPECIFICS?: { saved_tab_group?: { guid: string; group?: { title: string } } };
    metadata?: { is_deleted?: boolean };
  };
  // Keep the browser import out of Vitest's server-side module rewriting.
  const nodes = (await inspector.evaluate(`
    import("chrome://sync-internals/chrome_sync.js").then(module =>
      new Promise(resolve => module.getAllNodes(resolve)))
  `)) as { type: string; nodes: Node[] }[];
  const groups = nodes.find((entry) => entry.type === "Saved Tab Group");
  if (!groups) throw new Error("Saved Tab Group model unavailable");
  return groups.nodes.flatMap((node) => {
    const saved = node.SPECIFICS?.saved_tab_group;
    return saved?.group && !node.metadata?.is_deleted
      ? [{ guid: saved.guid, title: saved.group.title }]
      : [];
  });
}

async function savedGroup(inspector: Page, title: string): Promise<string> {
  await expect
    .poll(async () => (await savedGroups(inspector)).filter((group) => group.title === title), {
      timeout: 10000,
    })
    .toEqual([{ title, guid: expect.any(String) }]);
  const group = (await savedGroups(inspector)).find((group) => group.title === title);
  if (!group) throw new Error("saved group disappeared before retirement");
  return group.guid;
}

async function savedGroupRemoved(inspector: Page, guid: string): Promise<void> {
  await expect
    .poll(async () => (await savedGroups(inspector)).some((group) => group.guid === guid), {
      timeout: 10000,
    })
    .toBe(false);
}

// Process IDs whose command line contains `pattern`; this run's paths make it unique. On
// Windows the pattern reaches the query through its environment, so the query never matches
// its own command line.
function processes(pattern: string): number[] {
  const found = windows
    ? Bun.spawnSync(
        [
          "powershell",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains($env:NDDEV_BROWSERUSE_E2E_PATTERN) } | ForEach-Object { $_.ProcessId }",
        ],
        { env: { ...process.env, NDDEV_BROWSERUSE_E2E_PATTERN: pattern } },
      )
    : Bun.spawnSync(["pgrep", "-f", pattern]);
  return found.stdout.toString().trim().split(/\r?\n/).filter(Boolean).map(Number);
}

async function observed(path: string): Promise<Page | undefined> {
  return observer.pages().find((page) => page.url() === `${origin}${path}`);
}

async function observation(profile: "full" | "standard" | "off"): Promise<void> {
  const page = await observer.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.locator(`button[data-profile="${profile}"]`).click();
  await page.waitForFunction((expected) => document.body.dataset.observation === expected, profile);
  await page.close();
  for (
    let attempt = 0;
    attempt < 100 && (await cli("status")).body.observation !== profile;
    attempt++
  ) {
    await Bun.sleep(50);
  }
}

async function ownerSwitch(enable: boolean): Promise<void> {
  const page = await observer.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  const toggle = page.locator("#toggle");
  await page.waitForFunction(
    () => (document.getElementById("toggle") as HTMLButtonElement | null)?.disabled === false,
  );
  if ((await toggle.getAttribute("aria-checked")) !== String(enable)) await toggle.click();
  await page.waitForFunction(
    (expected) =>
      document.getElementById("toggle")?.getAttribute("aria-checked") === String(expected),
    enable,
  );
  await page.close();
}

async function privateSite(site: string, add: boolean): Promise<void> {
  const page = await observer.newPage();
  try {
    await page.goto(`chrome-extension://${extensionId}/popup.html`);
    const result = await page.evaluate(
      ({ site, add }) =>
        chrome.runtime.sendMessage({
          type: "private",
          action: add ? "add" : "remove",
          site,
        }),
      { site, add },
    );
    expect(result.privateSites.includes(site)).toBe(add);
  } finally {
    await page.close();
  }
}

beforeAll(async () => {
  fixture = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests += 1;
      const path = new URL(request.url).pathname;
      if (path === "/deadline-navigation") {
        return new Promise<Response>((resolve) => {
          finishDeadlineNavigation = () =>
            resolve(
              new Response("<!doctype html><title>Released</title><h1>Released</h1>", {
                headers: { "content-type": "text/html" },
              }),
            );
        });
      }
      if (path === "/api/revocation") {
        return new Promise<Response>((resolve) => {
          delayedResponse = () => resolve(Response.json({ note: "revoked-body-fixture" }));
        });
      }
      if (path === "/peer") {
        return new Response(
          `<!doctype html><title>Peer input fixture</title>${"<p>Scroll fixture</p>".repeat(180)}`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (path === "/strict-csp") {
        return new Response(
          "<!doctype html><title>Strict CSP</title><h1>Capture fixture</h1><button>Continue</button>",
          {
            headers: {
              "content-type": "text/html",
              "content-security-policy": "default-src 'none'; style-src 'none'; script-src 'none'",
            },
          },
        );
      }
      // Downloads: a file only the page's cookie opens, one behind a redirect to another site, and
      // one a form's POST answers.
      const attachment = (body: BodyInit, name: string) =>
        new Response(body, {
          headers: {
            "content-type": "application/octet-stream",
            "content-disposition": `attachment; filename="${name}"`,
          },
        });
      if (path === "/files/bytes") {
        return request.headers.get("cookie")?.includes("nddev-e2e=1")
          ? attachment(
              Uint8Array.from({ length: 1024 }, (_, index) => index % 256),
              "bytes.bin",
            )
          : new Response("no cookie", { status: 403 });
      }
      if (path === "/files/moved") {
        return Response.redirect(`http://localhost:${fixture?.port}/files/plain`, 302);
      }
      if (path === "/files/plain") return attachment("moved body", "moved.txt");
      // Pages of a history, each linking to the next: browsers keep them in the back-forward cache.
      if (path.startsWith("/history/")) {
        const n = Number(path.slice("/history/".length));
        return new Response(
          `<!doctype html><title>History ${n}</title><h1>Page ${n}</h1><a href="/history/${n + 1}">next</a>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      // A large textual response: a burst of them outgrows one host command.
      if (path === "/api/large") {
        return Response.json({ items: "x".repeat(200_000) });
      }
      if (path === "/api/journal") {
        return Response.json({ order: 7, items: ["shoe"], accessToken: "tok-should-not-stay" });
      }
      // Served once, as a signed link that expires on first use.
      if (path === "/files/once") {
        served.once += 1;
        return served.once === 1
          ? attachment("once body", "once.txt")
          : new Response("gone", { status: 410 });
      }
      if (path === "/files/post") {
        return request.method === "POST"
          ? attachment("posted body", "posted.txt")
          : new Response("post only", { status: 405 });
      }
      const page: Record<string, string> = {
        "/": `<title>Fixture</title><button id="inc" onclick="c.textContent = Number(c.textContent) + 1">Increment</button><span id="c">0</span><button id="open" onclick="window.open('/target')">Open</button><a id="link" href="/linked" target="_blank">Linked</a><button id="window" onclick="window.open('/target?window', 'signin', 'width=480,height=600')">Window</button>`,
        "/linked": "<title>Linked</title><p>linked</p>",
        "/target": "<title>Popup target</title><p>popup</p>",
        "/owner": "<title>Owner</title><p>owner work</p>",
        "/foreign": "<title>Foreign host</title><p>a page another extension adds its frame to</p>",
        "/owned": "<title>Owned</title><p>owned work</p>",
        "/dialog": `<button id="ask" onclick="answer.textContent = confirm('Proceed?') ? 'accepted' : 'dismissed'">Ask</button><span id="answer"></span>`,
        "/form": `<input id="text" oninput="echo.textContent = this.value"><span id="echo"></span><input id="file" type="file" onchange="picked.textContent = this.files[0].name + ':' + this.files[0].size"><span id="picked"></span>`,
        "/fetch": `<button id="load" onclick="fetch('/api').then((r) => r.text()).then((t) => (out.textContent = t))">Load</button><span id="out"></span>`,
        "/api": "live",
        // The page revokes its blob URL later, as FileSaver does.
        // The blob button revokes its URL at once, the tab link and window.open open the file in a
        // new tab, and the frame of another site offers its own link.
        "/files": `<title>Files</title><a id="bytes" href="/files/bytes">Bytes</a><a id="moved" href="/files/moved">Moved</a><a id="once" href="/files/once">Once</a><form method="post" action="/files/post"><button id="post">Post</button></form><button id="blob" onclick="const a = document.createElement('a'); a.href = window.URL.createObjectURL(new Blob(['blob body'])); a.download = 'made.txt'; a.click(); window.URL.revokeObjectURL(a.href)">Blob</button><a id="tab" href="/files/plain" target="_blank">Tab</a><button id="open" onclick="window.open('/files/once')">Open</button><iframe src="http://localhost:${fixture?.port}/files-frame"></iframe>`,
        "/files-frame": `<a id="inner" href="/files/plain">Inner</a>`,
        // A tone the page plays through Web Audio once a button is pressed.
        "/tone": `<title>Tone</title><button id="tone" onclick="const audio = new AudioContext(); const tone = audio.createOscillator(); tone.frequency.value = 440; tone.connect(audio.destination); tone.start()">Tone</button>`,
        // A form for the recorder: a password field whose label names no secret, and a status
        // region that announces the save.
        "/record": `<title>Record</title><input id="name" aria-label="Name"><input id="word" type="password" aria-label="Kennwort"><button id="save" onclick="document.getElementById('status').textContent = 'Saved ' + document.getElementById('name').value">Save</button><div role="status" id="status"></div>`,
        // A page whose script calls the site's API, logs the same error twice and throws.
        "/journal": `<title>Journal</title><input id="email" aria-label="Email"><input id="password" type="password" aria-label="Password"><script>fetch('/api/journal?id=7&token=abc').then((r) => r.json()); console.error('cart failed'); console.error('cart failed'); setTimeout(() => { throw new Error('late boom') });</script>`,
        // A different site (localhost vs 127.0.0.1) renders out of process.
        "/frame": `<iframe src="http://localhost:${fixture?.port}/inner"></iframe>`,
        "/inner": `<button id="inner" onclick="this.textContent = 'inside'">Inner</button>`,
        // Disclosures inside nested wrappers, one named by its text and one by its label.
        "/disclosure": `<title>Disclosure</title><main><div><div><details><summary>Where should I start?</summary><p>Here.</p></details><div><details><summary aria-label="Language: EN">EN</summary><p>English</p></details></div></div></div></main>`,
        // Equal buttons in two parts, and a frame of the same site, which shares the process.
        "/refs": `<title>Refs</title><section id="first"><button onclick="out.textContent = 'first'">Save</button></section><section id="second"><button onclick="out.textContent = 'second'">Save</button></section><span id="out"></span><iframe id="same" src="/inner"></iframe>`,
        // A page for Markdown: its main part with code, a table, hidden parts, a box-less wrapper,
        // a shadow root with a slot and a footnote mark; navigation and buttons around it.
        "/markdown": `<title>Fixture docs</title><nav><a href="/">Board</a></nav><main><article><header><h1>Install</h1><p>By the docs team</p></header><p>Run <code>bun add example</code> as the <a href="/docs">docs</a> say.<sup><a href="#note-1">[1]</a></sup></p><pre><code class="language-js">const a = 1;\nconsole.log(a);</code></pre><table><thead><tr><th>Name</th><th>Value</th></tr></thead><tbody><tr><td>port</td><td>8080</td></tr></tbody></table><div style="display: contents"><p>CONTENTS-TEXT</p></div><p style="display: none">HIDDEN-TEXT</p><p aria-hidden="true">ARIA-HIDDEN</p><nddev-card><span>SLOTTED-TEXT</span></nddev-card><section id="part"><h2>Part</h2><p>Only this part.</p></section><button>Add card</button></article></main><footer>Page footer</footer><script>customElements.define("nddev-card", class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = "<p>SHADOW-TEXT</p><slot></slot>"; } });</script>`,
        // A table keeps a row per line.
        "/listing": `<title>Fixture listing</title><table>${Array.from({ length: 30 }, (_, n) => `<tr><td>Row ${n + 1}</td><td><a href="/item/${n + 1}">Item ${n + 1}</a></td><td>${n + 1} points</td></tr>`).join("")}</table>`,
        "/article": `<title>Fixture article</title><style>p { color: black }</style><script>window.unused = 1</script><nav><a href="/">Home</a></nav><article><h1>Fixture heading</h1><p>First. This paragraph is the main content of the fixture article and is long enough for Readability. This paragraph is the main content of the fixture article and is long enough for Readability. This paragraph is the main content of the fixture article and is long enough for Readability. This paragraph is the main content of the fixture article and is long enough for Readability. </p><p>Second. This paragraph is the main content of the fixture article and is long enough for Readability. This paragraph is the main content of the fixture article and is long enough for Readability. This paragraph is the main content of the fixture article and is long enough for Readability. This paragraph is the main content of the fixture article and is long enough for Readability. </p><ul><li>One point</li><li>Two points</li></ul><button id="go">Go</button></article>`,
        "/devtools": [
          "<title>Devtools</title><style>.card { color: rgb(1, 2, 3); padding: 4px }</style>",
          '<div class="card" id="card">Card</div>',
          "<script>",
          "function compute(x) {",
          "  const doubled = x * 2;",
          "  return doubled;",
          "}",
          "function answer() { return 1; }",
          "window.compute = compute; window.answer = answer;",
          "</script>",
        ].join("\n"),
        "/helpers": `<title>Helpers</title><script>console.log("loaded helpers")</script><main><button id="save" onclick="this.textContent = 'Saved'">Save</button><button id="fail" onclick="setTimeout(() => { throw new Error('boom') })">Fail</button><a id="pop" href="/linked" target="_blank">Pop</a><div id="box" style="overflow-y: auto; height: 50px"><p style="height: 200px">tall</p></div><input id="name" value="x" aria-label="Name"></main>`,
        // A Turnstile widget with its response field, and reCAPTCHA's invisible badge, which is no
        // check a person passes; the test routes both vendors' frames.
        "/check": `<iframe src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv0/0/e2e/0x4AAAAAAA/auto/normal" width="300" height="65"></iframe><iframe src="https://www.google.com/recaptcha/api2/anchor?ar=1&k=e2e&size=invisible" width="256" height="60"></iframe><input type="hidden" name="cf-turnstile-response" value="">`,
        // WebAuthn needs a domain RP ID; localhost is a secure context.
        "/passkey": `<button id="register" onclick="navigator.credentials.create({ publicKey: { rp: { name: 'Example', id: 'localhost' }, user: { id: new Uint8Array(16), name: 'agent', displayName: 'Agent' }, challenge: new Uint8Array(32), pubKeyCredParams: [{ type: 'public-key', alg: -7 }], authenticatorSelection: { residentKey: 'required', userVerification: 'required' } } }).then(() => (outcome.textContent = 'registered'), (e) => (outcome.textContent = e.name))">Register</button><button id="signin" onclick="navigator.credentials.get({ publicKey: { rpId: 'localhost', challenge: new Uint8Array(32), userVerification: 'required' } }).then(() => (outcome.textContent = 'signed-in'), (e) => (outcome.textContent = e.name))">Sign in</button><span id="outcome"></span>`,
      };
      const body = page[path];
      return body === undefined
        ? new Response("missing", { status: 404 })
        : new Response(body, { headers: { "content-type": "text/html" } });
    },
  });
  origin = `http://127.0.0.1:${fixture.port}`;
  // The host's stderr carries its local telemetry; keep it as evidence. Chrome starts a Windows
  // host through cmd, so the wrapper there is a command script.
  const wrapper = join(root, windows ? "host.cmd" : "host.sh");
  mkdirSync(join(prefix, "bin"), { recursive: true });
  cpSync(binary, hostBinary);
  cpSync(extensionSource, installed, { recursive: true });
  if (windows) {
    writeFileSync(wrapper, `@"${hostBinary}" %* 2>>"${hostLog}"\r\n`);
  } else {
    chmodSync(hostBinary, 0o755);
    writeFileSync(wrapper, `#!/bin/sh\nexec '${hostBinary}' "$@" 2>>'${hostLog}'\n`);
    chmodSync(wrapper, 0o700);
  }
  // Windows browsers find hosts through the registry value of the named browser; the others
  // read the profile's own host directory.
  const registration = await cli(
    "install",
    "--runtime-dir",
    runtime,
    "--bun",
    process.execPath,
    "--executor",
    executorSource,
    ...(windows
      ? ["--browser", "chrome-for-testing"]
      : ["--host-dir", join(profile, "NativeMessagingHosts")]),
  );
  expect(registration.code).toBe(0);
  configuration = dirname(String(registration.body.config));
  const common = join(configuration, "common.toml");
  const current = readFileSync(common, "utf8");
  expect(current).toContain("frameIntervalMs = 500");
  writeFileSync(common, current.replace("frameIntervalMs = 500", "frameIntervalMs = 450"));
  const manifest = String(registration.body.manifest);
  const registered = JSON.parse(readFileSync(manifest, "utf8"));
  expect(registered.allowed_origins).toEqual([
    `chrome-extension://${extensionId}/`,
    "chrome-extension://lpnfnhkdjamhnoknoohhmjfhhjkeofio/",
  ]);
  writeFileSync(manifest, JSON.stringify({ ...registered, path: wrapper }));
  // Downloads go to the profile's own folder under the names sites suggest, as in the owner's
  // browser, never into the home of whoever runs the tests.
  mkdirSync(join(profile, "Default"), { recursive: true });
  mkdirSync(downloadsFolder, { recursive: true });
  writeFileSync(
    join(profile, "Default", "Preferences"),
    JSON.stringify({
      download: { default_directory: downloadsFolder, prompt_for_download: false },
      savefile: { default_directory: downloadsFolder },
    }),
  );
  observer = await launchObserver();
  const port = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0];
  defaults = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  await (await defaults.newBrowserCDPSession()).send("Browser.setDownloadBehavior", {
    behavior: "default",
  });
  // Only the setting is needed; the client itself would watch every tab beside the observer.
  await defaults.close();
  // The observer stays passive: Playwright would otherwise dismiss every
  // dialog on pages it watches and race the agent's own handler.
  for (const page of observer.pages()) page.on("dialog", () => undefined);
  observer.on("page", (page) => page.on("dialog", () => undefined));
  // Consent is an explicit owner action in this isolated fixture only. Older comparison
  // bundles predate this flow and are left unchanged.
  if (JSON.parse(readFileSync(join(installed, "manifest.json"), "utf8")).version !== "0.2.3") {
    const consent = await observer.newPage();
    await consent.goto(`chrome-extension://${extensionId}/popup.html`);

    for (const language of ["en", "ru", "kk", "ar", "zh-CN"]) {
      await consent.evaluate(
        (popupLanguage) => chrome.storage.local.set({ popupLanguage }),
        language,
      );
      await consent.reload();
      await consent.waitForFunction(
        (language) =>
          document.documentElement.lang === language && document.body.dataset.consent === "true",
        language,
      );
      await consent.evaluate(async () => {
        // Flush the translated layout so this language's font faces are requested before
        // awaiting readiness; a previously resolved promise could leave fallback metrics.
        document.body.getBoundingClientRect();
        await document.fonts.ready;
      });
      await consent.bringToFront();
      expect(
        await consent.evaluate(() => document.body.scrollHeight),
        `${language} disclosure height`,
      ).toBeLessThanOrEqual(600);
      // The popup must also fit while a local font is unavailable or still loading.
      await consent.evaluate(() => {
        document.body.style.fontFamily = "Arial, sans-serif";
      });
      try {
        expect(
          await consent.evaluate(() => document.body.scrollHeight),
          `${language} fallback-font disclosure height`,
        ).toBeLessThanOrEqual(600);
      } finally {
        await consent.evaluate(() => document.body.style.removeProperty("font-family"));
      }
      if (process.env.NDDEV_BROWSERUSE_E2E_SHOTS)
        await consent.locator("body").screenshot({
          path: join(process.env.NDDEV_BROWSERUSE_E2E_SHOTS, `consent-${language}.png`),
        });
    }
    await consent.locator("select[data-language]").selectOption("en");
    await consent.locator('[data-consent-profile="full"]').click();
    await consent.waitForFunction(() => document.body.dataset.consent === "false");
    await consent.close();
  }
  // The host binds its sockets before the extension's hello arrives; scenarios start once the
  // host reports the connected extension, which takes longer on slower or loaded runners.
  // The host's own answer decides: a presence check never saw the control socket on Windows.
  // On a hosted macOS runner with every core loaded, Chrome took over 45 s to start the host.
  const connected = Date.now() + 120_000;
  while ((await cli("status")).body.enabled !== true) {
    if (Date.now() > connected)
      throw new Error("the extension did not connect to its host in 120 s");
    await Bun.sleep(100);
  }
}, 180_000);

function launchObserver(restore = false): Promise<BrowserContext> {
  return launchFixture(profile, {
    executablePath: chromeExecutable,
    headless: process.env.NDDEV_BROWSERUSE_TEST_HEADED !== "1",
    env,
    // The owner's browser keeps the back-forward cache; Playwright turns it off by default.
    ignoreDefaultArgs: ["--disable-back-forward-cache", "--disable-sync"],
    viewport: null,
    args: [
      "--remote-debugging-port=0",
      "--enable-local-sync-backend",
      `--local-sync-backend-dir=${join(root, "loopback-sync")}`,
      "--window-size=800,800",
      `--disable-extensions-except=${installed},${foreign}`,
      `--load-extension=${installed},${foreign}`,
      ...(restore ? ["--restore-last-session"] : []),
      ...(process.env.NDDEV_BROWSERUSE_E2E_DIAGNOSTICS === "1" ? ["--enable-logging=stderr"] : []),
    ],
  });
}

afterAll(async () => {
  await defaults?.close().catch(() => undefined);
  await observer?.close().catch(() => undefined);
  fixture?.stop(true);
  // CI diagnostics: the host log carries event names and outcomes only, never page data.
  if (process.env.NDDEV_BROWSERUSE_E2E_DIAGNOSTICS === "1" && existsSync(hostLog)) {
    console.error(`host log:\n${readFileSync(hostLog, "utf8")}`);
  }
  rmSync(runtime, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

test("two automation extensions keep wheel and capture responsive in separate groups", async () => {
  const report = join(repository, ".nddev-reports", "browser-coexistence.json");
  rmSync(report, { force: true });
  const build = (await cli("status")).body;
  const host = build.host as { version?: string; commit?: string } | undefined;
  const target = await observer.newPage();
  const url = `${origin}/peer?independent`;
  await target.goto(url);
  await target.waitForFunction(() => Boolean(document.documentElement.dataset.peerExtension));
  const peerId = await target.evaluate(() => document.documentElement.dataset.peerExtension);
  const controller = await observer.newPage();
  await controller.goto(`chrome-extension://${peerId}/peer.html`);
  const tab = await controller.evaluate(async (url) => {
    const tab = (await chrome.tabs.query({})).find((tab) => tab.url === url);
    if (tab?.id === undefined) throw new Error("peer_target_missing");
    const group = await chrome.tabs.group({ tabIds: [tab.id] });
    await chrome.tabGroups.update(group, { title: "Independent peer fixture", color: "blue" });
    await chrome.debugger.attach({ tabId: tab.id }, "1.3");
    return tab.id;
  }, url);
  const probe = () =>
    controller.evaluate(async (tab) => {
      const timings: { phase: string; durationMs: number }[] = [];
      const command = async (method: string, params: object = {}) => {
        const started = performance.now();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            chrome.debugger.sendCommand({ tabId: tab }, method, params),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error(method)), 5000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
          timings.push({ phase: method, durationMs: Math.round(performance.now() - started) });
        }
      };
      await command("Runtime.evaluate", { expression: "scrollTo(0, 0)", returnByValue: true });
      await command("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: 80,
        y: 80,
        deltaX: 0,
        deltaY: 720,
      });
      const evaluated = (await command("Runtime.evaluate", {
        expression:
          "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(scrollY))))",
        awaitPromise: true,
        returnByValue: true,
      })) as { result?: { value?: number } } | undefined;
      const shot = (await command("Page.captureScreenshot")) as { data?: string } | undefined;
      return { scrollY: evaluated?.result?.value, screenshotBytes: shot?.data?.length, timings };
    }, tab);
  let during: Awaited<ReturnType<typeof probe>> | { error: string } = { error: "not_run" };
  try {
    // A second automation extension can keep a live preview while the agent wakes its own tab.
    await controller.evaluate(async (tab) => {
      chrome.debugger.onEvent.addListener((source, method, params) => {
        if (source.tabId === tab && method === "Page.screencastFrame" && params) {
          const sessionId: unknown = Reflect.get(params, "sessionId");
          if (typeof sessionId === "number")
            void chrome.debugger
              .sendCommand({ tabId: tab }, "Page.screencastFrameAck", { sessionId })
              .catch(() => undefined);
        }
      });
      await chrome.debugger.sendCommand({ tabId: tab }, "Page.startScreencast", {
        format: "jpeg",
        quality: 20,
        maxWidth: 320,
        maxHeight: 240,
        everyNthFrame: 1,
      });
    }, tab);
    const before = await probe();
    expect(before.scrollY).toBeGreaterThan(0);
    expect(before.screenshotBytes).toBeGreaterThan(32);
    await opened("coexistence");
    const agent = await run(
      "coexistence",
      `state.page = await context.newPage(); await state.page.goto("${origin}/peer?agent"); return await snapshot({ page: state.page })`,
    );
    expect(agent.code).toBe(0);
    try {
      during = await probe();
    } catch (error) {
      const phases = ["Runtime.evaluate", "Input.dispatchMouseEvent", "Page.captureScreenshot"];
      during = {
        error:
          phases.find((phase) => error instanceof Error && error.message.includes(phase)) ??
          "peer_connection",
      };
    }
    const own = await run(
      "coexistence",
      "await state.page.mouse.move(80, 80); await state.page.mouse.wheel(0, 400); await state.page.waitForFunction(() => scrollY > 0, undefined, { timeout: 4000 }); const shot = await state.page.screenshot(); const scrollY = await state.page.evaluate(() => window.scrollY); return JSON.stringify({ scrollY, screenshotBytes: shot.length })",
      "--timeout",
      "6000",
    );
    const ownValue =
      own.code === 0
        ? (JSON.parse(String(own.body.value)) as { scrollY: number; screenshotBytes: number })
        : undefined;
    await cli("session", "close", "coexistence");
    const after = await probe();
    mkdirSync(join(repository, ".nddev-reports"), { recursive: true });
    writeFileSync(
      report,
      JSON.stringify(
        {
          browser: observer.browser()?.version(),
          headed: process.env.NDDEV_BROWSERUSE_TEST_HEADED === "1",
          peerPreview: true,
          extension: build.extension,
          host: { version: host?.version, commit: host?.commit },
          before,
          during,
          after,
          agent: { code: own.code, ...ownValue },
        },
        null,
        2,
      ),
    );
    expect(during).not.toHaveProperty("error");
    if ("scrollY" in during) {
      expect(during.scrollY).toBeGreaterThan(0);
      expect(during.screenshotBytes).toBeGreaterThan(32);
    }
    expect(after.scrollY).toBeGreaterThan(0);
    expect(after.screenshotBytes).toBeGreaterThan(32);
    expect(own.code).toBe(0);
    expect(ownValue?.scrollY).toBeGreaterThan(0);
    expect(ownValue?.screenshotBytes).toBeGreaterThan(32);
  } finally {
    await cli("session", "close", "coexistence");
    await controller
      .evaluate((tab) => chrome.debugger.detach({ tabId: tab }), tab)
      .catch(() => undefined);
    await controller.close();
    await target.close();
  }
}, 60_000);

test("the connected extension reports enabled control", async () => {
  const status = await cli("status");
  expect(status.code).toBe(0);
  expect(status.body.enabled).toBe(true);
  expect(String(status.body.browser).startsWith("Chrome/")).toBe(true);
});

test("an embedding client discovers capabilities without starting a browser session", async () => {
  const before = (await cli("session", "list")).body;
  const reply = await cli("capabilities");
  expect(reply.code).toBe(0);
  expect(reply.body).toMatchObject({
    protocol: 2,
    browser_ready: true,
    owned_sessions: true,
    cancellation: true,
    drained_close: true,
    group_control: true,
    terminal_groups: true,
    durable_ownership: true,
    orphan_cleanup: true,
    idle_timeout_ms: 300000,
    max_sessions: 8,
    max_tabs: 32,
    max_execution_ms: 25000,
  });
  expect((await cli("session", "list")).body).toEqual(before);
});

test("the executor receives validated operator limits from its own host", async () => {
  const project = "configuration";
  await opened(project);
  try {
    const result = await run(
      project,
      `const settings = await importModule(${JSON.stringify(join(dirname(executorSource), "agent/settings.ts"))}); return settings.executorSettings.recorder.frameIntervalMs`,
    );
    expect(result.body.failure).toBeNull();
    expect(result.body.value).toBe("450");
  } finally {
    await cli("session", "close", project, "--close-tabs");
  }
});

test("agent code acts in its own tab and the browser shows the result", async () => {
  expect((await opened("acceptance")).body).toMatchObject({ project: "acceptance" });
  const before = requests;
  const result = await run(
    "acceptance",
    `state.page = await context.newPage(); await state.page.goto("${origin}/"); await state.page.getByRole("button", { name: "Increment" }).click(); return await state.page.locator("#c").textContent()`,
    "--timeout",
    "20000",
  );
  expect(result.code).toBe(0);
  expect(result.body.value).toBe("1");
  expect(tabs(result)).toEqual([expect.objectContaining({ url: `${origin}/` })]);
  expect(requests).toBeGreaterThan(before);
  const page = await observed("/");
  expect(await page?.locator("#c").textContent()).toBe("1");
});

// Chrome draws a tab nobody looks at about once a second, and a click waits for two frames; the
// extension keeps an agent tab drawn while the agent works in it, so actions answer at once.
test("actions in a background agent tab answer at once", async () => {
  const result = await run(
    "acceptance",
    `const page = await context.newPage(); await page.setContent('<button id="b">B</button><input id="i">');
     const time = async (f) => { const t = Date.now(); await f(); return Date.now() - t; };
     await page.click("#b"); await page.waitForTimeout(1500);
     const clicks = []; for (let i = 0; i < 5; i++) clicks.push(await time(() => page.click("#b")));
     const fills = []; for (let i = 0; i < 5; i++) fills.push(await time(() => page.fill("#i", "x" + i)));
     await page.close(); return JSON.stringify({ clicks, fills })`,
    "--timeout",
    "25000",
  );
  const times = JSON.parse(String(result.body.value)) as { clicks: number[]; fills: number[] };
  // A throttled tab takes one to two seconds for every click and fill, so the typical action of
  // five decides; a loaded hosted runner can stall any single one past a second.
  const median = (values: number[]) => [...values].sort((a, b) => a - b)[2] ?? 0;
  expect({
    ...times,
    click: median(times.clicks) < 400,
    fill: median(times.fills) < 400,
  }).toMatchObject({
    click: true,
    fill: true,
  });
});

test("owner tabs stay outside the agent session", async () => {
  const owner = await observer.newPage();
  await owner.goto(`${origin}/owner`);
  const result = await run("acceptance", "context.pages().map((page) => page.url())");
  expect(result.body.value).not.toContain("/owner");
  expect(tabs(result).map((tab) => tab.url)).not.toContain(`${origin}/owner`);
  expect(owner.url()).toBe(`${origin}/owner`);
});

test("session state and the aria snapshot are available between runs", async () => {
  expect((await run("acceptance", "state.value = 41")).code).toBe(0);
  expect((await run("acceptance", "state.value + 1")).body.value).toBe("42");
  const snapshot = await run("acceptance", "snapshot(state.page)");
  expect(snapshot.body.value).toContain('button "Increment"');
});

test("a replaced document refuses an outdated expectation", async () => {
  const [first] = tabs(await run("acceptance", "1"));
  if (!first) throw new Error("agent tab is missing");
  const reloaded = await run("acceptance", "await state.page.reload(); return 'reloaded'");
  const [current] = tabs(reloaded);
  if (!current) throw new Error("agent tab is missing");
  expect(current.document).not.toBe(first.document);
  const stale = await run("acceptance", "1", "--expect", `${first.target}:${first.document}`);
  expect(stale).toEqual({ code: 2, body: expect.objectContaining({ error: "stale_document" }) });
  const fresh = await run("acceptance", "2", "--expect", `${current.target}:${current.document}`);
  expect(fresh.body.value).toBe("2");
});

test("owner links, popup windows and tabs moved into the group never become agent targets", async () => {
  const project = "strict-ownership";
  await opened(project);
  const initial = await run(
    project,
    `const page = await context.newPage(); await page.goto("${origin}/?strict"); return page.url()`,
  );
  expect(initial.body.value).toBe(`${origin}/?strict`);
  const source = await observed("/?strict");
  if (!source) throw new Error("missing agent tab");
  const foreign = [];
  for (const selector of ["#link", "#window"]) {
    const [page] = await Promise.all([observer.waitForEvent("page"), source.click(selector)]);
    await page.waitForLoadState();
    foreign.push(page);
  }
  const owner = await observer.newPage();
  foreign.push(owner);
  await owner.goto(`${origin}/?owner-grouped`);
  const inspector = await observer.newPage();
  await inspector.goto(`chrome-extension://${extensionId}/popup.html`);
  const placement = () =>
    inspector.evaluate(
      async ({ opener, grouped, popup }) => {
        const { tabs } = (
          globalThis as unknown as {
            chrome: {
              tabs: {
                query(info: object): Promise<{ id?: number; groupId: number; windowId: number }[]>;
                group(options: { tabIds: number[]; groupId: number }): Promise<number>;
              };
            };
          }
        ).chrome;
        const [agent] = await tabs.query({ url: opener });
        const [other] = await tabs.query({ url: grouped });
        const [window] = await tabs.query({ url: popup });
        if (!agent || other?.id === undefined || !window) throw new Error("missing fixture tab");
        if (other.groupId < 0) await tabs.group({ tabIds: [other.id], groupId: agent.groupId });
        return {
          agentWindow: agent.windowId,
          popupWindow: window.windowId,
          popupGroup: window.groupId,
        };
      },
      { opener: `${origin}/?strict`, grouped: owner.url(), popup: `${origin}/target?window` },
    );
  try {
    const position = await placement();
    expect(position.popupGroup).toBe(-1);
    expect(position.popupWindow).not.toBe(position.agentWindow);
    const visible = await run(
      project,
      "return JSON.stringify(context.pages().map(page => page.url()))",
    );
    expect(JSON.parse(String(visible.body.value))).toEqual([`${origin}/?strict`]);
    expect((await cli("session", "close", project)).code).toBe(0);
    expect(source.isClosed()).toBe(true);
    for (const page of foreign) expect(page.isClosed()).toBe(false);
  } finally {
    await cli("session", "close", project);
    await inspector.close();
    for (const page of foreign) await page.close().catch(() => undefined);
  }
});

test("an unmarked legacy-looking group appears for owner review without being adopted", async () => {
  const owner = await observer.newPage();
  const inspector = await observer.newPage();
  await owner.goto(`${origin}/?legacy-owner`);
  await inspector.goto(`chrome-extension://${extensionId}/popup.html`);
  try {
    await inspector.evaluate(async (url) => {
      const [tab] = await chrome.tabs.query({ url });
      if (tab?.id === undefined) throw new Error("missing owner tab");
      const group = await chrome.tabs.group({ tabIds: [tab.id] });
      await chrome.tabGroups.update(group, { color: "cyan", title: "figma32" });
    }, owner.url());
    const review = {
      project: "figma32",
      tabs: 1,
      executor: false,
      ownership: "owner_unknown",
      notice: "Owner unknown; for the owner to review.",
    };
    expect((await cli("session", "list")).body).toContainEqual(review);
    await opened("figma32");
    const pages = await run("figma32", "return context.pages().length");
    expect(pages.body.value).toBe("0");
    expect(await cli("session", "close", "figma32")).toEqual({
      code: 0,
      body: { closed: "figma32" },
    });
    expect(owner.isClosed()).toBe(false);
    expect((await cli("session", "list")).body).toContainEqual(review);
  } finally {
    await cli("session", "close", "figma32");
    await inspector.close();
    await owner.close();
  }
});

test("the agent answers JavaScript dialogs", async () => {
  const result = await run(
    "acceptance",
    `const page = await context.newPage(); await page.goto("${origin}/dialog"); page.once("dialog", (dialog) => dialog.accept()); await page.click("#ask"); return await page.locator("#answer").textContent()`,
    "--timeout",
    "20000",
  );
  expect(result.body.value).toBe("accepted");
  expect(await (await observed("/dialog"))?.locator("#answer").textContent()).toBe("accepted");
});

test("keyboard input and file uploads reach the page", async () => {
  const upload = join(area("acceptance"), "upload.txt");
  writeFileSync(upload, "example");
  const result = await run(
    "acceptance",
    `const page = await context.newPage(); await page.goto("${origin}/form"); await page.locator("#text").pressSequentially("typed"); await page.setInputFiles("#file", ${JSON.stringify(upload)}); return [await page.locator("#echo").textContent(), await page.locator("#picked").textContent()].join(" ")`,
    "--timeout",
    "20000",
  );
  expect(result.body.value).toBe("typed upload.txt:7");
});

test("network interception and cross-origin frames work in agent tabs", async () => {
  const result = await run(
    "acceptance",
    `const page = await context.newPage(); await page.route("**/api", (route) => route.fulfill({ body: "intercepted" })); await page.goto("${origin}/fetch"); await page.click("#load"); await page.locator("#out", { hasText: "intercepted" }).waitFor(); const frames = await context.newPage(); await frames.goto("${origin}/frame"); await frames.frameLocator("iframe").locator("#inner").click(); return [await page.locator("#out").textContent(), await frames.frameLocator("iframe").locator("#inner").textContent()].join(" ")`,
    "--timeout",
    "20000",
  );
  expect(result.body.value).toBe("intercepted inside");
  const frame = (await observed("/frame"))
    ?.frames()
    .find((candidate) => candidate.url().endsWith("/inner"));
  expect(await frame?.locator("#inner").textContent()).toBe("inside");
  // A frame's snapshot works whether the frame shares the page's process or not.
  const snapped = await run(
    "acceptance",
    `const page = context.pages().find((candidate) => candidate.url().endsWith("/frame")); const frame = page.frames().find((candidate) => candidate.url().endsWith("/inner")); return await snapshot({ frame })`,
    "--timeout",
    "15000",
  );
  expect(snapped.body.value).toContain("inside");
  expect(snapped.body.value).not.toContain("[cursor=pointer]");
});

// What a snapshot line or a shown ref names is the element an action reaches: equal locators by
// their nth, a part's and a frame's locators inside it, and the refs of a frame of another
// process and of a labeled screenshot through the frames they are of.
test("snapshot locators and shown refs reach the element their line shows", async () => {
  const result = await run(
    "acceptance",
    `const page = await context.newPage(); await page.goto("${origin}/refs");
    const same = page.frames().find((frame) => frame.url().endsWith("/inner"));
    await same.locator("#inner").waitFor();
    const out = () => page.locator("#out").textContent();
    const seen = [];
    const whole = await snapshot({ page });
    seen.push(whole.includes('role=button[name="Save"i] >> nth=1'));
    await page.locator('role=button[name="Save"i] >> nth=1').click();
    seen.push(await out());
    const part = await snapshot({ page, locator: page.locator("#first") });
    seen.push(part.includes("Locators are inside the locator") && !part.includes("nth="));
    await page.locator("#first").locator('role=button[name="Save"i]').click();
    seen.push(await out());
    const framed = await snapshot({ frame: same });
    seen.push(framed.includes("Locators are inside the frame") && framed.includes('[id="inner"]'));
    await same.locator('[id="inner"]').click();
    seen.push(await same.locator("#inner").textContent());
    // A part inside a frame, named through the page or through the frame, shows that part only.
    for (const part of [page.frameLocator("#same").locator("body"), same.locator("#inner")]) {
      const view = await snapshot(part);
      seen.push(view.includes('[id="inner"]') && !view.includes("Save"));
    }
    const shot = await screenshotWithAccessibilityLabels({ page });
    const labels = [...shot.matchAll(/button "Save" \\[ref=([^\\]]+)\\]/g)].map((found) => found[1]);
    await snapshot({ page, showDiffSinceLastCall: false });
    await ref({ page, ref: labels[1] }).click();
    seen.push(labels.length, await out());
    const far = await context.newPage(); await far.goto("${origin}/frame");
    const other = far.frames().find((frame) => frame.url().endsWith("/inner"));
    await other.locator("#inner").waitFor();
    // A part inside a frame of another process: Playwright's snapshot of that part, whose refs
    // enter the frame.
    for (const part of [far.frameLocator("iframe").locator("body"), other.locator("#inner")]) {
      const view = await snapshot(part);
      seen.push(/button "Inner" \\[ref=/.test(view) && !view.includes("iframe"));
    }
    const remote = await snapshot({ frame: other });
    const shown = remote.match(/button "Inner" \\[ref=([^\\]]+)\\]/)?.[1];
    seen.push(Boolean(shown));
    await ref({ page: far, ref: shown }).click();
    seen.push(await other.locator("#inner").textContent());
    await page.close(); await far.close();
    return seen.join(" ")`,
    "--timeout",
    "25000",
  );
  expect(result.body.value).toBe(
    "true second true first true inside true true 2 second true true true inside",
  );
});

// A <summary>, which Playwright's role engine has no role for, shows a locator that opens its
// details; a line is indented only by the lines shown above it.
test("summary lines show locators that open their details", async () => {
  const result = await run(
    "acceptance",
    `const page = await context.newPage(); await page.goto("${origin}/disclosure");
    const shown = await snapshot({ page });
    const interactive = await snapshot({ page, interactiveOnly: true, showDiffSinceLastCall: false });
    const start = shown.match(/- disclosuretriangle (summary >> .*)$/m)?.[1];
    const language = shown.match(/- disclosuretriangle (summary\\[aria-label=.*)$/m)?.[1];
    await page.locator(start).click();
    await page.locator(language).click();
    const open = await page.evaluate(() => [...document.querySelectorAll("details")].map((details) => details.open));
    await page.close();
    return JSON.stringify({ shown, interactive, start, language, open })`,
    "--timeout",
    "20000",
  );
  const seen = JSON.parse(String(result.body.value ?? "{}")) as {
    shown: string;
    interactive: string;
    start: string;
    language: string;
    open: boolean[];
  };
  expect(seen.start).toBe('summary >> internal:has-text="Where should I start?"s');
  expect(seen.language).toBe('summary[aria-label="Language: EN"]');
  expect(seen.open).toEqual([true, true]);
  expect(seen.interactive).toContain(seen.start);
  const depths = seen.shown
    .split("\n")
    .filter((line) => line.trimStart().startsWith("- "))
    .map((line) => line.length - line.trimStart().length);
  expect(depths[0]).toBe(0);
  for (const [index, depth] of depths.entries()) {
    expect(depth).toBeLessThanOrEqual((depths[index - 1] ?? 0) + 2);
  }
});

// Only a person passes a bot check: agent code finds it, hands it to the owner through a Chrome
// notification and sees it solved, without acting inside it.
test("bot checks are reported and handed to the owner", async () => {
  const result = await run(
    "acceptance",
    `const page = await context.newPage();
     await page.route((url) => ["challenges.cloudflare.com", "www.google.com"].includes(url.hostname), (route) => route.fulfill({ contentType: "text/html", body: "<p>check</p>" }));
     await page.goto("${origin}/check");
     await page.frameLocator("iframe").first().locator("p").waitFor();
     const before = await checks(page);
     const notified = await notifyOwner(page, "Pass the check on the fixture");
     await page.evaluate(() => { document.getElementsByName("cf-turnstile-response")[0].value = "passed"; });
     const after = await checks(page);
     const cleared = await clearOwner(page);
     return JSON.stringify({ before, notified: notified.notification.startsWith("owner:"), after, cleared })`,
    "--timeout",
    "20000",
  );
  expect(JSON.parse(String(result.body.value))).toEqual({
    before: [{ vendor: "cloudflare", solved: false }],
    notified: true,
    after: [{ vendor: "cloudflare", solved: true }],
    cleared: {},
  });
});

// The agent helpers: load detection, snapshots with refs, searches and diffs, page logs, element
// inspection, and the page errors and new tabs reported with a result.
test("agent helpers observe a page and report its errors", async () => {
  await opened("helpers");
  try {
    await helpers();
  } finally {
    await cli("session", "close", "helpers", "--close-tabs");
  }
});

async function helpers(): Promise<void> {
  const result = await run(
    "helpers",
    `const page = await context.newPage(); state.page = page; await page.goto("${origin}/helpers");
     const loaded = await waitForPageLoad({ page, timeout: 5000 });
     const first = await snapshot({ page });
     const again = await snapshot({ page });
     const found = await snapshot({ page, search: /button/ });
     const save = first.match(/- button "Save" (\\[id="save"\\])/)[1];
     // Snapshot lines show locators, not refs, so a ref still means Playwright's own.
    const ref = refToLocator({ ref: "e1", page });
     await page.locator(save).click();
     const changed = await snapshot({ page });
     const logs = getLatestLogs({ page, sinceLastCall: true });
     const none = getLatestLogs({ page, sinceLastCall: true });
     const box = await inspect({ locator: page.locator("#box") });
     const input = await inspect({ locator: page.locator("#name") });
     await page.click("#fail"); await page.waitForTimeout(500);
     return JSON.stringify({ loaded: loaded.success, first, again, found, changed, logs, none, box, input, save, ref })`,
    "--timeout",
    "20000",
  );
  const notices = result.body.notices as string[];
  const seen = JSON.parse(String(result.body.value ?? "{}")) as Record<string, string | boolean>;
  expect(seen.loaded).toBe(true);
  expect(String(seen.first).startsWith(`URL: ${origin}/helpers\n\n`)).toBe(true);
  expect(seen.again).toBe(`URL: ${origin}/helpers\n\nNo changes since last call`);
  // Interactive lines carry a Playwright locator; short refs name the same elements.
  expect(seen.found).toContain('button "Save" [id="save"]');
  expect(seen.save).toBe('[id="save"]');
  expect(seen.ref).toBe("aria-ref=e1");
  expect(seen.changed).toContain("+ ");
  expect(seen.changed).toContain('"Saved"');
  expect(seen.logs).toContain("[log] loaded helpers");
  // An array, empty when nothing is new.
  expect(JSON.stringify(seen.none)).toBe("[]");
  expect(seen.box).toMatch(/Scroll Y: size=\d+ client=50 overflowing=true/);
  expect(seen.input).toContain('Input: value="x"');
  expect(seen.input).toContain("Aria: aria-label=Name");
  expect(notices.some((line) => line.startsWith("[PAGE ERROR]") && line.includes("boom"))).toBe(
    true,
  );
}

// Content helpers: cleaned HTML, the article as text, a labeled screenshot and its smaller copy,
// and a stable locator string.
test("content helpers read a page and label its interactive elements", async () => {
  await opened("content");
  try {
    await content();
  } finally {
    await cli("session", "close", "content", "--close-tabs");
  }
});

async function content(): Promise<void> {
  const resize = Bun.which("ffmpeg") !== null;
  const result = await run(
    "content",
    `const page = await context.newPage(); await page.goto("${origin}/article");
     const html = await getCleanHTML({ locator: page.locator("article") });
     const text = await getPageMarkdown({ page });
     const shot = await screenshotWithAccessibilityLabels({ page });
     const path = shot.match(/^Screenshot: (\\S+)/)[1];
     const small = ${resize} ? await resizeImageForAgent({ input: path, maxDimension: 320 }) : "";
     const go = await getLocatorStringForElement(page.locator("#go"));
     const listing = await context.newPage(); await listing.goto("${origin}/listing");
     const list = await getPageMarkdown({ page: listing });
     const table = await getCleanHTML({ locator: listing.locator("table") });
     await listing.goto("${origin}/markdown");
     const docs = await getPageMarkdown({ page: listing, showDiffSinceLastCall: false });
     const linked = await getPageMarkdown({ page: listing, links: true, showDiffSinceLastCall: false });
     const part = await getPageMarkdown({ page: listing, locator: listing.locator("#part") });
     const map = await snapshot({ page: listing, outline: true });
     const mapped = String(map.match(/\\[(role=main[^\\]]*)\\]/)?.[1]);
     const region = await snapshot({ page: listing, locator: listing.locator(mapped), showDiffSinceLastCall: false });
     await listing.close();
     return JSON.stringify({ html, text, shot, path, small, go, list, table, docs, linked, part, map, region })`,
    "--timeout",
    "20000",
  );
  const seen = JSON.parse(String(result.body.value)) as Record<string, string>;
  expect(seen.html).toContain("<h1>");
  expect(seen.html).toContain('<button id="go">');
  expect(seen.html).not.toContain("script");
  expect(seen.text).toContain("Fixture heading");
  expect(seen.text).toContain("First. This paragraph");
  expect(seen.text).toContain("- One point");
  expect(seen.text).not.toContain("Home");
  // A sentence keeps its inline elements on its line; a table gives a line per row.
  expect(seen.html).toContain("<p>First. This paragraph");
  expect(seen.html).toContain("<li>One point");
  expect(seen.list).toContain("| Row 16 | Item 16 | 16 points |\n| Row 17 | Item 17 | 17 points |");
  // Markdown keeps the article's header, code with its language, tables, a box-less wrapper's
  // text and a shadow root's text with its slotted content. It leaves out navigation, the page
  // footer, buttons, hidden parts, footnote marks and, unless asked, link targets.
  const docs = String(seen.docs);
  expect(docs).toContain("# Install");
  expect(docs).toContain("By the docs team");
  expect(docs).toContain("Run `bun add example` as the docs say.");
  expect(docs).toContain("```js\nconst a = 1;\nconsole.log(a);\n```");
  expect(docs).toContain("| Name | Value |");
  expect(docs).toContain("| port | 8080 |");
  for (const shown of ["CONTENTS-TEXT", "SHADOW-TEXT", "SLOTTED-TEXT", "Only this part."]) {
    expect(docs).toContain(shown);
  }
  for (const left of [
    "Board",
    "Page footer",
    "Add card",
    "HIDDEN-TEXT",
    "ARIA-HIDDEN",
    "[1]",
    "](",
  ]) {
    expect(docs).not.toContain(left);
  }
  expect(String(seen.linked)).toContain(`[docs](${origin}/docs)`);
  expect(String(seen.part)).toContain("## Part");
  expect(String(seen.part)).toContain("Only this part.");
  expect(String(seen.part)).not.toContain("Install");
  // An outline maps the landmarks with a locator each; that locator reads the part.
  expect(String(seen.map)).toContain("- navigation [role=navigation]: 1 link");
  expect(String(seen.map)).toContain("- main [role=main]");
  expect(String(seen.map)).toContain('heading "Install"');
  expect(String(seen.region)).toContain('heading "Part"');
  expect(String(seen.region)).not.toContain("Board");
  expect(seen.table).toContain('<td><a href="/item/17">Item 17</a>');
  expect(seen.shot).toMatch(/^Screenshot: \S+\.jpg \([1-9]\d* labels\)/);
  expect(seen.shot).toContain('button "Go" [ref=');
  expect(seen.shot).not.toContain("[box=");
  expect(seen.path?.startsWith(area("content"))).toBe(true);
  expect(existsSync(seen.path ?? "")).toBe(true);
  if (resize) {
    expect(existsSync(seen.small ?? "")).toBe(true);
    expect(statSync(seen.small ?? "").size).toBeLessThan(statSync(seen.path ?? "").size);
  }
  expect(seen.go).toBe('getByRole("button", { name: "Go", exact: true })');
}

// A window that is occluded or not focused gets animation frames about once a second or not at
// all; a snapshot still reads the page at once instead of waiting for them.
test("a snapshot does not wait on animation frames the window does not get", async () => {
  await opened("frames");
  try {
    const result = await run(
      "frames",
      `const page = await context.newPage();
       await page.setContent('<main><h1>Frames</h1><button>Go</button></main>');
       await page.evaluate(() => { window.requestAnimationFrame = () => 0; });
       const started = Date.now();
       const view = await snapshot({ page });
       const spent = Date.now() - started;
       await page.close();
       return JSON.stringify({ spent, button: view.includes('role=button[name="Go"i]') })`,
      "--timeout",
      "15000",
    );
    const seen = JSON.parse(String(result.body.value)) as { spent: number; button: boolean };
    expect(seen.button).toBe(true);
    expect(seen.spent).toBeLessThan(1000);
  } finally {
    await cli("session", "close", "frames", "--close-tabs");
  }
});

// A locator that matches several elements fails with Playwright's strict mode error, which lists
// every match with a locator of its own; the result keeps that list.
test("a strict mode violation lists every match so the agent can pick one", async () => {
  await opened("strict");
  try {
    const result = await run(
      "strict",
      `const page = await context.newPage();
       await page.setContent('<div role="dialog"><button>From</button><button>Send</button><button>Discard</button></div>');
       await page.waitForFunction(() => document.querySelectorAll('[role="dialog"] button').length === 3, null, { timeout: 5000 });
       const choices = page.locator("[role=dialog] button");
       if (await choices.count() !== 3) throw new Error("strict fixture did not expose three matches");
       try { await choices.click({ timeout: 5000 }); return "clicked"; }
       finally { await page.close(); }`,
      "--timeout",
      "20000",
    );
    const text = String(result.body.output ?? "");
    expect(text).toContain("strict mode violation");
    expect(text).toContain("resolved to 3 elements");
    for (const name of ["From", "Send", "Discard"]) {
      expect(text).toContain(`getByRole('button', { name: '${name}' })`);
    }
  } finally {
    await cli("session", "close", "strict", "--close-tabs");
  }
});

test("commands larger than Chrome passes from a host reach the page, and a command beyond the bound is refused", async () => {
  await opened("large");
  try {
    const result = await run(
      "large",
      `const page = await context.newPage();
       try {
         await page.setContent("<p>" + "x".repeat(3_000_000) + "</p>");
         const content = await page.evaluate(() => document.body.textContent.length);
         const argument = await page.evaluate((text) => text.length, "y".repeat(2_000_000));
         await page.route("http://large.test/", (route) =>
           route.fulfill({ body: "<p>" + "z".repeat(3_000_000) + "</p>", contentType: "text/html" }));
         await page.goto("http://large.test/");
         const fulfilled = await page.evaluate(() => document.body.textContent.length);
         return [content, argument, fulfilled].join(" ");
       } finally { await page.close(); }`,
    );
    expect(result.body.value).toBe("3000000 2000000 3000000");
    // A command beyond the bound is refused (Playwright words a refused evaluation as a destroyed
    // context); the executor's connection, its pages and the session stay.
    const refused = await run(
      "large",
      `const page = await context.newPage();
       try { await page.evaluate((text) => text.length, "w".repeat(40_000_000)); return "evaluated"; }
       catch { return "refused " + (await page.evaluate(() => 6 * 7)); }
       finally { await page.close(); }`,
    );
    expect(refused.body.value).toBe("refused 42");
    expect((await run("large", "return 1 + 1")).body.value).toBe("2");
  } finally {
    await cli("session", "close", "large", "--close-tabs");
  }
}, 120_000);

test("oversized browser messages leave both agent sessions responsive", async () => {
  expect((await cli("status")).body.observation).toBe("full");
  const websocketBytes = 33 * 1_048_576;
  const sockets = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      if (server.upgrade(request)) return;
      return new Response("<!doctype html><title>WebSocket fixture</title>", {
        headers: { "content-type": "text/html" },
      });
    },
    websocket: {
      backpressureLimit: 64 * 1_048_576,
      open(socket) {
        socket.send("x".repeat(websocketBytes));
      },
    },
  });
  try {
    await opened("native-limit");
    await opened("native-peer");
    expect((await run("native-peer", "state.counter = 40; return state.counter")).body.value).toBe(
      "40",
    );
    const result = await run(
      "native-limit",
      `const page = await context.newPage();
       try {
         const intact = await page.evaluate(() => "x".repeat(2_000_000));
         if (intact.length !== 2_000_000) return "short reply";
         try {
           await page.evaluate(() => "x".repeat(40_000_000));
           return "unexpected large reply";
         } catch {
           return "refused " + (await page.evaluate(() => 6 * 7));
         }
       } finally { await page.close(); }`,
    );
    expect(result.body.value).toBe("refused 42");
    const received = await run(
      "native-limit",
      `const page = await context.newPage();
       try {
         await page.goto(${JSON.stringify(sockets.url.href)});
         return await page.evaluate(() => new Promise((resolve, reject) => {
           const socket = new WebSocket("ws://" + location.host);
           socket.onerror = () => reject(new Error("fixture WebSocket failed"));
           socket.onmessage = (event) => { socket.close(); resolve(event.data.length); };
         }));
       } finally { await page.close(); }`,
    );
    expect(received.body.value).toBe(String(websocketBytes));
    const journal = await plain("-s", "native-limit", "activity", "--type", "event-omitted");
    expect(journal.code).toBe(0);
    expect(JSON.parse(journal.stdout)).toMatchObject({
      type: "event-omitted",
      method: "Network.webSocketFrameReceived",
      tab: expect.any(Number),
      sizeClass: "over_native_limit",
      omitted: "too_large",
    });
    expect(journal.stdout).not.toContain("payloadData");
    expect((await run("native-peer", "return state.counter + 2")).body.value).toBe("42");
  } finally {
    await cli("session", "close", "native-limit", "--close-tabs");
    await cli("session", "close", "native-peer", "--close-tabs");
    sockets.stop(true);
  }
}, 120_000);

test("history navigation completes when the browser restores a page from its back-forward cache", async () => {
  await opened("history");
  try {
    const result = await run(
      "history",
      `const page = await context.newPage();
       try {
         await page.goto("${origin}/history/1");
         await page.evaluate(() => addEventListener("pageshow", (e) => { window.__restored = e.persisted; }));
         await page.click("text=next");
         await page.waitForURL(/history\\/2$/);
         await page.goBack({ timeout: 8000 });
         const back = await page.locator("h1").textContent();
         const restored = await page.evaluate(() => window.__restored === true);
         await page.goForward({ timeout: 8000 });
         const forward = await page.locator("h1").textContent();
         return [back, restored, forward].join(" ");
       } finally { await page.close(); }`,
    );
    expect(result.body.value).toBe("Page 1 true Page 2");
  } finally {
    await cli("session", "close", "history", "--close-tabs");
  }
});

test("pages an agent opens at once in a new session share its one agent group", async () => {
  await opened("parallel");
  try {
    const result = await run(
      "parallel",
      `const pages = await Promise.all(Array.from({ length: 6 }, () => context.newPage()));
       try {
         await Promise.all(pages.map((page, i) => page.goto("${origin}/history/" + i)));
         return (await Promise.all(pages.map((page) => page.locator("h1").textContent()))).join(",");
       } finally { await Promise.all(pages.map((page) => page.close())); }`,
    );
    expect(result.body.value).toBe("Page 0,Page 1,Page 2,Page 3,Page 4,Page 5");
  } finally {
    await cli("session", "close", "parallel", "--close-tabs");
  }
});

// Recordings: screencast frames to video through ffmpeg with a ghost cursor, and a demo cut that
// speeds up the time between executions. Skipped without ffmpeg.
test.skipIf(Bun.which("ffmpeg") === null)(
  "recordings capture agent work as video and a demo cut",
  async () => {
    await opened("recording");
    try {
      await recorded();
    } finally {
      await cli("session", "close", "recording", "--close-tabs");
    }
  },
  60_000,
);

async function recorded(): Promise<void> {
  const started = await run(
    "recording",
    `const page = await context.newPage(); state.page = page; await page.goto("${origin}/?recording");
     state.path = artifacts + "/work.mp4";
     await recording.start({ page, outputPath: state.path });
     await page.mouse.move(120, 80); await page.click("#inc"); await page.waitForTimeout(1200);
     return recording.isRecording({ page })`,
  );
  if (started.body.value !== "true") console.error("RECORDING", JSON.stringify(started.body));
  expect(started.body.value).toBe("true");
  expect(await (await observed("/?recording"))?.locator("#nddev-ghost-cursor").count()).toBe(1);
  const stopped = await run(
    "recording",
    `await state.page.click("#inc"); await state.page.waitForTimeout(600);
     state.result = await recording.stop({ page: state.page });
     return JSON.stringify(state.result)`,
  );
  const result = JSON.parse(String(stopped.body.value)) as {
    path: string;
    duration: number;
    size: number;
    executionTimestamps: { start: number; end: number }[];
  };
  expect(result.size).toBeGreaterThan(0);
  expect(result.executionTimestamps.length).toBeGreaterThanOrEqual(1);
  const seconds = (path: string) =>
    Number(
      Bun.spawnSync([
        "ffprobe",
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "csv=p=0",
        path,
      ]).stdout.toString(),
    );
  expect(seconds(result.path)).toBeGreaterThan(1);
  // The cut can outlast one execution, so it is kept in state and awaited.
  await run(
    "recording",
    `state.demo = createDemoVideo({ recordingPath: state.result.path, durationMs: state.result.duration, executionTimestamps: state.result.executionTimestamps, speed: 8 }); return 1`,
  );
  const demo = String(
    (await run("recording", "await state.demo", "--timeout", "20000")).body.value,
  );
  expect(existsSync(demo)).toBe(true);
  expect(seconds(demo)).toBeLessThan(seconds(result.path));

  // A page that never repaints still gets frames, and a resized viewport keeps one frame size.
  const still = await run(
    "recording",
    `const page = await context.newPage(); await page.setContent("<body style='background:#c33'>Static</body>");
     const path = artifacts + "/still.mp4";
     await recording.start({ page, outputPath: path });
     await page.waitForTimeout(400);
     await page.setViewportSize({ width: 640, height: 900 });
     await page.waitForTimeout(400);
     const done = await recording.stop({ page }); await page.close();
     return done.path`,
    "--timeout",
    "20000",
  );
  const probe = Bun.spawnSync([
    "ffprobe",
    "-v",
    "error",
    "-count_frames",
    "-show_entries",
    "stream=width,height,sample_aspect_ratio,nb_read_frames",
    "-of",
    "json",
    String(still.body.value),
  ]);
  const streams = JSON.parse(probe.stdout.toString()).streams as {
    width: number;
    height: number;
    sample_aspect_ratio?: string;
    nb_read_frames: string;
  }[];
  expect(streams).toHaveLength(1);
  expect(Number(streams[0]?.nb_read_frames)).toBeGreaterThan(0);
  expect(streams[0]?.sample_aspect_ratio ?? "1:1").toBe("1:1");
  expect((streams[0]?.width ?? 1) % 2).toBe(0);
}

// Recordings: a handle to keep, a manual clock that films only `wait(ms)`, a
// file that appears complete, other containers, another tab mid-recording, a viewport fitted to
// an aspect ratio and restored, and the page's own sound. Skipped without ffmpeg.
test.skipIf(Bun.which("ffmpeg") === null)(
  "recordings film the manual clock, move between tabs and keep the page's sound",
  async () => {
    await opened("filming");
    const probe = (path: string, entries: string) =>
      JSON.parse(
        Bun.spawnSync([
          "ffprobe",
          "-v",
          "error",
          "-show_entries",
          entries,
          "-of",
          "json",
          path,
        ]).stdout.toString(),
      ) as { format?: { duration?: string }; streams?: Record<string, unknown>[] };
    try {
      const manual = await run(
        "filming",
        `const fs = require("node:fs");
         const page = await context.newPage(); await page.goto("${origin}/?manual");
         const path = artifacts + "/manual.webm";
         const handle = await recording.start({ page, outputPath: path, clock: "manual" });
         const before = fs.existsSync(path);
         await page.waitForTimeout(1500);
         await handle.wait(1000);
         await page.waitForTimeout(800);
         const done = await handle.stop(); await page.close();
         return JSON.stringify({ before, path: done.path, clock: handle.clock, recording: handle.isRecording })`,
        "--timeout",
        "20000",
      );
      expect(manual.body).toMatchObject({ failure: null });
      const filmed = JSON.parse(String(manual.body.value));
      expect(filmed).toMatchObject({ before: false, clock: "manual", recording: false });
      const webm = probe(filmed.path, "format=duration:stream=codec_name");
      expect(Number(webm.format?.duration)).toBeGreaterThan(0.8);
      expect(Number(webm.format?.duration)).toBeLessThan(1.5);
      expect(webm.streams?.[0]?.codec_name).toBe("vp8");

      const moved = await run(
        "filming",
        `const first = await context.newPage(); await first.goto("${origin}/?first");
         const second = await context.newPage(); await second.goto("${origin}/linked");
         const inner = (page) => page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
         const size = await inner(first);
         const handle = await recording.start({ page: first, outputPath: artifacts + "/moved.mp4", aspectRatio: { width: 1, height: 1 } });
         const fitted = await inner(first);
         await first.waitForTimeout(600);
         await handle.setPage(second);
         const back = await inner(first);
         const square = await inner(second);
         await second.waitForTimeout(600);
         const done = await handle.stop();
         const after = await inner(second);
         await first.close(); await second.close();
         return JSON.stringify({ size, fitted, back, square, after, page: handle.page === second, path: done.path })`,
        "--timeout",
        "20000",
      );
      expect(moved.body).toMatchObject({ failure: null });
      const switched = JSON.parse(String(moved.body.value));
      expect(switched.fitted.width).toBe(switched.fitted.height);
      expect(switched.back).toEqual(switched.size);
      expect(switched.square.width).toBe(switched.square.height);
      expect(switched.after).toEqual(switched.size);
      expect(switched.page).toBe(true);
      const mp4 = probe(switched.path, "format=duration:stream=width,height");
      expect(Number(mp4.format?.duration)).toBeGreaterThan(1);
      expect(mp4.streams?.[0]?.width).toBe(mp4.streams?.[0]?.height);

      const sound = await run(
        "filming",
        `const page = await context.newPage(); await page.goto("${origin}/tone");
         const handle = await recording.start({ page, outputPath: artifacts + "/tone.mp4", audio: true });
         await page.click("#tone");
         await page.waitForTimeout(2000);
         const done = await handle.stop(); await page.close();
         return done.path`,
        "--timeout",
        "20000",
      );
      expect(sound.body).toMatchObject({ failure: null });
      const audio = probe(String(sound.body.value), "stream=codec_type,codec_name");
      expect(audio.streams?.map((stream) => stream.codec_type).sort()).toEqual(["audio", "video"]);
      const volume = Bun.spawnSync([
        "ffmpeg",
        "-hide_banner",
        "-i",
        String(sound.body.value),
        "-af",
        "volumedetect",
        "-f",
        "null",
        "-",
      ]).stderr.toString();
      const peak = Number(/max_volume: (-?[\d.]+) dB/.exec(volume)?.[1] ?? "-91");
      expect(peak).toBeGreaterThan(-30);
    } finally {
      await cli("session", "close", "filming", "--close-tabs");
    }
  },
  90_000,
);

// DevTools helpers over raw CDP: matched CSS rules, a live script edit, and a breakpoint with its
// local variables and an expression evaluated in the paused frame.
test("devtools helpers style, edit and debug an agent page", async () => {
  await opened("devtools");
  try {
    const result = await run(
      "devtools",
      `const page = await context.newPage(); await page.goto("${origin}/devtools");
       const cdp = await getCDPSession({ page });
       const styles = formatStylesAsText(await getStylesForLocator({ locator: page.locator("#card"), cdp }));
       const editor = createEditor({ cdp, page }); await editor.enable();
       const [rule] = await editor.grep({ regex: /color: rgb\\(1, 2, 3\\)/ });
       await editor.edit({ url: rule.url, oldString: "rgb(1, 2, 3)", newString: "rgb(9, 9, 9)" });
       const restyled = await page.evaluate(() => getComputedStyle(document.getElementById("card")).color);
       const [hit] = await editor.grep({ regex: /return 1;/ });
       const refused = await editor.edit({ url: hit.url, oldString: "return 1;", newString: "return 2;" }).then(() => "", (error) => error.message);
       await editor.override({ url: page.url(), oldString: "return 1;", newString: "return 2;" });
       await page.reload();
       const edited = await page.evaluate(() => answer());
       const dbg = createDebugger({ cdp: await getCDPSession({ page }) }); await dbg.enable();
       await dbg.setBreakpoint({ file: page.url(), line: 5 });
       const pending = page.evaluate(() => compute(21));
       for (let i = 0; i < 50 && !dbg.isPaused(); i++) await new Promise((done) => setTimeout(done, 50));
       const location = dbg.getLocation();
       const locals = await dbg.inspectLocalVariables();
       const tripled = await dbg.evaluate({ expression: "x * 3" });
       await dbg.resume();
       const computed = await pending;
       const react = await getReactComponentInfo({ locator: page.locator("#card") });
       return JSON.stringify({ styles, restyled, refused, edited, location, locals, tripled, computed, react })`,
      "--timeout",
      "20000",
    );
    const seen = JSON.parse(String(result.body.value)) as Record<string, unknown>;
    expect(seen.styles).toContain(".card");
    expect(seen.styles).toContain("color: rgb(1, 2, 3)");
    expect(seen.restyled).toBe("rgb(9, 9, 9)");
    expect(seen.refused).toContain("override()");
    expect(seen.edited).toBe(2);
    expect(seen.location).toMatchObject({ functionName: "compute", line: 5 });
    expect(seen.locals).toMatchObject({ x: "21" });
    expect(seen.tripled).toBe(63);
    expect(seen.computed).toBe(42);
    expect(seen.react).toBeNull();
  } finally {
    await cli("session", "close", "devtools", "--close-tabs");
  }
});

// The recorder: a person acts in an agent tab, and the agent reads Playwright's codegen of each
// action, the status message the page announced and a frame of the screen. A value typed into a
// password field is never kept, whatever its label says.
test("the recorder turns a person's actions in an agent tab into events and frames", async () => {
  await opened("recorder");
  try {
    const started = await run(
      "recorder",
      `const page = await context.newPage(); await page.goto("${origin}/record"); return JSON.stringify(await recorder.start())`,
    );
    expect(started.body).toMatchObject({ failure: null });
    expect(String(JSON.parse(String(started.body.value)).path).startsWith(area("recorder"))).toBe(
      true,
    );
    // The CLI's recorder commands are the helper's calls.
    const status = await plain("-s", "recorder", "recorder", "status");
    expect(status.code).toBe(0);
    expect(status.stdout).toContain("recordings");
    const tab = await observed("/record");
    await tab?.fill("#name", "Ada");
    await tab?.fill("#word", "hunter2");
    await tab?.click("#save");
    await tab?.locator("#name").press("Tab");
    await Bun.sleep(1500);
    const stopped = await run("recorder", `return JSON.stringify(await recorder.stop())`);
    expect(stopped.body).toMatchObject({ failure: null });
    expect(JSON.parse(String(stopped.body.value)).frames).toBeGreaterThan(0);
    const listed = await plain("-s", "recorder", "recorder", "events");
    expect(listed.code).toBe(0);
    expect(listed.stdout).not.toContain("hunter2");
    const events = listed.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const actions = events.filter((event) => event.type === "person-action");
    // Classification has a bounded deadline. A slow browser may conservatively redact a
    // normal field too; an unconfirmed field must never be assumed safe to retain.
    expect(actions.map((event) => [event.action, event.value ?? event.key ?? null])).toEqual([
      ["fill", expect.stringMatching(/^(?:Ada|\[redacted\])$/)],
      ["fill", "[redacted]"],
      ["click", null],
      ["press", "Tab"],
    ]);
    expect(String(actions[2]?.code)).toBe(
      "await page.getByRole('button', { name: 'Save' }).click();",
    );
    expect(String(actions[2]?.aria)).toContain('textbox "Name" [ref=e2]: Ada');
    expect(String(actions[2]?.aria)).toContain('textbox "Kennwort" [ref=e3]: [redacted]');
    expect(String(actions[1]?.code)).not.toContain("hunter2");
    expect(events.some((event) => event.type === "toast" && event.text === "Saved Ada")).toBe(true);
    const frame = await plain(
      "-s",
      "recorder",
      "recorder",
      "frame",
      String(actions[2]?.seq),
      "--offset",
      "1000",
    );
    expect(frame.code).toBe(0);
    expect(existsSync(frame.stdout.trim())).toBe(true);
    // The same reading in agent code.
    const inCode = await run(
      "recorder",
      `return (await recorder.events({ type: "person-action" })).split("\\n").length`,
    );
    expect(inCode.body.value).toBe("4");
    expect((await plain("-s", "recorder", "recorder", "status")).stdout).toBe(
      "[return value] null\n",
    );
    expect((await plain("-s", "recorder", "recorder", "pause")).code).toBe(2);
  } finally {
    await cli("session", "close", "recorder", "--close-tabs");
  }
});

test("the recorder redacts a fill whose field disappeared before classification", async () => {
  const project = "recorder-unknown";
  await opened(project);
  try {
    expect(
      (
        await run(
          project,
          `const page = await context.newPage(); await page.goto("${origin}/record?uncertain"); await recorder.start(); return "recording"`,
        )
      ).body.value,
    ).toBe("recording");
    const page = await observed("/record?uncertain");
    if (!page) throw new Error("recording fixture missing");
    await page.evaluate(() => {
      document.getElementById("name")?.addEventListener("input", (event) => {
        (event.currentTarget as Element).remove();
      });
    });
    await page.fill("#name", "unconfirmed-value");
    await page.waitForFunction(() => !document.getElementById("name"));
    let lines = "";
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      lines = (await plain("-s", project, "recorder", "events", "--type", "person-action")).stdout;
      if (lines.includes('"action":"fill"')) break;
      await Bun.sleep(100);
    }
    expect(lines).not.toContain("unconfirmed-value");
    const actions = lines
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ action: "fill", value: "[redacted]" });
    expect(actions[0]?.aria).toBeUndefined();
    expect((await run(project, "await recorder.stop(); return 'stopped'")).body.value).toBe(
      "stopped",
    );
  } finally {
    await cli("session", "close", project, "--close-tabs");
  }
});

// The owner starts and stops the recorder from the extension's popup, for the agent group of
// their tab; the agent then reads the steps.
test("the owner records their actions for the agent from the popup", async () => {
  await opened("showme");
  try {
    const opened = await run(
      "showme",
      `state.page = await context.newPage(); await state.page.goto("${origin}/record?owner"); return "ok"`,
    );
    expect(opened.body.value).toBe("ok");
    const popup = await observer.newPage();
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    const tab = await popup.evaluate(async (url) => {
      const tabs = (globalThis as unknown as { chrome: ChromeTabs }).chrome.tabs;
      return (await tabs.query({})).find((each) => each.url === url)?.id;
    }, `${origin}/record?owner`);
    await popup.goto(`chrome-extension://${extensionId}/popup.html?tab=${tab}`);
    await popup.waitForFunction(() => document.body.dataset.recording === "false");
    await popup.locator("#record").click();
    await popup.waitForFunction(() => document.body.dataset.recording === "true");
    const page = await observed("/record?owner");
    await page?.fill("#name", "Grace");
    await page?.click("#save");
    await Bun.sleep(1000);
    await popup.locator("#record").click();
    await popup.waitForFunction(() => document.body.dataset.recording === "false");
    expect(
      (await popup.locator("#recording").textContent())?.startsWith("Recorded 2 actions"),
    ).toBe(true);
    // Another tab of the owner is not an agent tab: the button says so.
    const own = await popup.evaluate(async () => {
      const tabs = (globalThis as unknown as { chrome: ChromeTabs }).chrome.tabs;
      return (await tabs.getCurrent())?.id;
    });
    await popup.goto(`chrome-extension://${extensionId}/popup.html?tab=${own}`);
    await popup.waitForFunction(() => document.body.dataset.recording === "error");
    expect(await popup.locator("#record").isDisabled()).toBe(true);
    await popup.close();
    const listed = await plain("-s", "showme", "recorder", "events");
    const actions = listed.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((event) => event.type === "person-action");
    expect(actions.map((event) => [event.action, event.value ?? null])).toEqual([
      ["fill", "Grace"],
      ["click", null],
    ]);
  } finally {
    await cli("session", "close", "showme", "--close-tabs");
  }
});

// A screenshot shows the page, not this module's ghost cursor; a labelled screenshot keeps its
// labels. A bare `page` says how to get one.
test("screenshots leave the ghost cursor out and a bare page says how to get one", async () => {
  const result = await run(
    "acceptance",
    `const page = await context.newPage(); await page.goto("${origin}/record");
     // A blank part of the page, so the pointer hovers nothing there.
     const clip = { x: 0, y: 300, width: 60, height: 60 };
     await page.evaluate(() => document.activeElement?.blur());
     const plain = await page.screenshot({ clip, type: "jpeg", quality: 100 });
     await ghostCursor.show({ page, style: "dot" });
     await page.mouse.move(30, 330);
     await page.waitForTimeout(400);
     const shown = await page.evaluate(() => getComputedStyle(document.getElementById("nddev-ghost-cursor")).display);
     const withCursor = await page.screenshot({ clip, type: "jpeg", quality: 100 });
     const after = await page.evaluate(() => [Boolean(document.getElementById("nddev-ghost-cursor")), Boolean(document.getElementById("nddev-screenshot-style"))]);
     await ghostCursor.hide({ page });
     await page.close();
     return JSON.stringify({ shown, same: plain.equals(withCursor), after })`,
    "--timeout",
    "20000",
  );
  expect(result.body).toMatchObject({ failure: null });
  expect(JSON.parse(String(result.body.value))).toEqual({
    shown: "block",
    same: true,
    after: [true, false],
  });
  const bare = await run("acceptance", "page.url()");
  expect(String(bare.body.output)).toContain("There is no global `page`");
});

// The ghost cursor shows each agent mouse action without a show(); it is the extension's, moved only by the agent's own input, and ghostCursor.hide turns it off.
test("the ghost cursor shows agent mouse actions until the agent hides it", async () => {
  const result = await run(
    "acceptance",
    `const page = await context.newPage(); await page.goto("${origin}/");
     const cursor = () => page.evaluate(() => { const host = document.getElementById("nddev-ghost-cursor"); return host === null ? "none" : typeof host.stop === "function" ? "executor" : "extension"; });
     // The extension's scripts live in their own world: the page sees none of their names.
     const hidden = await page.evaluate(() => ["__nddevContext", "__nddevContextTarget", "__nddevPins", "__nddevCursorOff"].filter((name) => name in globalThis));
     const before = await cursor();
     await page.click("#inc");
     await page.waitForTimeout(300);
     const clicked = await cursor();
     await ghostCursor.hide({ page });
     await page.click("#inc");
     await page.waitForTimeout(300);
     const off = await cursor();
     await ghostCursor.show({ page });
     await page.mouse.move(20, 20);
     const shown = await cursor();
     await page.close();
     return JSON.stringify({ hidden, before, clicked, off, shown })`,
    "--timeout",
    "20000",
  );
  expect(JSON.parse(String(result.body.value))).toEqual({
    hidden: [],
    before: "none",
    clicked: "extension",
    off: "none",
    shown: "executor",
  });
});

// The guide's performance recipes work through the extension: buffered web vitals, CDP counters,
// CPU throttling and measures of the agent's own steps.
test("the guide's performance recipes measure an agent page", async () => {
  const result = await run(
    "acceptance",
    `const page = await context.newPage(); await page.goto("${origin}/article");
     const vitals = await page.evaluate(() => new Promise((done) => {
       const [navigation] = performance.getEntriesByType("navigation");
       const seen = { load: navigation.loadEventEnd, observed: PerformanceObserver.supportedEntryTypes.includes("paint"), paints: {}, cls: 0 };
       // Paints come when Chrome draws a frame, which a busy machine or a background tab delays.
       new PerformanceObserver((list) => { for (const e of list.getEntries()) seen.paints[e.name] = e.startTime; if ("first-contentful-paint" in seen.paints) done(seen); }).observe({ type: "paint", buffered: true });
       setTimeout(() => done(seen), 3000);
     }));
     const cdp = await getCDPSession({ page });
     await cdp.send("Performance.enable");
     const metrics = Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
     await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
     await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
     const measured = await page.evaluate(() => { performance.mark("a"); let x = 0; for (let i = 0; i < 1e6; i++) x += i; performance.mark("b"); return performance.measure("work", "a", "b").duration >= 0; });
     await cdp.detach(); await page.close();
     // Whether a paint came in time depends on the machine and on whether the tab was shown; the
     // recipe's part is that the page's buffered paint entries are observable through the extension.
     return JSON.stringify({ load: vitals.load > 0, paint: vitals.observed, nodes: metrics.Nodes > 0, measured })`,
    "--timeout",
    "20000",
  );
  expect(result.body).toMatchObject({ failure: null });
  expect(JSON.parse(String(result.body.value))).toEqual({
    load: true,
    paint: true,
    nodes: true,
    measured: true,
  });
});

// Agent code loads modules, and reads the elements the owner pinned with right-click. The menu
// itself is browser chrome, so the pin is applied the way the extension applies it.
test("agent code loads modules and lists the elements the owner pinned", async () => {
  await opened("pins");
  try {
    writeFileSync(join(area("pins"), "helper.mjs"), "export const answer = 42;\n");
    const page = await run(
      "pins",
      `state.page = await context.newPage(); await state.page.goto("${origin}/helpers?pins"); return require("node:path").basename("/a/b.txt")`,
    );
    expect(page.body.value).toBe("b.txt");
    expect((await run("pins", `(await import("./helper.mjs")).answer`)).body.value).toBe("42");
    expect((await run("pins", `(await importModule("./helper.mjs")).answer`)).body.value).toBe(
      "42",
    );
    await (await observed("/helpers?pins"))?.click("#save", { button: "right" });
    const result = await run(
      "pins",
      `// The extension remembers the right-click in its own world, which the page cannot see.
       const visible = await state.page.evaluate(() => "__nddevContextTarget" in globalThis);
       await state.page.evaluate(() => { const target = document.getElementById("save"); target.setAttribute("data-nddev-pin", "1"); globalThis.nddevPinnedElem1 = target; });
       return JSON.stringify({ visible, pinned: await pinnedElements({ page: state.page }) })`,
    );
    const seen = JSON.parse(String(result.body.value)) as { visible: boolean; pinned: string };
    expect(seen.visible).toBe(false);
    const inspected = await run(
      "pins",
      `state.page = undefined; const found = await inspectPinnedElement(${JSON.stringify(`${origin}/helpers?pins`)}, "globalThis.nddevPinnedElem1"); return JSON.stringify({ html: found.outerHTML, page: state.page?.url() })`,
    );
    expect(JSON.parse(String(inspected.body.value))).toEqual({
      html: '<button id="save" onclick="this.textContent = \'Saved\'" data-nddev-pin="1">Save</button>',
      page: `${origin}/helpers?pins`,
    });
    expect(seen.pinned).toBe(
      'nddevPinnedElem1: locator("[data-nddev-pin=\\"1\\"]") = getByRole("button", { name: "Save", exact: true })',
    );
  } finally {
    await cli("session", "close", "pins", "--close-tabs");
  }
});

// Agent code has Node.js's common globals, a process it cannot stop or move, and intervals that
// stop with an aborted script.
test("agent code keeps its executor and its intervals end with an aborted script", async () => {
  await opened("globals");
  try {
    const kept = await run(
      "globals",
      `const refused = []; for (const name of ["exit", "chdir", "abort"]) { try { process[name](0); } catch (error) { refused.push(error.message.includes("not available")); } }
       return JSON.stringify({ refused, cwd: process.cwd() === artifacts, buffer: Buffer.from("ab").toString("hex"), id: typeof crypto.randomUUID(), timeout: AbortSignal.timeout(5) instanceof AbortSignal, alias: accessibilitySnapshot === snapshot })`,
    );
    expect(JSON.parse(String(kept.body.value))).toEqual({
      refused: [true, true, true],
      cwd: true,
      buffer: "6162",
      id: "string",
      timeout: true,
      alias: true,
    });
    // The executor is the same one: state from before is still there.
    expect((await run("globals", "state.ticks = 0; return 'set'")).body.value).toBe("set");
    const aborted = await run(
      "globals",
      "setInterval(() => { state.ticks += 1; }, 50); await new Promise((done) => setTimeout(done, 5000))",
      "--timeout",
      "1000",
    );
    expect(aborted.body.failure).toBe("aborted");
    const first = Number((await run("globals", "state.ticks")).body.value);
    await Bun.sleep(400);
    const later = Number((await run("globals", "state.ticks")).body.value);
    expect(first).toBeGreaterThan(5);
    expect(later).toBe(first);
  } finally {
    await cli("session", "close", "globals");
  }
});

// Chrome serves WebAuthn only to a focused page: a background agent tab is
// refused, and the agent must bring its tab to the front for a passkey step.
test("raw CDP sessions reach agent tabs, including a virtual authenticator", async () => {
  const result = await run(
    "acceptance",
    `const page = await context.newPage(); await page.goto("http://localhost:${fixture.port}/passkey");
     const outcome = page.locator("#outcome");
     const cdp = await context.newCDPSession(page);
     await cdp.send("WebAuthn.enable", { enableUI: false });
     const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
     const added = new Promise((done) => cdp.once("WebAuthn.credentialAdded", () => done("event")));
     await page.click("#register"); await outcome.filter({ hasText: /./ }).waitFor();
     const background = await outcome.textContent();
     await page.bringToFront();
     await page.click("#register"); await outcome.filter({ hasText: "registered" }).waitFor();
     await page.click("#signin"); await outcome.filter({ hasText: "signed-in" }).waitFor();
     const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
     const event = await added; await cdp.detach();
     return [background, await outcome.textContent(), credentials.length, event].join(" ")`,
    "--timeout",
    "20000",
  );
  expect(result.body.value).toBe("NotAllowedError signed-in 1 event");
});

test("detaching raw browser CDP sessions releases their children and capacity", async () => {
  await opened("raw-detach");
  try {
    const result = await run(
      "raw-detach",
      `const page = await context.newPage(); await page.goto("${origin}/");
       let detachedChildren = 0;
       for (let index = 0; index < 70; index++) {
         const root = await browser.newBrowserCDPSession();
         const version = await root.send("Browser.getVersion");
         if (!version.product.startsWith("Chrome/")) throw new Error("raw browser session unavailable");
         const { targetInfos } = await root.send("Target.getTargets");
         const owned = targetInfos.filter(target => target.type === "page");
         if (owned.length !== 1) throw new Error("expected one owned target");
         const [target] = owned;
         const { sessionId } = await root.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
         const nested = await root.send("Target.attachToBrowserTarget");
         root.on("Target.detachedFromTarget", event => { if (event.sessionId === sessionId || event.sessionId === nested.sessionId) detachedChildren++; });
         await root.detach();
         let refused = false;
         try { await root.send("Browser.getVersion"); }
         catch { refused = true; }
         if (!refused) throw new Error("closed browser session accepted a command");
       }
       return [detachedChildren, await page.title(), page.isClosed()].join(" ")`,
      "--timeout",
      "20000",
    );
    expect(result.body).toMatchObject({ failure: null, value: "140 Fixture false" });
    expect(result.code).toBe(0);
  } finally {
    await cli("session", "close", "raw-detach");
  }
});

test("a raw CDP session that enables Runtime learns the page's contexts", async () => {
  // Playwright enabled Runtime on the tab first; a later session must still be told the contexts.
  await opened("runtime");
  try {
    const result = await run(
      "runtime",
      `const page = await context.newPage(); await page.goto("${origin}/");
       const cdp = await getCDPSession({ page });
       const contexts = [];
       cdp.on("Runtime.executionContextCreated", ({ context }) => contexts.push(context.auxData?.isDefault));
       await cdp.send("Runtime.enable");
       const { result } = await cdp.send("Runtime.evaluate", { expression: "document.title" });
       await page.evaluate(() => document.title);
       await page.close();
       return [contexts.includes(true), result.value].join(" ")`,
      "--timeout",
      "10000",
    );
    expect(result.body.value).toBe("true Fixture");
    expect((await cli("session", "close", "runtime", "--close-tabs")).code).toBe(0);
  } finally {
    // A failure above must not leave this session's executor to the tests after it.
    await cli("session", "close", "runtime");
  }
});

test("screenshots preserve strict CSP without injecting document styles", async () => {
  await opened("csp");
  try {
    const openedPage = await run(
      "csp",
      `state.page = await context.newPage(); await state.page.goto("${origin}/strict-csp"); return true`,
    );
    expect(openedPage.body.value).toBe("true");
    const page = await observed("/strict-csp");
    expect(page).toBeDefined();
    if (!page) throw new Error("CSP fixture did not open");
    await page.evaluate(() => {
      const violations: string[] = [];
      Reflect.set(globalThis, "__captureCsp", violations);
      addEventListener(
        "securitypolicyviolation",
        (event) =>
          event instanceof SecurityPolicyViolationEvent &&
          violations.push(event.effectiveDirective),
      );
    });
    const captured = await run(
      "csp",
      `const cdp = await context.newCDPSession(state.page);
      try { const raw = await cdp.send("Page.captureScreenshot"); const normal = await state.page.screenshot(); return raw.data.length > 32 && normal.length > 32; }
      finally { await cdp.detach(); }`,
    );
    expect(captured.body.value).toBe("true");
    const violations = await page.evaluate(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      return Reflect.get(globalThis, "__captureCsp") as string[];
    });
    expect(violations).toEqual([]);
    // Positive control: the site's policy still rejects a real inline stylesheet.
    await page.evaluate(() => {
      const style = document.createElement("style");
      style.textContent = "body { color: red }";
      document.head.append(style);
    });
    await page.waitForFunction(
      () => (Reflect.get(globalThis, "__captureCsp") as string[]).length > 0,
    );
    expect(await page.evaluate(() => getComputedStyle(document.body).color)).not.toBe(
      "rgb(255, 0, 0)",
    );
  } finally {
    await cli("session", "close", "csp");
  }
});

test("screenshots are written inside the session area", async () => {
  const result = await run(
    "acceptance",
    `const page = context.pages().find((candidate) => candidate.url().endsWith("/form")); const path = artifacts + "/form.png"; await page.screenshot({ path }); return path`,
    "--timeout",
    "20000",
  );
  // Agent code joins with "/", which Windows accepts beside its own separator.
  const path = resolve(String(result.body.value));
  expect(path).toBe(join(area("acceptance"), "form.png"));
  expect([...readFileSync(path).subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
});

test("concurrent execution in one session is refused as busy", async () => {
  const slow = run(
    "acceptance",
    "await new Promise((done) => setTimeout(done, 2000)); return 'slow'",
  );
  await Bun.sleep(300);
  const second = await run("acceptance", "1");
  expect(second.body.error).toBe("busy");
  expect((await slow).body.value).toBe("slow");
});

test("a timeout aborts the script: its later action never happens and the state stays", async () => {
  const page = await observed("/");
  const before = await page?.locator("#c").textContent();
  expect((await run("acceptance", "state.kept = 7")).code).toBe(0);
  const result = await run(
    "acceptance",
    `console.log("started"); await new Promise((done) => setTimeout(done, 3000)); await state.page.click("#inc")`,
    "--timeout",
    "1000",
  );
  expect(result.code).toBe(1);
  expect(result.body.failure).toBe("aborted");
  expect(String(result.body.output)).toContain("[log] started");
  expect(String(result.body.output)).toContain("reached its deadline and was aborted");
  await Bun.sleep(3500);
  expect(await page?.locator("#c").textContent()).toBe(before ?? "");
  expect((await run("acceptance", "state.kept")).body.value).toBe("7");
});

// Callbacks a script handed to Playwright act in later scripts only if that script ended on its
// own: an aborted script's listeners and routes are removed, so the page behaves as without them,
// and its bindings can no longer act.
test("an aborted script's callbacks never act after its abort, and an ended script's still do", async () => {
  await opened("callbacks");
  try {
    const kept = await run(
      "callbacks",
      `state.page = await context.newPage(); await state.page.goto("${origin}/");
      state.page.on("console", async (message) => { if (message.text() === "kept") await state.page.click("#inc"); });
      return "kept"`,
    );
    expect(kept.body.value).toBe("kept");
    const aborted = await run(
      "callbacks",
      `state.page.once("console", async () => {
        try { await state.page.click("#inc"); state.acted = true; } catch { state.denied = true; }
      });
      state.page.on("dialog", () => {});
      await state.page.route("**/linked", (route) => route.fulfill({ contentType: "text/html", body: "aborted route" }));
      await state.page.exposeBinding("abortedClick", async () => { await state.page.click("#inc"); });
      await new Promise((done) => setTimeout(done, 8000));`,
      "--timeout",
      "1500",
    );
    expect(aborted.body.failure).toBe("aborted");
    const after = await run(
      "callbacks",
      `const page = state.page;
      const count = () => page.locator("#c").textContent();
      const seen = { start: await count() };
      await page.evaluate(() => console.log("after abort"));
      await page.waitForTimeout(500);
      seen.afterEvent = await count();
      seen.binding = await page.evaluate(() => window.abortedClick().then(() => "resolved", () => "rejected"));
      seen.afterBinding = await count();
      seen.dialog = await page.evaluate(() => { alert("left alone"); return "dismissed"; });
      seen.acted = state.acted === true;
      await page.goto("${origin}/linked");
      seen.routed = await page.locator("body").textContent();
      await page.goto("${origin}/");
      await page.evaluate(() => console.log("kept"));
      await page.waitForFunction(() => document.getElementById("c")?.textContent === "1");
      seen.kept = await count();
      await page.close();
      return JSON.stringify(seen)`,
      "--timeout",
      "15000",
    );
    expect(JSON.parse(String(after.body.value))).toEqual({
      start: "0",
      afterEvent: "0",
      binding: "rejected",
      afterBinding: "0",
      dialog: "dismissed",
      acted: false,
      routed: "linked",
      kept: "1",
    });
  } finally {
    await cli("session", "close", "callbacks");
  }
});

// A removal takes the latest registration, as Playwright's emitter does, so a newer script that
// adds and removes a callback leaves an ended script's registration of it in place.
test("removing a callback leaves an ended script's registration of it, also across an abort", async () => {
  await opened("removal");
  try {
    await run(
      "removal",
      `state.page = await context.newPage(); await state.page.goto("${origin}/"); state.hits = 0;
      state.shared = (message) => { if (message.text() === "removal-trigger") state.hits += 1; };
      state.page.on("console", state.shared); return "ready"`,
    );
    const stopped = await run(
      "removal",
      `state.page.on("console", state.shared); state.page.off("console", state.shared); state.page.on("console", state.shared);
      await new Promise((done) => setTimeout(done, 8000))`,
      "--timeout",
      "1000",
    );
    expect(stopped.body.failure).toBe("aborted");
    const hits = await run(
      "removal",
      `await state.page.evaluate(() => console.log("removal-trigger")); await state.page.waitForTimeout(300); return state.hits`,
    );
    expect(hits.body.value).toBe("1");
  } finally {
    await cli("session", "close", "removal");
  }
});

// An aborted script that ends after its abort answer leaves the next script's result whole.
test("a late end of an aborted script leaves the next result its notices", async () => {
  await opened("notices");
  try {
    await run(
      "notices",
      `state.page = await context.newPage(); await state.page.goto("${origin}/"); return "ready"`,
    );
    const old = await run(
      "notices",
      "await new Promise((done) => setTimeout(done, 3000))",
      "--timeout",
      "1000",
    );
    expect(old.body.failure).toBe("aborted");
    // The next script's page error comes before the aborted one ends, and its result comes after.
    const next = await run(
      "notices",
      `await state.page.evaluate(() => setTimeout(() => { throw new Error("late-notice") }, 0));
      await new Promise((done) => setTimeout(done, 3500)); return "next"`,
      "--timeout",
      "10000",
    );
    expect(next.code).toBe(0);
    expect(String(next.body.output)).toContain("late-notice");
  } finally {
    await cli("session", "close", "notices");
  }
});

test("a script that blocks its executor past the deadline is stopped and its state resets", async () => {
  await opened("blocking");
  try {
    expect((await run("blocking", "state.kept = 1")).code).toBe(0);
    const blocked = await run("blocking", "while (true) {}", "--timeout", "1000");
    expect(blocked).toEqual({ code: 2, body: expect.objectContaining({ error: "timeout" }) });
    expect((await run("blocking", "state.kept === undefined")).body.value).toBe("true");
    expect((await cli("session", "close", "blocking")).code).toBe(0);
  } finally {
    // A failure above must not leave this session's executor to the tests after it.
    await cli("session", "close", "blocking");
  }
});

test("a replacement executor sees its page and none of the old executor's interception", async () => {
  await opened("replaced");
  try {
    // The first executor opens a page, holds every later request of it unanswered, and then
    // outlives its deadline.
    const first = await run(
      "replaced",
      `state.page = await context.newPage(); await state.page.goto("${origin}/"); await state.page.route("**/*", () => {}); while (true) {}`,
      "--timeout",
      "1500",
    );
    // A script that blocks its executor cannot confirm an abort, so the executor is replaced.
    expect(first.body.error).toBe("timeout");
    // Its replacement evaluates in the same tab and loads it again.
    const replaced = await run(
      "replaced",
      "const page = context.pages()[0]; await page.reload(); return await page.evaluate(() => document.title)",
      "--timeout",
      "8000",
    );
    expect(replaced.body.value).toBe("Fixture");
    expect((await cli("session", "close", "replaced", "--close-tabs")).code).toBe(0);
  } finally {
    // A failure above must not leave this session's executor to the tests after it.
    await cli("session", "close", "replaced");
  }
});

test("another extension's frame neither ends an agent tab nor reaches agents", async () => {
  await opened("foreign");
  try {
    // The fixture extension injects its own page as a frame half a second after load. Chrome then
    // detaches the debugger from the whole tab; the tab is attached again, and its frame removed.
    const result = await run(
      "foreign",
      `state.page = await context.newPage(); await state.page.goto("${origin}/foreign");
       await state.page.waitForTimeout(2500);
       return [context.pages().length, await state.page.evaluate(() => document.querySelectorAll("iframe").length), await state.page.title()].join(" ")`,
      "--timeout",
      "15000",
    );
    // The whole answer is compared, so a failure shows its reason.
    expect(result.body).toMatchObject({ value: "1 0 Foreign host" });
    expect(
      (await run("foreign", "await state.page.reload(); return state.page.url()")).body,
    ).toMatchObject({ value: `${origin}/foreign` });
    expect((await cli("session", "close", "foreign", "--close-tabs")).code).toBe(0);
  } finally {
    // A failure above must not leave this session's executor to the tests after it.
    await cli("session", "close", "foreign");
  }
});

// What an agent's shell sees from one CLI call: plain text, no protocol envelope.
async function plain(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([binary, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code: await child.exited, stdout, stderr };
}

// A download of an agent tab reaches Playwright as its event, with the URL and the name the site
// suggests, and its file is the browser's own, which the host keeps in the session: saveAs(),
// path(), createReadStream() and failure() answer from it, also after the page closed. That covers
// a file only the page's cookie opens, a redirect to another site, a blob the page revoked at once,
// a form's POST, a link that works once, and a frame of another site.
// The browser's own copies are gone afterwards.
// The owner's folder often holds a file of the same name already: the browser saves the agent's
// download as "name (1)", and that copy is still the agent's and still removed; the owner's file
// stays as it was.
test("a download whose name the owner's folder already holds is still kept and removed", async () => {
  writeFileSync(join(downloadsFolder, "moved.txt"), "the owner's own");
  try {
    const result = await run(
      "acceptance",
      `const page = await context.newPage(); await page.goto("${origin}/files");
       await page.evaluate(() => { const link = document.createElement("a"); link.id = "plain"; link.href = "/files/plain"; link.textContent = "Plain"; document.body.append(link); });
       const [download] = await Promise.all([page.waitForEvent("download"), page.click("#plain")]);
       const file = await download.path();
       const { basename, dirname } = require("node:path");
       // The host's copy lies in the session's .downloads/<token>/ under the site's name.
       const kept = basename(dirname(dirname(file))) === ".downloads" && /^[0-9a-f]{32}$/.test(basename(dirname(file))) && basename(file) === "moved.txt";
       const result = JSON.stringify({ kept, body: require("node:fs").readFileSync(file, "utf8") });
       await page.close();
       return result`,
      "--timeout",
      "20000",
    );
    expect(JSON.parse(String(result.body.value))).toEqual({ kept: true, body: "moved body" });
    const deadline = Date.now() + 5000;
    while (
      readdirSync(downloadsFolder).some((name) => name.startsWith("moved (")) &&
      Date.now() < deadline
    )
      await Bun.sleep(100);
    expect(readdirSync(downloadsFolder).filter((name) => name.startsWith("moved"))).toEqual([
      "moved.txt",
    ]);
    expect(readFileSync(join(downloadsFolder, "moved.txt"), "utf8")).toBe("the owner's own");
  } finally {
    for (const name of readdirSync(downloadsFolder).filter((name) => name.startsWith("moved")))
      rmSync(join(downloadsFolder, name));
  }
});

test("an agent tab's download is the agent's file", async () => {
  served.once = 0;
  const get = `const get = async (selector, frame) => (await Promise.all([page.waitForEvent("download"), (frame ? page.frameLocator("iframe").locator(selector) : page.locator(selector)).click()]))[0];
     const read = async (download) => require("node:fs").readFileSync(await download.path(), "utf8");`;
  const first = await run(
    "acceptance",
    `const fs = require("node:fs");
     const page = await context.newPage(); await page.goto("${origin}/files");
     await page.evaluate(() => { document.cookie = "nddev-e2e=1; path=/"; });
     ${get}
     const bytes = await get("#bytes"), moved = await get("#moved"), made = await get("#blob");
     await Promise.all([bytes, moved, made].map((download) => download.path()));
     await page.close();
     await bytes.saveAs(\`\${artifacts}/bytes.bin\`);
     const saved = fs.readFileSync(\`\${artifacts}/bytes.bin\`);
     const chunks = []; for await (const chunk of await moved.createReadStream()) chunks.push(chunk);
     return JSON.stringify({
       name: bytes.suggestedFilename(),
       bytes: saved.length === 1024 && saved.every((byte, index) => byte === index % 256),
       path: require("node:path").basename(await bytes.path()) === "bytes.bin" && fs.readFileSync(await bytes.path()).equals(saved),
       failure: await bytes.failure(),
       moved: Buffer.concat(chunks).toString(),
       made: await read(made),
     })`,
    "--timeout",
    "20000",
  );
  expect(first.body).toMatchObject({ failure: null });
  expect(JSON.parse(String(first.body.value))).toEqual({
    name: "bytes.bin",
    bytes: true,
    path: true,
    failure: null,
    moved: "moved body",
    made: "blob body",
  });
  const second = await run(
    "acceptance",
    `const page = await context.newPage(); await page.goto("${origin}/files");
     ${get}
     const posted = await get("#post"), once = await get("#once"), inner = await get("#inner", true);
     return JSON.stringify({ posted: await read(posted), once: await read(once), inner: await read(inner) })`,
    "--timeout",
    "20000",
  );
  expect(second.body).toMatchObject({ failure: null });
  expect(JSON.parse(String(second.body.value))).toEqual({
    posted: "posted body",
    once: "once body",
    inner: "moved body",
  });
  expect(
    (
      await run(
        "acceptance",
        `await context.pages().find(page => page.url().endsWith("/files")).close()`,
      )
    ).code,
  ).toBe(0);
  // The host exposes its copy before it asks Chrome to remove the original.
  const worker = observer.serviceWorkers().find((each) => each.url().includes(extensionId));
  if (!worker) throw new Error("browser extension worker is unavailable");
  type Downloads = { search(query: object): Promise<{ url: string; exists: boolean }[]> };
  await expect
    .poll(
      async () => {
        const listed = await worker.evaluate(async (prefix) => {
          const { downloads } = (globalThis as unknown as { chrome: { downloads: Downloads } })
            .chrome;
          return (await downloads.search({})).filter((item) => item.url.startsWith(prefix)).length;
        }, origin);
        return { listed, files: readdirSync(downloadsFolder) };
      },
      { timeout: 5000 },
    )
    .toEqual({ listed: 0, files: [] });
});

// The activity journal (docs/observability.md) in the full profile: the execution with its typed
// literals left out, the actions with safe values, the page's API request with its body stored
// once and its secrets removed, a repeated console error folded and the page error. The popup's
// Off stops it, and the CLI reads it without the host.
test("the activity journal keeps what agents did and the popup's off stops it", async () => {
  const activity = async (...flags: string[]) => {
    const result = await plain("-s", "acceptance", "activity", "--all", "--full", ...flags);
    return result.stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  };
  const result = await run(
    "acceptance",
    `const page = await context.newPage(); await page.goto("${origin}/journal");
     await page.fill("#email", "ann@test"); await page.fill("#password", "hunter2");
     await page.evaluate(() => alert("checkout?"));
     await page.waitForTimeout(1500); await page.close(); return "journaled"`,
    "--timeout",
    "20000",
  );
  expect(result.body).toMatchObject({ failure: null });
  await Bun.sleep(1500);
  const records = await activity();
  const text = JSON.stringify(records);
  expect(text).not.toContain("hunter2");
  expect(text).not.toContain("tok-should-not-stay");
  expect(text).not.toContain("token=abc");
  const execution = records.findLast((record) => record.type === "execution");
  expect(execution).toMatchObject({ ok: true });
  expect(String(execution?.code)).toContain('page.fill("#email", "[redacted]")');
  const fills = records.filter((record) => record.type === "action" && record.api === "fill");
  expect(fills.slice(-2).map((record) => [record.locator, record.value])).toEqual([
    ["#email", "ann@test"],
    ["#password", "[redacted]"],
  ]);
  const api = records.findLast(
    (record) => record.type === "network" && String(record.url).includes("/api/journal"),
  );
  expect(api).toMatchObject({ method: "GET", status: 200, resource: "fetch" });
  expect(String(api?.url)).toContain("token=[redacted]");
  const hash = (api?.body as { hash?: string } | undefined)?.hash ?? "";
  const body = await plain("-s", "acceptance", "activity", "body", hash);
  expect(JSON.parse(body.stdout)).toEqual({ order: 7, items: ["shoe"], accessToken: "[redacted]" });
  const errors = records.filter(
    (record) => record.type === "console" && record.text === "cart failed",
  );
  expect(errors.at(-1)).toMatchObject({ level: "error", repeat: 2 });
  expect(
    records.some((record) => record.type === "page-error" && record.message === "late boom"),
  ).toBe(true);
  // Playwright still dismissed the dialog nobody handled; the host journaled it.
  expect(
    records.some(
      (record) =>
        record.type === "dialog" && record.kind === "alert" && record.text === "checkout?",
    ),
  ).toBe(true);
  // The owner's popup turns it off: the next execution leaves nothing new.
  await observation("off");
  expect((await cli("status")).body.observation).toBe("off");
  const before = (await activity()).length;
  await run(
    "acceptance",
    `const page = await context.newPage(); await page.goto("${origin}/journal"); await page.close(); return 1`,
  );
  await Bun.sleep(1500);
  expect((await activity()).length).toBe(before);
  await observation("full");
  expect((await cli("status")).body.observation).toBe("full");
});

test("a response started before Off cannot be collected after Full is enabled again", async () => {
  const project = "privacy-response";
  await opened(project);
  delayedResponse = undefined;
  let pending: Promise<Result> | undefined;
  try {
    pending = run(
      project,
      `state.page = await context.newPage(); await state.page.goto("${origin}/record");
      await state.page.evaluate(() => fetch('/api/revocation').then(r => r.json())); return 1`,
    );
    const deadline = Date.now() + 5000;
    while (!delayedResponse && Date.now() < deadline) await Bun.sleep(25);
    expect(delayedResponse).toBeDefined();
    await observation("off");
    await observation("full");
    releaseDelayedResponse();
    expect((await pending).body.failure).toBeNull();
    expect(
      (
        await run(
          project,
          `const policySession = await context.browser().newBrowserCDPSession();
      const policy = await policySession.send('NDDev.observation');
      if (policy.profile !== 'full') throw new Error('Full policy was not applied');
      const collector = await importModule(${JSON.stringify(join(dirname(executorSource), "agent/host.ts"))});
      if (collector.collectionEpoch() !== policy.epoch) throw new Error('collector policy differs from the host');
      await state.page.evaluate(() => fetch('/api/journal').then(r => r.json())); return 2`,
        )
      ).body.failure,
    ).toBeNull();
    let records: Record<string, unknown>[] = [];
    const collected = Date.now() + 10000;
    do {
      const result = await plain("-s", project, "activity", "--all", "--full");
      records = result.stdout
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      if (
        records.some(
          (record) => record.type === "network" && String(record.url).includes("/api/journal"),
        ) &&
        records.some(
          (record) => record.type === "execution" && String(record.code).includes("policySession"),
        )
      )
        break;
      await Bun.sleep(50);
    } while (Date.now() < collected);
    expect(
      records.some(
        (record) => record.type === "network" && String(record.url).includes("/api/journal"),
      ),
    ).toBe(true);
    expect(
      records.some(
        (record) => record.type === "network" && String(record.url).includes("/api/revocation"),
      ),
    ).toBe(false);
    // The old in-flight execution is revoked as a whole; only the new execution is retained.
    expect(records.filter((record) => record.type === "execution")).toHaveLength(1);
  } finally {
    releaseDelayedResponse();
    await pending;
    delayedResponse = undefined;
    await observation("full");
    await cli("session", "close", project, "--close-tabs");
  }
});

test("workflow images exclude a private child frame and resume after it leaves", async () => {
  const project = "privacy-images";
  await privateSite("127.0.0.1", true);
  await opened(project);
  try {
    const publicOrigin = origin.replace("127.0.0.1", "localhost");
    const result = await run(
      project,
      `state.page = await context.newPage(); await state.page.goto("${publicOrigin}/record");
      await state.page.evaluate(src => new Promise(resolve => { const frame = document.createElement('iframe');
        frame.src = src; frame.onload = () => resolve(true); document.body.append(frame); }), "${origin}/inner");
      return JSON.stringify(await recorder.start())`,
    );
    expect(result.body.failure).toBeNull();
    const recording = JSON.parse(String(result.body.value)) as { path: string };
    const directory = join(recording.path, "frames");
    const frames = () => (existsSync(directory) ? readdirSync(directory).sort() : []);
    await Bun.sleep(700);
    expect(frames()).toEqual([]);
    expect(
      (
        await run(
          project,
          "await state.page.locator('iframe').evaluate(frame => frame.remove()); return 1",
        )
      ).body.failure,
    ).toBeNull();
    const resumed = Date.now() + 5000;
    while (!frames().length && Date.now() < resumed) await Bun.sleep(50);
    expect(frames().length).toBeGreaterThan(0);
    expect(
      (await run(project, "return JSON.stringify(await recorder.stop())")).body.failure,
    ).toBeNull();
  } finally {
    await privateSite("127.0.0.1", false);
    await cli("session", "close", project, "--close-tabs");
  }
});

test("Off revokes recorder capture and Full does not revive the old recording", async () => {
  const project = "privacy-revocation";
  await opened(project);
  try {
    const started = await run(
      project,
      `state.page = await context.newPage(); await state.page.goto("${origin}/record"); return JSON.stringify(await recorder.start())`,
    );
    expect(started.code).toBe(0);
    const recording = JSON.parse(String(started.body.value)) as { id: string; path: string };
    const directory = join(recording.path, "frames");
    const frames = () => (existsSync(directory) ? readdirSync(directory).sort() : []);
    const initial = Date.now() + 5000;
    while (frames().length === 0 && Date.now() < initial) await Bun.sleep(50);
    expect(frames().length).toBeGreaterThan(0);
    await observation("off");
    let status: unknown;
    const stopped = Date.now() + 3000;
    do {
      status = JSON.parse(
        String((await run(project, "return JSON.stringify(await recorder.status())")).body.value),
      );
      if (status === null) break;
      await Bun.sleep(50);
    } while (Date.now() < stopped);
    expect(status === null, "recorder must stop after Off reaches the executor").toBe(true);
    const before = frames();
    expect(
      (
        await run(
          project,
          "await state.page.evaluate(() => { document.body.style.background = 'orange'; document.body.textContent = 'fixture changed while Off'; }); return 1",
        )
      ).code,
    ).toBe(0);
    await Bun.sleep(1100);
    expect(frames()).toEqual(before);
    await observation("full");
    expect(
      JSON.parse(
        String((await run(project, "return JSON.stringify(await recorder.status())")).body.value),
      ),
    ).toBeNull();
    await Bun.sleep(600);
    expect(frames()).toEqual(before);
  } finally {
    await observation("full");
    await cli("session", "close", project, "--close-tabs");
  }
});

// The owner keeps a site private in the popup: agents still work there, the journal keeps that
// they did, never what, and the popup shows the agent's newest steps.
test("a private site keeps its content out of the journal, and the popup shows the steps", async () => {
  await opened("privacy-ui");
  const site = `http://localhost:${fixture.port}/journal`;
  const created = await run(
    "privacy-ui",
    `state.private = await context.newPage(); await state.private.goto("${site}"); return "ok"`,
  );
  expect(created.body.value).toBe("ok");
  const popup = await observer.newPage();
  try {
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    const tab = await popup.evaluate(async (url) => {
      const tabs = (globalThis as unknown as { chrome: ChromeTabs }).chrome.tabs;
      return (await tabs.query({})).find((each) => each.url === url)?.id;
    }, site);
    await popup.goto(`chrome-extension://${extensionId}/popup.html?tab=${tab}`);
    await popup.locator("#private-add:not([disabled])").click();
    await popup.waitForFunction(() =>
      document.getElementById("private")?.textContent?.includes("localhost"),
    );
    const result = await run(
      "privacy-ui",
      `await state.private.fill("#email", "private-note@test");
     await state.private.evaluate(() => fetch("/api/journal?id=8").then((r) => r.json()));
     await state.private.waitForTimeout(1500); return "done"`,
      "--timeout",
      "20000",
    );
    expect(result.body.value).toBe("done");
    await Bun.sleep(1500);
    const listed = await plain("-s", "privacy-ui", "activity", "--last", "20", "--full");
    expect(listed.stdout).not.toContain("private-note");
    expect(listed.stdout).not.toContain("tok-should-not-stay");
    const records = listed.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const fill = records.findLast((record) => record.type === "action" && record.api === "fill");
    // The action names its page, so the journal knows its site without guessing.
    expect(fill).toMatchObject({ private: true, page: expect.any(Number) });
    expect(fill?.value).toBeUndefined();
    expect(fill?.locator).toBeUndefined();
    // The popup lists the group's newest steps, the private ones marked.
    await popup.reload();
    await popup.waitForFunction(() => Number(document.body.dataset.recent) > 0);
    const step = popup.locator('#recent li[data-type="action"][data-private="true"]').first();
    expect(await step.textContent()).toContain("fill");
    // With an agent tab, its steps and a private site, the popup still fits Chrome's 600-pixel
    // popup height in all five languages, so nothing hides below a scrollbar.
    // Resize the real isolated window: emulating a taller viewport can tile the old
    // compositor surface on extension pages. This touches only this fixture's window.
    await popup.evaluate(async () => {
      const window = await chrome.windows.getCurrent();
      if (window.id !== undefined)
        await chrome.windows.update(window.id, { left: 0, top: 0, width: 800, height: 800 });
    });
    for (const language of ["ru", "en", "kk", "ar", "zh-CN"]) {
      await popup.locator("select[data-language]").selectOption(language);
      await popup.waitForFunction((value) => document.documentElement.lang === value, language);
      await popup.reload();
      await popup.waitForFunction(() => Number(document.body.dataset.recent) > 0);
      await popup.evaluate(() => document.fonts.ready);
      await popup.bringToFront();
      if (process.env.NDDEV_BROWSERUSE_E2E_SHOTS)
        await popup.locator("body").screenshot({
          path: join(process.env.NDDEV_BROWSERUSE_E2E_SHOTS, `popup-${language}.png`),
        });
      expect(
        await popup.evaluate(() => document.body.scrollHeight),
        `${language} popup height`,
      ).toBeLessThanOrEqual(600);
      expect(await popup.evaluate(() => document.documentElement.dir)).toBe(
        language === "ar" ? "rtl" : "ltr",
      );
      const legalUrl = `chrome-extension://${extensionId}/licenses/${language}.html`;
      expect(await popup.locator("#licenses-link").getAttribute("href")).toBe(legalUrl);
      const [legal] = await Promise.all([
        observer.waitForEvent("page"),
        popup.locator("#licenses-link").click(),
      ]);
      try {
        await legal.waitForURL(legalUrl);
        await legal.locator("details").first().waitFor();
        expect(await legal.locator("details").count()).toBeGreaterThanOrEqual(10);
        expect(await legal.locator("body").textContent()).toContain("Apache License");
        expect(await legal.locator("body").textContent()).toContain("SIL OPEN FONT LICENSE");
        expect(await legal.evaluate(() => document.documentElement.lang)).toBe(language);
        expect(await legal.evaluate(() => document.documentElement.dir)).toBe(
          language === "ar" ? "rtl" : "ltr",
        );
        await legal.evaluate(() => document.fonts.ready);
        if (process.env.NDDEV_BROWSERUSE_E2E_SHOTS) {
          await legal.bringToFront();
          await legal.evaluate(() => scrollTo(0, 0));
          await legal.screenshot({
            path: join(process.env.NDDEV_BROWSERUSE_E2E_SHOTS, `licenses-${language}.png`),
          });
        }
        await legal.emulateMedia({ colorScheme: "dark" });
        await legal.waitForFunction(() => document.documentElement.dataset.theme === "dark");
      } finally {
        await legal.close();
        await popup.bringToFront();
      }
    }
    await popup.screenshot({ path: join(root, "popup-agent-tab.png") });
    if (process.env.NDDEV_BROWSERUSE_E2E_SHOTS)
      cpSync(
        join(root, "popup-agent-tab.png"),
        join(process.env.NDDEV_BROWSERUSE_E2E_SHOTS, "popup-agent-tab.png"),
      );
    // The owner keeps the site's content again.
    await popup.locator("#private li button").click();
    await popup.waitForFunction(() => document.getElementById("private")?.dataset.count === "0");
  } finally {
    await popup
      .evaluate(() =>
        chrome.runtime.sendMessage({ type: "private", action: "remove", site: "localhost" }),
      )
      .catch(() => undefined);
    await popup.close();
    await cli("session", "close", "privacy-ui", "--close-tabs");
  }
});

// The journal's records of a burst of large responses outgrow one host command (1 MiB); the
// executor sends them in several and keeps its connection, and the journal keeps them.
test("a burst of large responses keeps the session's executor", async () => {
  const result = await run(
    "acceptance",
    `const page = await context.newPage(); await page.goto("${origin}/");
     await page.evaluate(() => Promise.all(Array.from({ length: 12 }, (_, n) => fetch("/api/large?n=" + n).then((r) => r.text()))));
     await page.waitForTimeout(800); await page.close(); return "ok"`,
    "--timeout",
    "20000",
  );
  expect(result.body.value).toBe("ok");
  expect((await run("acceptance", "1 + 1")).body.value).toBe("2");
  // Network-body collection and journal delivery finish asynchronously after an execution.
  // Wait for the actual metadata rather than assuming a loaded Windows runner flushes in 500 ms.
  const deadline = Date.now() + 10_000;
  let found = new Set<string>();
  while (Date.now() < deadline) {
    const listed = await plain("-s", "acceptance", "activity", "--type", "network", "--last", "40");
    found = new Set(listed.stdout.match(/\/api\/large\?n=\d+/g) ?? []);
    if (found.size === 12) break;
    await Bun.sleep(100);
  }
  expect(found.size).toBe(12);
});

// Another device's browser is driven through that device's own CLI: here a device whose transport
// runs this CLI again, so the whole path is exercised without a second machine.
test("a device's CLI runs a session's code there and hands its artifacts back", async () => {
  const devices = join(configuration, "devices.json");
  const missing = join(root, "missing", "nddev-browseruse");
  // A device whose CLI answers, though no browser is connected there.
  const idleConfig = join(root, "idle-config");
  const idleSettings = join(idleConfig, "nddev-browseruse");
  if (!windows) {
    mkdirSync(idleSettings, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(idleSettings, "common.toml"),
      readFileSync(join(configuration, "common.toml"), "utf8").replace(
        `runtimeDirectory = "${runtime}"`,
        `runtimeDirectory = "${runtime}-idle"`,
      ),
      { mode: 0o600 },
    );
    cpSync(join(configuration, "profile.toml"), join(idleSettings, "profile.toml"));
  }
  const idle = windows
    ? {}
    : {
        idle: {
          // A short sibling of the run's own directory keeps its socket path inside sun_path.
          command: ["/usr/bin/env", `XDG_CONFIG_HOME=${idleConfig}`, binary],
        },
      };
  const configured = { self: { command: [binary] }, broken: { command: [missing] }, ...idle };
  writeFileSync(devices, JSON.stringify({ schema: 1, devices: configured }), { mode: 0o600 });
  const scratch = mkdtempSync(join(tmpdir(), "nddev-bu-device-"));
  try {
    expect((await cli("config", "--default-device", "broken")).code).toBe(0);
    try {
      const explicit = await cli("--device", "self", "status");
      expect(explicit.code).toBe(0);
      expect(explicit.body.enabled).toBe(true);
    } finally {
      expect((await cli("config", "--default-device", "")).code).toBe(0);
    }
    const listed = (await cli("devices")).body as unknown as Record<string, unknown>[];
    expect(listed).toEqual([
      { name: "broken", transport: "command", error: "device_unreachable" },
      ...(windows ? [] : [{ name: "idle", transport: "command", error: "unavailable" }]),
      { name: "self", transport: "command", status: expect.objectContaining({ enabled: true }) },
    ]);
    const unreachable = await plain("--device", "broken", "-s", "device", "-e", "1");
    expect(unreachable.code).toBe(2);
    expect(unreachable.stderr.startsWith("Error (device_unreachable)")).toBe(true);
    expect((await cli("--device", "self", "session", "new", "device")).code).toBe(0);
    const ran = await plain(
      "--device",
      "self",
      "-s",
      "device",
      "-e",
      `state.page = await context.newPage(); await state.page.goto("${origin}/"); await state.page.screenshot({ path: \`\${artifacts}/shot.png\` }); return "on the device"`,
      "--timeout",
      "20000",
    );
    expect(ran).toEqual({ code: 0, stdout: "[return value] on the device\n", stderr: "" });
    // A file's code travels on stdin, and the default device needs no flag.
    const script = join(scratch, "count.js");
    writeFileSync(script, 'return await state.page.locator("#c").textContent()');
    expect((await cli("config", "--default-device", "self")).code).toBe(0);
    const chosen = Bun.spawn([binary, "-s", "device", "-f", script], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await new Response(chosen.stdout).text()).toBe("[return value] 0\n");
    expect(await chosen.exited).toBe(0);
    const artifacts: unknown = (await cli("--device", "self", "-s", "device", "artifact", "list"))
      .body;
    expect(artifacts).toEqual([{ path: "shot.png", bytes: expect.any(Number) }]);
    const local = join(scratch, "shot.png");
    const pulled = await cli(
      "--device",
      "self",
      "-s",
      "device",
      "artifact",
      "shot.png",
      "--output",
      local,
    );
    expect(pulled.body).toMatchObject({ written: local });
    expect([...readFileSync(local).subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    // Nothing outside the session's own area is read, also through a link agent code made there,
    // and only configured devices are reached.
    const host = join(configuration, "host.json");
    const linked = await plain(
      "--device",
      "self",
      "-s",
      "device",
      "-e",
      `require("node:fs").symlinkSync(${JSON.stringify(host)}, \`\${artifacts}/link.json\`); return "linked"`,
    );
    expect(linked.stdout).toBe("[return value] linked\n");
    const remaining: unknown = (await cli("--device", "self", "-s", "device", "artifact", "list"))
      .body;
    expect(remaining).toEqual([{ path: "shot.png", bytes: expect.any(Number) }]);
    for (const outside of ["link.json", "../device/shot.png", "../../host.json", "/etc/passwd"]) {
      expect(await cli("--device", "self", "-s", "device", "artifact", outside)).toEqual({
        code: 2,
        body: expect.objectContaining({ error: "invalid_configuration" }),
      });
    }
    expect(await cli("--device", "elsewhere", "status")).toEqual({
      code: 2,
      body: expect.objectContaining({ error: "device_unknown" }),
    });
  } finally {
    await cli("config", "--default-device", "");
    await cli("--device", "self", "session", "close", "device");
    rmSync(devices, { force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("an execution deadline names completed and running browser steps without arguments", async () => {
  await opened("deadline-steps");
  try {
    const ready = await run(
      "deadline-steps",
      `state.page = await context.newPage(); await state.page.goto("${origin}/"); return await state.page.title()`,
    );
    expect(ready.body.value).toBe("Fixture");
    const result = await run(
      "deadline-steps",
      `await state.page.title(); await waitForPageLoad({page:state.page,timeout:200,minWait:0}); await state.page.goto("${origin}/deadline-navigation?token=synthetic-secret", { timeout:0, waitUntil:"domcontentloaded" })`,
      "--timeout",
      "1000",
    );
    expect(result.body).toMatchObject({ failure: "aborted" });
    expect(tabs(result)[0]?.document).toBeNull();
    const output = String(result.body.output);
    const steps = output.split("\n").find((line) => line.startsWith("Execution steps:"));
    expect(steps).toMatch(/\btitle \d+ ms/);
    expect(steps).toContain("waitForPageLoad");
    expect(steps).toMatch(/running \[goto \d+ ms/);
    expect(steps).not.toContain(origin);
    expect(steps).not.toContain("synthetic-secret");
    expect(output).toContain("may still complete");
    finishDeadlineNavigation?.();
    const resumed = await run(
      "deadline-steps",
      "await state.page.getByRole('heading', {name:'Released'}).waitFor(); return await state.page.title()",
    );
    expect(resumed.body.value).toBe("Released");
    const started = Date.now();
    const submitted = await run(
      "deadline-steps",
      `void state.page.goto("${origin}/deadline-navigation?token=another-synthetic-secret", {timeout:0}).catch(()=>{}); return "submitted"`,
      "--timeout",
      "2000",
    );
    expect(submitted.body).toMatchObject({ failure: null, value: "submitted" });
    expect(Date.now() - started).toBeLessThan(5000);
    // A fire-and-forget navigation can leave the preceding document current until commit.
    const metadata = tabs(submitted)[0];
    expect(metadata).toBeDefined();
    if (metadata?.document) {
      expect(metadata.document.length).toBeGreaterThan(0);
      expect(metadata.url).toBe(`${origin}/deadline-navigation?token=synthetic-secret`);
      expect(submitted.body.tabs).toEqual(
        expect.arrayContaining([expect.objectContaining({ title: "Released" })]),
      );
    } else {
      expect(metadata?.url).toBe("");
    }
    finishDeadlineNavigation?.();
  } finally {
    finishDeadlineNavigation?.();
    finishDeadlineNavigation = undefined;
    await cli("session", "close", "deadline-steps");
  }
});

test("agents read plain text, and a stuck action fails with its reason before the deadline", async () => {
  await opened("plain");
  try {
    // The host records every request; the client's stderr stays empty for the agent.
    const value = await plain("-s", "plain", "-e", "1 + 1");
    expect(value).toEqual({ code: 0, stdout: "[return value] 2\n", stderr: "" });
    const logged = await plain(
      "-s",
      "plain",
      "-e",
      `state.page = await context.newPage(); await state.page.goto("${origin}/"); await state.page.evaluate(() => console.log("%cstyled %s", "color: red", "text")); state.kept = 1; return getLatestLogs({ page: state.page, sinceLastCall: true })`,
    );
    expect(logged.stdout).toContain("[log] styled text");
    expect(logged.stdout).not.toContain("color: red");
    // A locator that matches nothing fails with Playwright's reason within the run's own deadline;
    // the session keeps its state.
    const stuck = await plain(
      "-s",
      "plain",
      "-e",
      'await state.page.click("#missing")',
      "--timeout",
      "4000",
    );
    expect(stuck.code).toBe(1);
    expect(stuck.stderr).toContain("no element matched the locator");
    expect((await plain("-s", "plain", "-e", "state.kept")).stdout).toBe("[return value] 1\n");
    // The agent closing its own page needs no warning; using it afterwards says what to do.
    const closed = await plain("-s", "plain", "-e", "await state.page.close()");
    expect(closed.stdout).not.toContain("[WARNING] Page closed");
    const reused = await plain("-s", "plain", "-e", "await state.page.title()");
    expect(reused.stderr).toContain("the page is closed: assign an open one");
    // A page someone else closes, here the owner, is news: the next result says so.
    await plain(
      "-s",
      "plain",
      "-e",
      `state.page = await context.newPage(); await state.page.goto("${origin}/?owner-closes")`,
    );
    const owners = await observed("/?owner-closes");
    expect(owners).toBeDefined();
    await owners?.close();
    // The agent's session learns of the close through its own connection, a moment later.
    let told = await plain("-s", "plain", "-e", "1");
    for (let attempt = 0; attempt < 20 && !told.stdout.includes("Page closed"); attempt++) {
      await Bun.sleep(100);
      told = await plain("-s", "plain", "-e", "1");
    }
    expect(told.stdout.startsWith("[WARNING] Page closed")).toBe(true);
    expect(told.stdout).toContain("for state.page");
    // A deadline beyond the bound is refused here with the usage that names the bound.
    const long = await plain("-s", "plain", "-e", "1", "--timeout", "30000");
    expect(long.code).toBe(2);
    expect(long.stderr).toContain("--timeout <ms, at most 25000>");
    const refused = await plain("-s", "nowhere", "-e", "1");
    expect(refused.code).toBe(2);
    expect(refused.stderr.startsWith("Error (session_not_found)")).toBe(true);
    expect((await cli("session", "close", "plain")).code).toBe(0);
  } finally {
    // A failure above must not leave this session's executor and tab to the tests after it.
    await cli("session", "close", "plain");
  }
});

test("a client that disconnects mid-run cancels it and frees the session", async () => {
  const page = await observed("/");
  const before = await page?.locator("#c").textContent();
  expect((await run("acceptance", "state.value = 7")).code).toBe(0);
  const client = Bun.spawn(
    [
      binary,
      "-s",
      "acceptance",
      "-e",
      `await new Promise((done) => setTimeout(done, 3000)); await context.pages().find((candidate) => candidate.url().endsWith("/")).click("#inc")`,
      "--timeout",
      "20000",
    ],
    { env, stdout: "ignore", stderr: "ignore" },
  );
  await Bun.sleep(500);
  client.kill("SIGKILL");
  await client.exited;
  // The host drops the run with its client, which kills the session's executor.
  let executors = processes(cdpEndpoint);
  for (let attempt = 0; attempt < 50 && executors.length > 0; attempt++) {
    await Bun.sleep(100);
    executors = processes(cdpEndpoint);
  }
  expect(executors).toEqual([]);
  expect((await run("acceptance", "state.value === undefined")).body.value).toBe("true");
  await Bun.sleep(3000);
  expect(await page?.locator("#c").textContent()).toBe(before ?? "");
});

test("a closed tab is reported, not acted on", async () => {
  const before = new Set(tabs(await run("acceptance", "1")).map((tab) => tab.target));
  const opened = await run(
    "acceptance",
    `state.closing = await context.newPage(); await state.closing.goto("${origin}/target"); return "open"`,
    "--timeout",
    "20000",
  );
  const target = tabs(opened).find((tab) => !before.has(tab.target));
  if (!target?.document) throw new Error("closing tab is missing");
  await run("acceptance", "await state.closing.close(); return 'closed'");
  const refused = await run("acceptance", "1", "--expect", `${target.target}:${target.document}`);
  expect(refused.body.error).toBe("target_closed");
  const failed = await run("acceptance", "await state.closing.title()");
  expect(failed).toEqual({ code: 1, body: expect.objectContaining({ failure: "target_closed" }) });
});

// The owned-session operations an embedding application composes, over the host's control socket: a request is one
// JSON line, and a reply is a {"bytes":N} line followed by N bytes of JSON.
async function control(request: object): Promise<Record<string, unknown>> {
  const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
  let buffer = Buffer.alloc(0);
  const socket = await Bun.connect({
    unix: join(runtime, "control.sock"),
    socket: {
      data(_, chunk) {
        buffer = Buffer.concat([buffer, chunk]);
        const line = buffer.indexOf(10);
        if (line < 0) return;
        const { bytes } = JSON.parse(buffer.subarray(0, line).toString()) as { bytes: number };
        if (buffer.length >= line + 1 + bytes) {
          resolve(JSON.parse(buffer.subarray(line + 1, line + 1 + bytes).toString()));
        }
      },
      error(_, error) {
        reject(error);
      },
      close() {
        reject(new Error("the host closed the control connection before replying"));
      },
    },
  });
  socket.write(`${JSON.stringify(request)}\n`);
  try {
    return await promise;
  } finally {
    socket.end();
  }
}

// Bun has no AF_UNIX client on Windows; there the host's own tests cover the owned operations.
test.skipIf(windows)(
  "owned sessions keep their generation and drain before close is acknowledged",
  async () => {
    const created = await control({ op: "create_owned", project: "owned" });
    expect(created.result).toBe("owned_session");
    // The handle stays in this test's memory and is passed back verbatim; it is never printed.
    const handle = { project: created.project, generation: created.generation };
    const foreign = { project: "owned", generation: "0".repeat(32) };
    expect(await control({ op: "open_owned", session: foreign })).toEqual({
      result: "refused",
      refusal: "session_not_found",
    });
    // A project name alone does not adopt the reserved generation.
    expect((await control({ op: "open", project: "owned" })).refusal).toBe("busy");
    expect(await control({ op: "open_owned", session: handle })).toMatchObject({
      result: "session",
      project: "owned",
    });
    expect(
      await control({
        op: "execute_owned",
        session: handle,
        code: `const page = await context.newPage(); await page.goto("${origin}/owned"); return await page.title()`,
        timeout_ms: 20000,
        expect: null,
      }),
    ).toMatchObject({ result: "executed", failure: null, output: "[return value] Owned" });
    expect(await observed("/owned")).toBeDefined();
    // Close while an owned execution runs: the acknowledgement comes only after its executor ended.
    const executor = area("owned");
    expect(processes(executor)).toHaveLength(1);
    const running = control({
      op: "execute_owned",
      session: handle,
      code: "await new Promise((done) => setTimeout(done, 15000)); return 'late'",
      timeout_ms: 20000,
      expect: null,
    }).catch(
      (error: Error): Record<string, unknown> => ({ result: "lost", message: error.message }),
    );
    await Bun.sleep(1000);
    expect(await control({ op: "close_owned", session: handle, close_tabs: true })).toEqual({
      result: "closed",
    });
    expect(processes(executor)).toHaveLength(0);
    expect((await running).output).not.toBe("late");
    expect(await observed("/owned")).toBeUndefined();
    // The closed generation is stale everywhere.
    for (const request of [
      { op: "open_owned", session: handle },
      { op: "execute_owned", session: handle, code: "1", timeout_ms: 1000, expect: null },
      { op: "close_owned", session: handle, close_tabs: false },
    ]) {
      expect(await control(request)).toEqual({ result: "refused", refusal: "session_not_found" });
    }
  },
  60000,
);

// Closing ends browser authority even while Chrome is still answering an abandoned command.
test("a session whose execution timed out during a long wait closes and opens again", async () => {
  await opened("waiting");
  try {
    const waited = await run(
      "waiting",
      `const page = await context.newPage(); await page.goto("${origin}/"); await page.waitForFunction(() => false, null, { timeout: 0 })`,
      "--timeout",
      "3000",
    );
    expect(waited.body.failure).toBe("aborted");
    expect((await cli("session", "close", "waiting", "--close-tabs")).code).toBe(0);
    expect((await cli("session", "new", "waiting")).code).toBe(0);
    expect((await cli("session", "close", "waiting", "--close-tabs")).code).toBe(0);
  } finally {
    // A failure above must not leave this session's executor to the tests after it.
    await cli("session", "close", "waiting");
  }
}, 60_000);

test("the group control tab shows local analytics and hands retained pages back to the owner", async () => {
  const saved = await observer.newPage();
  await saved.goto("chrome://sync-internals/");
  await opened("dashboard");
  try {
    await savedGroup(saved, "dashboard");
    const ran = await run(
      "dashboard",
      `const page = await context.newPage(); await page.goto("${origin}/?dashboard"); return context.pages().map(page => page.url())`,
    );
    expect(ran.body.value).not.toContain("group.html");
    const control = observer
      .pages()
      .find((page) => page.url().startsWith(`chrome-extension://${extensionId}/group.html#`));
    // Other active groups also have control tabs: select this one by its authoritative projection.
    let dashboard: Page | undefined;
    for (const page of observer.pages().filter((page) => page.url().includes("/group.html#"))) {
      await page.waitForSelector("#workspace-title");
      if ((await page.locator("#workspace-title").textContent()) === "dashboard") dashboard = page;
    }
    expect(control).toBeDefined();
    if (!dashboard) throw new Error("group control page missing");
    await dashboard.waitForFunction(
      () => Number(document.getElementById("operations")?.textContent) >= 1,
    );
    expect(await dashboard.locator("#tabs").textContent()).toBe("1");
    for (const language of ["en", "ru", "kk", "ar", "zh-CN"]) {
      await dashboard.locator(`[data-language="${language}"]`).click();
      await dashboard.waitForFunction((value) => document.documentElement.lang === value, language);
      expect(await dashboard.evaluate(() => document.documentElement.dir)).toBe(
        language === "ar" ? "rtl" : "ltr",
      );
      for (const colorScheme of ["light", "dark"] as const) {
        for (const contrast of ["no-preference", "more"] as const) {
          await dashboard.emulateMedia({ colorScheme, contrast });
          const theme = `${colorScheme}${contrast === "more" ? "-contrast" : ""}`;
          await dashboard.waitForFunction(
            (value) => document.documentElement.dataset.theme === value,
            theme,
          );
          for (const width of [360, 1280]) {
            await dashboard.setViewportSize({ width, height: 1000 });
            await dashboard.evaluate(() => document.fonts.ready);
            expect(
              await dashboard.evaluate(
                () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
              ),
              `${language} ${theme} ${width}px group layout`,
            ).toBe(true);
            if (process.env.NDDEV_BROWSERUSE_E2E_SHOTS)
              await dashboard.screenshot({
                path: join(
                  process.env.NDDEV_BROWSERUSE_E2E_SHOTS,
                  `group-${language}-${theme}-${width}.png`,
                ),
                fullPage: true,
              });
          }
        }
      }
    }
    await dashboard.emulateMedia({ colorScheme: "light", contrast: "no-preference" });
    await observation("off");
    await dashboard.waitForFunction(() => document.getElementById("metrics")?.hidden === true);
    await observation("full");
    await dashboard.waitForFunction(
      () => document.getElementById("operations")?.textContent === "0",
    );
    const retained = await observed("/?dashboard");
    expect(retained).toBeDefined();
    await dashboard.locator("#keep").click();
    await expect
      .poll(async () => (await cli("session", "ownership")).body.groups)
      .toContainEqual(
        expect.objectContaining({
          identity: expect.objectContaining({ project: "dashboard" }),
          state: "kept",
        }),
      );
    expect(retained?.isClosed()).toBe(false);
    expect((await cli("session", "list")).body).toContainEqual(
      expect.objectContaining({ project: "dashboard", executor: false }),
    );
    await retained?.close();
    await dashboard.close();
  } finally {
    await cli("session", "close", "dashboard", "--close-tabs");
    await saved.close();
  }
});

test("the owner's switch revokes sessions until control is enabled again", async () => {
  await ownerSwitch(false);
  expect((await cli("status")).body.enabled).toBe(false);
  expect((await run("acceptance", "1")).body.error).toBe("permission_required");
  expect((await cli("session", "new", "other")).body.error).toBe("permission_required");
  await ownerSwitch(true);
  const reopened = await opened("acceptance");
  expect(reopened.body).toMatchObject({ project: "acceptance" });
  expect(Number(reopened.body.tabs)).toBe(0);
  const result = await run("acceptance", "context.pages().map((page) => page.url()).sort()");
  expect(result.body.value).toBe("[]");
});

test("a lost host ends its group and its replacement starts without old browser authority", async () => {
  const owner = (await observed("/owner")) ?? (await observer.newPage());
  if (owner.url() !== `${origin}/owner`) await owner.goto(`${origin}/owner`);
  await opened("acceptance");
  const leftover = join(area("acceptance"), "before-loss.png");
  const written = await run(
    "acceptance",
    `const page = await context.newPage(); await page.goto("${origin}/"); await page.screenshot({ path: artifacts + "/before-loss.png" }); return "written"`,
    "--timeout",
    "20000",
  );
  expect(written.body.value).toBe("written");
  expect(existsSync(leftover)).toBe(true);
  // Only the host runs from the installed prefix; cmd starts a Windows host by its wrapper.
  const hostCommand = windows ? hostBinary : `${hostBinary} chrome-extension://`;
  const [lost, ...others] = processes(hostCommand);
  expect(lost).toBeTypeOf("number");
  expect(others).toEqual([]);
  process.kill(lost as number, "SIGKILL");
  // The extension sees its port close, releases the agent tabs and starts a new host.
  let status: Result | undefined;
  for (let attempt = 0; attempt < 150; attempt++) {
    await Bun.sleep(100);
    status = await cli("status");
    if (status.code === 0 && status.body.enabled === true) break;
  }
  expect(status?.body.enabled).toBe(true);
  const [replacement, ...extra] = processes(hostCommand);
  expect(replacement).not.toBe(lost);
  expect(extra).toEqual([]);
  // No executor outlives its host, and the dead host's artifacts are gone.
  expect(processes(cdpEndpoint)).toEqual([]);
  expect(existsSync(leftover)).toBe(false);
  await expect
    .poll(async () => (await cli("session", "ownership")).body.groups, {
      timeout: 25_000,
    })
    .not.toContainEqual(
      expect.objectContaining({
        identity: expect.objectContaining({ project: "acceptance" }),
      }),
    );
  const reopened = await opened("acceptance");
  expect(Number(reopened.body.tabs)).toBe(0);
  const reclaimed = await run(
    "acceptance",
    "[state.value === undefined, context.pages().length].join(' ')",
  );
  expect(reclaimed.body.value).toBe("true 0");
  expect(owner?.url()).toBe(`${origin}/owner`);
});

test("closing a session cleans only its own area", async () => {
  const saved = await observer.newPage();
  await saved.goto("chrome://sync-internals/");
  try {
    const group = await savedGroup(saved, "acceptance");
    expect((await cli("session", "close", "acceptance")).code).toBe(0);
    await savedGroupRemoved(saved, group);
    expect(await observed("/")).toBeUndefined();
    expect(await observed("/owner")).toBeDefined();
    expect(existsSync(area("acceptance"))).toBe(false);
    expect(await observed("/frame")).toBeUndefined();
    expect((await run("acceptance", "1")).body.error).toBe("session_not_found");
  } finally {
    await saved.close();
  }
});

test("closing the last agent group of a window deletes its saved record", async () => {
  const project = "sole-window";
  const saved = await observer.newPage();
  await saved.goto("chrome://sync-internals/");
  const inspector = await observer.newPage();
  await inspector.goto(`chrome-extension://${extensionId}/popup.html`);
  let window: number | undefined;
  try {
    const space = await inspector.evaluate(async () => {
      const window = await chrome.windows.create({ url: "about:blank", focused: true });
      const seed = window?.tabs?.[0]?.id;
      if (window?.id === undefined || seed === undefined) throw new Error("test window missing");
      return { window: window.id, seed };
    });
    window = space.window;
    await opened(project);
    expect(
      (
        await run(
          project,
          `const page = await context.newPage(); await page.goto("${origin}/?sole-window"); return "ready"`,
        )
      ).body.value,
    ).toBe("ready");
    const page = await observed("/?sole-window");
    expect(page).toBeDefined();
    const alone = await inspector.evaluate(
      async ({ url, window, seed }) => {
        const [tab] = await chrome.tabs.query({ url });
        if (!tab || tab.groupId < 0) throw new Error("agent group missing");
        const group = await chrome.tabGroups.get(tab.groupId);
        if (group.windowId !== window) throw new Error("agent group left its initial window");
        await chrome.tabs.remove(seed);
        const tabs = await chrome.tabs.query({ windowId: group.windowId });
        return { id: group.id, groups: tabs.map((tab) => tab.groupId) };
      },
      { ...space, url: `${origin}/?sole-window` },
    );
    expect(alone.groups).toEqual([alone.id, alone.id]);
    const group = await savedGroup(saved, project);
    expect((await cli("session", "close", project, "--close-tabs")).code).toBe(0);
    expect(page?.isClosed()).toBe(true);
    await savedGroupRemoved(saved, group);
  } finally {
    await cli("session", "close", project, "--close-tabs");
    if (window !== undefined)
      await inspector.evaluate((id) => chrome.windows.remove(id).catch(() => {}), window);
    await inspector.close();
    await saved.close();
  }
});

test("host loss automatically removes an abandoned agent group", async () => {
  const owner = await observer.newPage();
  await owner.goto(`${origin}/owner`);
  const inspector = await observer.newPage();
  await inspector.goto(`chrome-extension://${extensionId}/popup.html`);
  const saved = await observer.newPage();
  await saved.goto("chrome://sync-internals/");
  try {
    await opened("lost-cleanup");
    const identity = await savedGroup(saved, "lost-cleanup");
    expect(
      (
        await run(
          "lost-cleanup",
          `const page = await context.newPage(); await page.goto("${origin}/?lost-cleanup"); return await page.title()`,
        )
      ).body.value,
    ).toBe("Fixture");
    const abandoned = await observed("/?lost-cleanup");
    expect(abandoned).toBeDefined();
    const group = await inspector.evaluate(async (url) => {
      const api = globalThis as unknown as {
        chrome: { tabs: { query(info: object): Promise<{ groupId: number }[]> } };
      };
      return (await api.chrome.tabs.query({ url }))[0]?.groupId;
    }, `${origin}/?lost-cleanup`);
    expect(group).toBeTypeOf("number");
    const hostCommand = windows ? hostBinary : `${hostBinary} chrome-extension://`;
    const [lost, ...others] = processes(hostCommand);
    expect(others).toEqual([]);
    expect(lost).toBeTypeOf("number");
    process.kill(lost as number, "SIGKILL");
    let ready = false;
    for (let attempt = 0; attempt < 150; attempt++) {
      await Bun.sleep(100);
      if ((await cli("status")).body.enabled === true) {
        ready = true;
        break;
      }
    }
    expect(ready).toBe(true);
    // Chrome closes the site tab before it ungroups the service tab. Wait for both.
    await expect
      .poll(
        async () => {
          if (!abandoned?.isClosed()) return false;
          return inspector.evaluate(
            (id) =>
              chrome.tabGroups.get(id as number).then(
                () => false,
                () => true,
              ),
            group,
          );
        },
        { timeout: 25_000 },
      )
      .toBe(true);
    await savedGroupRemoved(saved, identity);
    expect(owner.isClosed()).toBe(false);
    expect(owner.url()).toBe(`${origin}/owner`);
    expect(processes(cdpEndpoint)).toHaveLength(0);
    expect((await opened("lost-cleanup")).body.tabs).toBe(0);
    expect((await cli("session", "close", "lost-cleanup")).code).toBe(0);
  } finally {
    await saved.close();
    await inspector.close();
    await owner.close();
  }
});

test("exact-generation reclaim after executor loss preserves a foreign tab in the same group", async () => {
  const project = "reclaim-fixture";
  const created = await cli("session", "new", project, "--recoverable");
  expect(created.code).toBe(0);
  const owner = await observer.newPage();
  const inspector = await observer.newPage();
  const stdin = JSON.stringify(created.body);
  const reclaim = async (handle: string) => {
    const child = Bun.spawn([binary, "session", "reclaim"], {
      env,
      stdin: Buffer.from(handle),
      stdout: "ignore",
      stderr: "ignore",
    });
    return child.exited;
  };
  try {
    await opened(project);
    const result = await run(
      project,
      `const page = await context.newPage(); await page.goto("${origin}/?reclaim"); return "ready"`,
    );
    expect(result.body.value).toBe("ready");
    await owner.goto(`${origin}/?foreign-reclaim`);
    await inspector.goto(`chrome-extension://${extensionId}/popup.html`);
    await inspector.evaluate(
      async ({ owned, foreign }) => {
        const api = globalThis as unknown as {
          chrome: {
            tabs: {
              query(info: object): Promise<{ id?: number; groupId: number }[]>;
              group(options: { tabIds: number[]; groupId: number }): Promise<number>;
            };
          };
        };
        const [agent] = await api.chrome.tabs.query({ url: owned });
        const [other] = await api.chrome.tabs.query({ url: foreign });
        if (!agent || agent.groupId < 0 || other?.id === undefined)
          throw new Error("missing test tabs");
        await api.chrome.tabs.group({ tabIds: [other.id], groupId: agent.groupId });
      },
      { owned: `${origin}/?reclaim`, foreign: `${origin}/?foreign-reclaim` },
    );
    const pids = processes(area(project));
    expect(pids.length).toBeGreaterThan(0);
    for (const pid of pids) process.kill(pid, "SIGKILL");
    await expect.poll(() => processes(area(project)), { timeout: 10_000 }).toEqual([]);
    expect((await cli("session", "ownership")).body.groups).toContainEqual(
      expect.objectContaining({
        identity: expect.objectContaining({ project }),
        tabs: 2,
        verifiedTabs: 1,
      }),
    );
    expect(await reclaim(JSON.stringify({ ...created.body, generation: "wrong" }))).toBe(2);
    const owned = await observed("/?reclaim");
    expect(owned?.isClosed()).toBe(false);
    expect(await reclaim(stdin)).toBe(0);
    expect(owned?.isClosed()).toBe(true);
    expect(owner.isClosed()).toBe(false);
    expect((await cli("session", "ownership")).body.owner_review).toContainEqual({
      project,
      tabs: 1,
    });
    await opened(project);
    expect(await reclaim(stdin)).toBe(0);
    expect((await cli("session", "list")).body).toContainEqual(
      expect.objectContaining({ project, executor: true }),
    );
  } finally {
    await cli("session", "close", project);
    await inspector.close();
    await owner.close();
  }
}, 60_000);

type PausedRemoval = {
  attempted: boolean;
  resume: () => void;
  restore: () => void;
};

test.skipIf(windows)(
  "an unconfirmed exact close remains recoverable after the native host reconnects",
  async () => {
    const project = "reconnect-close";
    const created = await cli("session", "new", project, "--recoverable");
    expect(created.code).toBe(0);
    const worker = observer.serviceWorkers().find((each) => each.url().includes(extensionId));
    if (!worker) throw new Error("browser extension worker is unavailable");
    const ownedUrl = `${origin}/?reconnect-close`;
    const owner = await observer.newPage();
    await owner.goto(`${origin}/?reconnect-owner`);
    let interrupted: Promise<Result> | undefined;
    const reclaim = async () => {
      const child = Bun.spawn([binary, "session", "reclaim"], {
        env,
        stdin: Buffer.from(JSON.stringify(created.body)),
        stdout: "pipe",
        stderr: "ignore",
      });
      const body = JSON.parse(await new Response(child.stdout).text()) as Record<string, unknown>;
      return { code: await child.exited, body };
    };
    try {
      const opened = await run(
        project,
        `const page = await context.newPage(); await page.goto(${JSON.stringify(ownedUrl)}); return "ready"`,
      );
      expect(opened.body.value).toBe("ready");
      await worker.evaluate(
        async ({ ownedUrl, ownerUrl }) => {
          const [agent] = await chrome.tabs.query({ url: ownedUrl });
          const [foreign] = await chrome.tabs.query({ url: ownerUrl });
          if (agent?.id === undefined || agent.groupId < 0 || foreign?.id === undefined)
            throw new Error("missing test tabs");
          await chrome.tabs.group({ tabIds: [foreign.id], groupId: agent.groupId });
          const remove = chrome.tabs.remove;
          const paused = Promise.withResolvers<void>();
          const fixture: PausedRemoval = {
            attempted: false,
            resume: paused.resolve,
            restore: () => {
              chrome.tabs.remove = remove;
            },
          };
          Object.assign(globalThis, { pausedRemoval: fixture });
          chrome.tabs.remove = async (ids) => {
            if (ids !== agent.id) return remove(Array.isArray(ids) ? ids : [ids]);
            fixture.attempted = true;
            // Model an acknowledged removal that leaves this Chrome tab in place.
            await paused.promise;
          };
        },
        { ownedUrl, ownerUrl: owner.url() },
      );
      interrupted = cli("session", "close", project);
      await expect
        .poll(() =>
          worker.evaluate(
            () => (globalThis as { pausedRemoval?: PausedRemoval }).pausedRemoval?.attempted,
          ),
        )
        .toBe(true);
      const hostCommand = `${hostBinary} chrome-extension://`;
      const hosts = processes(hostCommand);
      expect(hosts).toHaveLength(1);
      const lost = hosts[0];
      if (lost === undefined) throw new Error("test host is unavailable");
      process.kill(lost, "SIGKILL");
      await expect
        .poll(async () => (await cli("status")).body.enabled, { timeout: 15_000 })
        .toBe(true);
      expect(processes(hostCommand)).not.toContain(lost);
      expect((await interrupted).code).not.toBe(0);
      await worker.evaluate(() =>
        (globalThis as { pausedRemoval?: PausedRemoval }).pausedRemoval?.resume(),
      );

      const unconfirmed = await reclaim();
      expect(unconfirmed.body.error).toBe("cleanup_unconfirmed");
      expect((await cli("session", "ownership")).body.groups).toContainEqual(
        expect.objectContaining({
          identity: expect.objectContaining({ project }),
          verifiedTabs: 1,
        }),
      );
      expect(await observed("/?reconnect-close")).toBeDefined();
      expect(owner.isClosed()).toBe(false);

      await worker.evaluate(() =>
        (globalThis as { pausedRemoval?: PausedRemoval }).pausedRemoval?.restore(),
      );
      expect((await reclaim()).code).toBe(0);
      expect(await observed("/?reconnect-close")).toBeUndefined();
      expect(owner.isClosed()).toBe(false);
      expect((await cli("session", "ownership")).body.owner_review).toContainEqual({
        project,
        tabs: 1,
      });
    } finally {
      await worker
        .evaluate(() => {
          const fixture = (globalThis as { pausedRemoval?: PausedRemoval }).pausedRemoval;
          fixture?.resume();
          fixture?.restore();
        })
        .catch(() => undefined);
      await interrupted?.catch(() => undefined);
      await cli("session", "close", project);
      await owner.close();
    }
  },
  60_000,
);

// The extension reloads itself when its installed files are newer, which ends
// this host. Chrome for Testing disables command-line extensions on reload, so
// the reloaded build itself is verified in a Load-unpacked browser.
// A store install on a device without the host: the popup says the host is missing and links to
// its setup, and the footer links to the privacy policy. On Windows the registry registration of
// this run reaches every Chrome for Testing profile, so a fresh profile still finds the host.
test.skipIf(Bun.which("ffmpeg") === null)(
  "a real video recording survives the complete idle lease and then closes cleanly",
  async () => {
    const project = "video-idle";
    const saved = await observer.newPage();
    await saved.goto("chrome://sync-internals/");
    await opened("plain-idle");
    expect(
      (
        await run(
          "plain-idle",
          `const page = await context.newPage(); await page.goto("${origin}/?plain-idle"); return "idle"`,
        )
      ).body.value,
    ).toBe("idle");
    const plain = await observed("/?plain-idle");
    await opened(project);
    try {
      const started = await run(
        project,
        `state.page = await context.newPage(); await state.page.goto("${origin}/?video-idle"); state.video = await recording.start({page: state.page, outputPath: artifacts + "/idle.mp4", frameRate: 1, maxSize: 160, maxDurationMs: 0}); return "recording"`,
        "--timeout",
        "25000",
      );
      expect(started.body.value).toBe("recording");
      const plainGroup = await savedGroup(saved, "plain-idle");
      const videoGroup = await savedGroup(saved, project);
      const idle = Number((await cli("capabilities")).body.idle_timeout_ms);
      expect(idle).toBe(300000);
      const deadline = Date.now() + idle + 10000;
      // These are no agent operations: the execution lease must remain untouched throughout.
      while (Date.now() < deadline) await Bun.sleep(Math.min(1000, deadline - Date.now()));
      expect(plain?.isClosed()).toBe(true);
      await savedGroupRemoved(saved, plainGroup);
      expect(await savedGroups(saved)).toContainEqual({ guid: videoGroup, title: project });
      expect((await cli("session", "list")).body).not.toContainEqual(
        expect.objectContaining({ project: "plain-idle" }),
      );
      expect((await cli("session", "list")).body).toContainEqual({
        project,
        tabs: 1,
        executor: true,
      });
      expect(
        (await run(project, 'await state.video.stop(); return "stopped"', "--timeout", "25000"))
          .body.value,
      ).toBe("stopped");
      const page = await observed("/?video-idle");
      expect(page?.isClosed()).toBe(false);
      expect((await cli("session", "close", project, "--close-tabs")).code).toBe(0);
      expect(page?.isClosed()).toBe(true);
      await savedGroupRemoved(saved, videoGroup);
    } finally {
      await cli("session", "close", project, "--close-tabs");
      await cli("session", "close", "plain-idle", "--close-tabs");
      await saved.close();
    }
  },
  420000,
);

test.skipIf(windows)("without the host the popup links to its setup", async () => {
  const fresh = await launchFixture(mkdtempSync(join(root, "no-host-")), {
    executablePath: chromeExecutable,
    headless: true,
    env,
    args: [`--disable-extensions-except=${installed}`, `--load-extension=${installed}`],
  });
  try {
    const popup = await fresh.newPage();
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    // A fresh profile starts the extension's worker first; on a loaded runner that takes a while.
    // A timeout names the state the popup shows instead.
    await popup
      .waitForFunction(() => document.getElementById("setup")?.hidden === false, undefined, {
        timeout: 60_000,
      })
      .catch(async (error: Error) => {
        const shown = await popup.evaluate(() => ({ ...document.body.dataset }));
        throw new Error(`${error.message}; the popup shows ${JSON.stringify(shown)}`);
      });
    expect(await popup.evaluate(() => document.body.dataset.link)).toBe("down");
    expect(
      (await popup.locator("#setup a").getAttribute("href"))?.endsWith("/docs/desktop.md#install"),
    ).toBe(true);
    expect(
      (await popup.locator('footer a[data-i18n="privacyPolicy"]').getAttribute("href"))?.endsWith(
        "/docs/privacy.md",
      ),
    ).toBe(true);
    await popup.setViewportSize({ width: 320, height: 600 });
    await popup.locator("select[data-language]").selectOption("kk");
    await popup.waitForFunction(() => document.documentElement.lang === "kk");
    await popup.evaluate(async () => {
      document.body.getBoundingClientRect();
      await document.fonts.ready;
    });
    expect(await popup.locator("#setup").isVisible()).toBe(true);
    expect(await popup.evaluate(() => document.body.scrollHeight)).toBeLessThanOrEqual(600);
    const copy = popup.locator(".consent-copy");
    // Exercise overflow even when the platform's font fits the default copy.
    const hasOverflow = await copy.evaluate((element) => {
      element.style.fontSize = "200%";
      return element.scrollHeight > element.clientHeight;
    });
    expect(hasOverflow).toBe(true);
    const controls = await popup.locator("#consent [data-consent-profile], #consent-privacy").all();
    expect(controls).toHaveLength(4);
    for (const control of controls) {
      const box = await control.boundingBox();
      expect(box && box.y + box.height).toBeLessThanOrEqual(600);
    }
    await popup.bringToFront();
    try {
      const title = await popup.locator("#consent-title").textContent();
      expect(title).toBeTruthy();
      expect(await popup.getByRole("region", { name: title ?? "", exact: true }).count()).toBe(1);
      expect(await copy.getAttribute("tabindex")).toBe("0");
      // Start at the preceding link; only Tab may move focus into the scroll region.
      await popup.locator("#install-link").focus();
      await popup.keyboard.press("Tab");
      expect(
        await copy.evaluate((element) => document.hasFocus() && element === document.activeElement),
      ).toBe(true);
      expect(
        await copy.evaluate((element) => {
          const { outlineStyle, outlineWidth } = getComputedStyle(element);
          return (
            element.matches(":focus-visible") &&
            outlineStyle === "solid" &&
            Number.parseFloat(outlineWidth) > 0
          );
        }),
      ).toBe(true);
      const before = await copy.evaluate((element) => element.scrollTop);
      await popup.keyboard.press("ArrowDown");
      await popup.waitForFunction(
        (before) => (document.querySelector(".consent-copy")?.scrollTop ?? 0) > before,
        before,
      );
      const scrolled = await copy.evaluate((element) => element.scrollTop);
      await popup.keyboard.press("ArrowUp");
      await popup.waitForFunction(
        (scrolled) => (document.querySelector(".consent-copy")?.scrollTop ?? 0) < scrolled,
        scrolled,
      );
      await popup.keyboard.press("Tab");
      // macOS keyboard navigation may skip buttons and focus the consent privacy link.
      expect(
        await popup.evaluate(() =>
          document.activeElement?.matches("#consent [data-consent-profile], #consent-privacy"),
        ),
      ).toBe(true);
    } catch (error) {
      const diagnostics = await copy.evaluate((element) => ({
        hasFocus: document.hasFocus(),
        activeElement:
          document.activeElement === element ? "consent-copy" : document.activeElement?.tagName,
        scrollTop: element.scrollTop,
        scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight,
      }));
      throw new Error(`Consent keyboard navigation failed: ${JSON.stringify(diagnostics)}`, {
        cause: error,
      });
    }
  } finally {
    await fresh.close();
  }
  // With the host the notice stays hidden.
  const connected = await observer.newPage();
  await connected.goto(`chrome-extension://${extensionId}/popup.html`);
  // Rendered once the worker answers: "ok" or, with agent control off, "off".
  await connected.waitForFunction(() => ["ok", "off"].includes(document.body.dataset.link ?? ""));
  expect(await connected.locator("#setup").isHidden()).toBe(true);
  await connected.close();
});

test("a killed executor reports not ready, signals state loss once, and recovers on the next run", async () => {
  const project = "executor-crash";
  await opened(project);
  try {
    const setup = await run(
      project,
      `state.page = await context.newPage(); await state.page.goto("${origin}/"); state.marker = "kept"; return "ready"`,
      "--timeout",
      "20000",
    );
    expect(setup.code).toBe(0);
    expect(setup.body.value).toBe("ready");
    expect((await cli("session", "list")).body).toContainEqual({
      project,
      tabs: 1,
      executor: true,
    });
    const sessionArea = area(project);
    const pids = processes(sessionArea);
    expect(pids.length).toBeGreaterThanOrEqual(1);
    for (const pid of pids) process.kill(pid, "SIGKILL");
    // The command line can disappear before the child is waitable.
    await expect
      .poll(async () => (await cli("session", "list")).body, { timeout: 10_000 })
      .toContainEqual({ project, tabs: 1, executor: false });
    // The first run after a ready executor dies reports `executor_unavailable` so the caller knows
    // JS `state` is gone, then clears the dead child for the next run.
    const lost = await run(project, "state.marker ?? 'reset'");
    expect(lost.code).toBe(2);
    expect(lost.body.error).toBe("executor_unavailable");
    // The following run refreshes the tab group and starts a fresh executor on the same tab.
    const recovered = await run(
      project,
      "[state.marker === undefined, context.pages().map((page) => page.url()).join(',')].join(' ')",
      "--timeout",
      "20000",
    );
    expect(recovered.code).toBe(0);
    expect(recovered.body.value).toBe(`true ${origin}/`);
    expect((await cli("session", "list")).body).toContainEqual({
      project,
      tabs: 1,
      executor: true,
    });
  } finally {
    await cli("session", "close", project, "--close-tabs");
  }
}, 60_000);

test("a broken host.json runtime is reported in status and recovers live when repaired", async () => {
  const hostConfigPath = join(configuration, "host.json");
  const original = readFileSync(hostConfigPath, "utf8");
  const parsed = JSON.parse(original) as { bun: string; executor: string };
  try {
    writeFileSync(
      hostConfigPath,
      JSON.stringify({ bun: join(root, "missing-bun-sentinel"), executor: parsed.executor }),
    );
    const missing = await cli("status");
    expect(missing.code).toBe(0);
    expect(missing.body.enabled).toBe(true);
    expect(missing.body.executor_ready).toBe(false);
    expect(missing.body.executor_error).toBe("bun_missing");
    expect((await cli("capabilities")).body.browser_ready).toBe(false);
    const refused = await cli("session", "new", "broken-runtime");
    expect(refused.code).toBe(2);
    expect(refused.body.error).toBe("executor_unavailable");
    expect((await cli("session", "list")).body).not.toContainEqual(
      expect.objectContaining({ project: "broken-runtime" }),
    );

    // Malformed host.json fails closed and does not ask the host to restart.
    writeFileSync(hostConfigPath, "{not-valid-json");
    const malformed = await cli("status");
    expect(malformed.code).toBe(0);
    expect(malformed.body.executor_ready).toBe(false);
    expect(malformed.body.executor_error).toBe("config_invalid");
    expect((await cli("capabilities")).body.browser_ready).toBe(false);
    expect((await cli("update")).body).toEqual({ reload: false, restart: false });

    // Restoring host.json recovers health and session execution live without restarting Chrome.
    writeFileSync(hostConfigPath, original);
    const healthy = await cli("status");
    expect(healthy.code).toBe(0);
    expect(healthy.body.enabled).toBe(true);
    expect(healthy.body.executor_ready).toBeUndefined();
    expect(healthy.body.executor_error).toBeUndefined();
    expect((await cli("capabilities")).body.browser_ready).toBe(true);
    await opened("recovered-runtime");
    const executed = await run("recovered-runtime", "1 + 1");
    expect(executed.code).toBe(0);
    expect(executed.body.value).toBe("2");
  } finally {
    writeFileSync(hostConfigPath, original);
    await cli("session", "close", "recovered-runtime", "--close-tabs");
    await cli("session", "close", "broken-runtime", "--close-tabs");
  }
}, 60_000);

// An install that changes only the host replaces its binary under the same path. Once no session
// needs the running host, `update` ends it, and the extension starts the new binary when it
// reconnects. Windows cannot rename a file over a running executable.
test.skipIf(windows)("a replaced host binary takes over once no session is open", async () => {
  const fresh = `${hostBinary}.new`;
  cpSync(binary, fresh);
  chmodSync(fresh, 0o755);
  renameSync(fresh, hostBinary);
  await opened("restart");
  expect((await cli("update")).body).toEqual({ reload: false, restart: false });
  const listed = (await cli("session", "list")).body as unknown as { project: string }[];
  for (const { project } of listed) await cli("session", "close", project);
  expect((await cli("update")).body).toEqual({ reload: false, restart: true });
  // The host ends; the extension reconnects about a second later and starts the installed binary.
  let enabled: unknown;
  for (let attempt = 0; attempt < 100 && enabled !== true; attempt++) {
    await Bun.sleep(100);
    enabled = (await cli("status")).body.enabled;
  }
  expect(enabled).toBe(true);
  expect(readFileSync(hostLog, "utf8")).toContain('"error.type":"restarting"');
  // The new host runs the installed binary: nothing is newer, so it stays.
  expect((await cli("update")).body).toEqual({ reload: false, restart: false });
});

test.skipIf(process.platform !== "linux")(
  "Chrome session restore quarantines a group without numeric tab authority",
  async () => {
    const project = "restore-quarantine";
    await opened(project);
    const result = await run(
      project,
      `const page = await context.newPage(); await page.goto("${origin}/?restored"); return "ready"`,
    );
    expect(result.body.value).toBe("ready");
    const isProject = (entry: { identity?: { project?: string } }) =>
      entry.identity?.project === project;
    const active = (await cli("session", "ownership")).body.groups as {
      identity: { project: string; id: string };
    }[];
    const group = active.find(isProject)?.identity.id;
    expect(group).toBeDefined();
    await observer.close();
    observer = await launchObserver(true);
    await expect
      .poll(async () => (await cli("session", "ownership")).body.groups, {
        timeout: 35_000,
      })
      .toContainEqual(
        expect.objectContaining({
          identity: expect.objectContaining({ project, id: group }),
          state: "quarantined",
          tabs: 1,
          verifiedTabs: 0,
        }),
      );
    expect((await cli("session", "close", project)).code).toBe(2);
    expect(await observed("/?restored")).toBeDefined();
  },
  60_000,
);

test("an updated install asks the unpacked extension to reload", async () => {
  const manifestPath = join(installed, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  expect((await cli("status")).body.extension).toBe(manifest.version);
  expect((await cli("update")).body).toEqual({ reload: false, restart: false });
  const page = await observer.newPage();
  try {
    await page.goto(`chrome-extension://${extensionId}/popup.html`);
    expect(await page.evaluate(async () => (await chrome.management.getSelf()).installType)).toBe(
      "development",
    );
  } finally {
    await page.close();
  }
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, version: "9.9.9" }));
  expect((await cli("update")).body).toEqual({ reload: true, restart: false });
  let status: unknown;
  for (let attempt = 0; attempt < 50 && status !== "unavailable"; attempt++) {
    await Bun.sleep(100);
    status = (await cli("status")).body.error;
  }
  expect(status).toBe("unavailable");
  expect(readFileSync(hostLog, "utf8")).toContain('"error.type":"extension_closed"');
});

test("browser exit leaves no host or sockets", async () => {
  await observer.close();
  await Bun.sleep(500);
  const status = await cli("status");
  expect(status).toEqual({ code: 2, body: expect.objectContaining({ error: "unavailable" }) });
  expect(present(join(runtime, "control.sock"))).toBe(false);
  expect(present(join(runtime, "cdp.sock"))).toBe(false);
});

test("host telemetry is schema-valid and carries no page data", () => {
  const lines = readFileSync(hostLog, "utf8").trim().split("\n");
  const events = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  const names = new Set(events.map((event) => event["event.name"]));
  for (const name of [
    "browser.observation.full",
    "browser.session.opened",
    "browser.execute.completed",
    "browser.control.disabled",
    "browser.session.closed",
    "browser.extension.reload",
    "browser.execute.cancelled",
    "browser.host.stopped",
    // The extension's own work, reported through the host: the fixture extension's frame forced a
    // detach that was restored, and the session of a replaced executor was refreshed.
    "browser.target.reattached",
    "browser.session.refreshed",
    "browser.executor.failed",
  ]) {
    expect(names).toContain(name);
  }
  // Every connection starts Off until the host build and owner consent are known.
  expect(names).not.toContain("browser.host.started");
  expect(names).not.toContain("browser.extension.connected");
  expect(names).not.toContain("logging.fields.rejected");
  expect(names).not.toContain("logging.event.rejected");
  const text = lines.join("\n");
  for (const secret of [
    `127.0.0.1:${fixture.port}`,
    "Increment",
    "state.page",
    "Popup target",
    "/owner",
    "foreign-extension",
    "chrome-extension://",
    "missing-bun-sentinel",
  ]) {
    expect(text).not.toContain(secret);
  }
  for (const event of events) expect(event["service.name"]).toBe("nddev-browseruse");
});
