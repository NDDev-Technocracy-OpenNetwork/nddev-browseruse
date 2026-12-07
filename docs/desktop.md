# Desktop browsers

On a computer, agents work in the owner's own Chrome, Chrome Beta, Chrome for Testing or Chromium,
inside tab groups created for their sessions. Phones are described in [mobile.md](mobile.md).

## Layout

| Path | What it is |
|---|---|
| `packages/desktop/extension` | The MV3 extension, in strict TypeScript, built to the checked-in `*.js` files |
| `src/host` | The Rust native host that Chrome starts for the extension (native messaging on stdin and stdout) |
| `packages/executor` | The Bun executor that runs agent code, shared with phones |
| `src/mobile` | The phone link, which takes the extension's place on phones |

## How it works

- **The extension** attaches `chrome.debugger` only to tabs it created for the session. It relays their CDP
  traffic to the host through native messaging, and answers the host's `claim`, `open`, `close`,
  `release`, `cdp`, `tabs` and `forget` requests.
- **The host** serves agents on its private control socket and runs each session's code in an
  executor, connected to a session-scoped CDP endpoint.
- **The owner's controls** are in the extension's popup:
  - the switch, which turns agent control on or off;
  - the observation profile, Full, Standard or Off ([observability.md](observability.md));
  - the prominent disclosure on first use or an upgrade that needs renewed acceptance.
- **Owner actions.** Moving a tab into an agent group does not share it. An agent can work only
  in a tab created by its own session. The owner can pin an element in a verified agent tab
  with the context menu.

Every agent group contains an owner service tab. It shows the group's state, uptime, site-tab
count, inactivity countdown and aggregate execution counts/durations. Off discards and hides
the analytics. The service tab is excluded from agent browser targets. Its controls end the
group either by closing its verified pages or by keeping them without agent control.

Explicit session close removes the service tab and verified session pages, leaving other tabs
untouched. `--keep-tabs` retains the pages in a marked group. An abandoned session expires after
five minutes without work; a running execution or active recording suspends that lease.
Merely looking at analytics does not renew it.
Losing the native host also ends its groups. Closing, moving or navigating the service tab ends
its old group while preserving a tab the owner took back. Such a generation is
recorded as abandoned: its verified site tabs are never deleted later, the old
identity cannot wedge ownership recovery, and a new live generation may replace it.
The ownership inventory reports it as `abandoned` until the generation is retired.

Recovery uses a bounded local registry together with a unique service tab, including after
browser group IDs change. Conflicting or duplicated markers preserve the browser area and refuse
replacement until ownership is unambiguous. Groups left by older builds without a marker cannot
be identified safely after extension reload/update or a whole-browser restart clears their old
session-storage mapping; a title alone never authorizes deletion. An acknowledged close can
leave an unverified tab with the same group title. After close, use `session list` to find
`owner_unknown` or quarantined entries and the notice “Owner unknown; for the owner to review.”
`session ownership` shows the ownership inventory and its verified tab counts. An unmarked group
matching the old blue-green group convention can also be an ordinary owner group. Leave its
pages in place for the owner to review.

Retirement ungroups its verified service tab before deleting it, so the last agent group of a
window does not remain as a saved group. Chrome's independent saving/sync behavior also depends
on browser/account settings. Externally closing the whole window can retain a saved record;
that recovery boundary is tracked in [#27](https://github.com/NDDev-Technocracy-OpenNetwork/nddev-browseruse/issues/27).
For an explicitly owner-selected old group, Chrome's Ungroup keeps its local pages and removes
the group across the account's devices. Closing a group alone retains its saved record.

Video recording holds a separate, bounded native reservation. Only a live encoder renews it;
stopping the recording, losing its executor or missing renewals removes that protection.
Renewals do not count as agent work or reset the idle countdown. The host also expires a person
recording's capture at its configured maximum duration even if no more frames arrive.

## Browsers

`install --browser` registers the host for one browser's user profile root. It
can be repeated to register several supported browser channels in one command.
The output lists every installation; a registration failure is reported as an
error rather than silently ignored:

| Name | Browser |
|---|---|
| `chrome`, `chrome-beta`, `chrome-dev`, `chrome-canary` | Google Chrome and its channels |
| `chrome-for-testing`, `chromium` | Unbranded builds |
| `edge`, `edge-beta`, `edge-dev` | Microsoft Edge and its channels |
| `brave` | Brave |

Other Chromium browsers can use `--host-dir <their NativeMessagingHosts folder>`.
Registration support does not qualify a browser: it must expose compatible debugger,
tab-group and native-messaging APIs. Firefox has no implementation in this product.

## Build and validation

On a build host, run `just setup`, then `just verify`. Setup builds the Rust
project helper and installs pinned dependencies. It first reuses a matching Bun
from the project or PATH; npm is only a native-runtime bootstrap when neither is
available. Both JavaScript dependency graphs are installed and run with Bun.
Run `just check` from a prepared checkout. It is read-only and offline and does
not build the product. The helper and pinned dependencies must already be
available for the checkout and compatible with the check host's platform.
Tests, builds and isolated browser acceptance run on supported build hosts.

The browser check uses `NDDEV_BROWSERUSE_TEST_CHROME` when explicitly supplied, or downloads
the pinned Chrome for Testing archive after checking its size and SHA-256.
Chromium's sandbox remains enabled. The isolated Linux SUID sandbox helper
requires permission to set its owner and mode; failure stops the check.
No owner profile or native-host registration is used for acceptance.
The isolated browser uses Chromium's file-backed local sync backend to check actual saved group
GUIDs, with positive controls before retirement. It uses no account or remote sync service.

`just verify-staged /absolute/new/native-packet` runs the checks, builds the release
host, stages its executor/dependencies/extension and runs acceptance against those
exact files. Full dev macOS/Windows CI uploads that tested directory. A new output
directory is required; an existing packet is never overwritten.

The shared full Linux check leaves `dist/qualified-linux.zip`: its exact staged native
packet, measured browser report, extension ZIPs, authentic captures and rendered store
material. The archive contains hidden runtime files and retains executable modes.
Other supported platforms still run native acceptance through `just verify`;
the Linux CI result supplies the common store packet.
GitHub's Linux image carries no ffmpeg, so on that runner `just setup` installs the build
of the image's distribution, and the qualification executes the video cases with it.
Pull requests run `just check` and `just test` on each native target; the full
dev run qualifies its staged browser/native packet once before promotion.

After promotion to `main`, `release.yml` selects successful check, native and security
runs from the same `dev` push commit. It assembles their packets without rebuilding the
application, records sources, artifact identities, measured skips and hashes in
`QUALIFICATION.json`, then verifies every uploaded asset by downloading it before
publishing. Repeated publication reconciles the same tag and bytes; conflicting tags
or published assets are refused. Failure leaves an issue with the failed run.
This publication does not replace a running native host or submit a store listing.

## Install

Keep the downloaded native packet in a stable directory. Use the Bun version pinned
by `packageManager` in its `package.json`, installed separately for the same platform.
The packet does not install Bun globally. Video additionally needs ffmpeg on PATH.

Check the build, then register the host for the browser you use:

```sh
/absolute/native-packet/bin/nddev-browseruse --version
/absolute/native-packet/bin/nddev-browseruse install --browser chrome --bun /absolute/bun --executor /absolute/native-packet/executor/executor.ts
```

Use `chrome-beta` for Chrome Beta with a separate profile. On macOS, see the
[Chrome Beta registration table](#managed-chrome-125). Windows uses
`bin/nddev-browseruse.exe`.
Compare the source/version with the release's qualification evidence. GitHub artifact
ZIPs normalize Unix executable permissions; after extracting a macOS/Linux packet,
restore `chmod +x bin/nddev-browseruse` if the executable bit is absent.

Load the matching unpacked extension or install its store build, open the popup and
choose Full, Standard or Off. An update that requires renewed disclosure stays paused
until that choice. `Update needed` means the native host and extension need a compatible
pair; replacing only the extension does not replace the host. Close existing browser-use
sessions before changing the host, then reconnect it without restarting the browser.
Never stop another task's native host while its sessions are active.

Run the CLI by its absolute path, or put its `bin` directory on PATH. `status` must
report `enabled: true` without `executor_ready: false` before a task starts. When the configured
Bun runtime or executor script is missing, non-executable or unreadable (or `host.json` is
malformed), `status` includes `executor_ready: false` and a fixed `executor_error` class,
`capabilities.browser_ready` reports `false`, and `session new` refuses early with
`executor_unavailable` without opening an empty tab group. The host reloads `host.json` live on
health checks and executor starts (failing closed on malformed files without falling back to
defaults), so repairing the runtime or `host.json` restores sessions without restarting Chrome.
`update` also restarts an idle host when `host.json` changes to a valid new runtime path.
The public skill is included under
`skills/nddev-browseruse`; registration does not change global skills.

The native host can register one browser through `nddev-browseruse install`.
For unpacked builds, use **Load unpacked** once per browser profile, selecting a fixed,
real extension directory. Chrome reloads the directory it recorded at installation.
A package installer can stage and publish the complete new extension at that path,
register the matching native packet, then run `nddev-browseruse --local update`
after active sessions have closed. If Chrome is closed, the new host takes over when
it next connects. An existing versioned load needs a one-time switch to the fixed
directory. Keep Chrome's Developer mode enabled for the unpacked build.

Uploading a store ZIP remains an owner step. The Chrome Web Store build uses the same
source with the development key omitted. Edge's assigned store ID must also be admitted
and tested before its release.

### Managed Chrome 125+

The signed CRX uses extension ID `jhoojacnnlnonojgfgkakkllmkcemcjh`.
Register that origin before applying browser policy.

```sh
/absolute/native-packet/bin/nddev-browseruse install --browser chrome \
  --bun /absolute/bun --executor /absolute/native-packet/executor/executor.ts \
  --extension-id jhoojacnnlnonojgfgkakkllmkcemcjh
```

On Linux, add the per-ID entry below to the existing mandatory `ExtensionSettings`
policy in `/etc/opt/chrome/policies/managed/*.json`. For cloud management, Chrome reads
the optional device enrollment token from
`/etc/opt/chrome/policies/enrollment/CloudManagementEnrollmentToken`.

```json
{
  "ExtensionSettings": {
    "jhoojacnnlnonojgfgkakkllmkcemcjh": {
      "installation_mode": "force_installed",
      "update_url": "https://github.com/NDDev-Technocracy-OpenNetwork/nddev-browseruse/releases/latest/download/update.xml",
      "override_update_url": true
    }
  }
}
```

On macOS, choose native-host registration by the Chrome Beta installation's
profile directory. The app bundle ID identifies the installation.

| Chrome Beta installation | App bundle ID | Profile directory under `~/Library/Application Support/` | `install --browser` |
|---|---|---|---|
| Side-by-side | `com.google.Chrome.beta` | `Google/Chrome Beta` | `chrome-beta` |
| Non-side-by-side | `com.google.Chrome` | `Google/Chrome` | `chrome` |

Both branded Beta installations read macOS enterprise policy from
`com.google.Chrome`. With MDM, target that policy domain for `ExtensionSettings`
and the `CloudManagementEnrollmentToken` policy. The device-level enrollment
file for either installation is `/Library/Google/Chrome/CloudManagementEnrollmentToken`.
Use that file on a Mac without MDM, then restart the browser to enroll. In the
Google Admin console, add the extension by ID and custom update URL under
**Chrome browser → Apps & extensions → Users & browsers** and set **Force install**
for the enrolled browsers' organizational unit.

See [Chromium's macOS Chrome flavors](https://chromium.googlesource.com/chromium/src/+/HEAD/docs/mac/flavors_of_chrome.md),
[macOS policy loader selection](https://github.com/chromium/chromium/blob/main/chrome/browser/policy/chrome_browser_policy_connector.cc#L393-L413),
and [macOS enrollment token lookup](https://github.com/chromium/chromium/blob/main/chrome/browser/policy/browser_dm_token_storage_mac.mm#L53-L68).

Use the XML URL for policy and the versioned HTTPS CRX URL for the XML's
`codebase`. For a static mirror, serve the CRX bytes as
`application/x-chrome-extension` and serve XML as `application/xml` from a stable,
revalidated URL. Put the versioned CRX and its matching native packet in place
before advancing the XML. Allow anonymous HTTPS downloads, including Chrome's
query parameters on the XML URL. Verify both assets against the release's
`SHA256SUMS`. Chrome also verifies the signer and extension ID.

The release embeds the GitHub feed by default. A release administrator can
supply `NDDEV_BROWSERUSE_CRX_UPDATE_URL` in the signing environment for a different
embedded HTTPS feed, and `NDDEV_BROWSERUSE_CRX_CODEBASE` for the CRX URL written
into that feed:

```sh
NDDEV_BROWSERUSE_CRX_UPDATE_URL=https://downloads.example.com/browseruse/update.xml \
NDDEV_BROWSERUSE_CRX_CODEBASE=https://downloads.example.com/browseruse/vVERSION/nddev-browseruse-VERSION.crx \
  .tools/bin/nddev-browseruse-tools release-assemble /absolute/input /absolute/output
```

For an existing CRX, configure policy to override its embedded feed and
generate XML for the mirror's CRX URL without re-signing:

```sh
just update-xml /absolute/nddev-browseruse-VERSION.crx \
  https://downloads.example.com/browseruse/vVERSION/nddev-browseruse-VERSION.crx \
  /absolute/new/update.xml
```

Check the applied policy in `chrome://policy`, the installed ID and version in
`chrome://extensions`, and the native handshake with `nddev-browseruse status`.
Chrome installs and updates the extension with Developer Mode off. A fresh
managed installation has separate extension storage. Without enterprise consent
policy it requires the owner's consent before control starts, exactly as an
unmanaged installation does.

The extension also declares Chrome managed storage. An administrator can publish
this optional schema-validated policy beside force installation:

```json
{
  "enabled": true,
  "observation": "standard",
  "enterpriseConsent": true,
  "consentRevision": 1
}
```

`enabled` and `observation`, when present, are enforced over the owner's local
choices. `enterpriseConsent` applies only with a `consentRevision` greater than
or equal to the extension's current disclosure revision. The popup keeps a
non-blocking "Managed by organization policy" notice and locks the overridden
controls; it never silently changes or deletes the owner's stored choices, and
the local choices apply again when the policy is removed. Empty managed storage,
an unmanaged installation, absent managed-storage support and a normal Chrome
Web Store installation keep the same explicit consent gate as before. Policy
changes are read live through `chrome.storage.onChanged` in the `managed` area.

On Linux the administrator writes a Chrome policy file below
`/etc/opt/chrome/policies/managed/`; its extension-managed-storage shape is:

```json
{
  "3rdparty": {
    "extensions": {
      "<extension-id>": {
        "enabled": true,
        "observation": "standard",
        "enterpriseConsent": true,
        "consentRevision": 1
      }
    }
  }
}
```

On Windows the same values live in the registry key
`HKLM\Software\Policies\Google\Chrome\3rdparty\extensions\<extension-id>\policy`
(or the same key under `HKCU`): booleans and integers as DWORD values and
`observation` as a string.

On macOS through Chrome Enterprise Core, the Admin console's policy-for-extensions
JSON uses `Value` wrappers:

```json
{"enabled":{"Value":true},"observation":{"Value":"full"},"enterpriseConsent":{"Value":true},"consentRevision":{"Value":1}}
```

A custom preference plist for the domain
`com.google.Chrome.extensions.<extension-id>` carries the four unwrapped schema keys
directly. A `.mobileconfig` payload of type `com.apple.ManagedClient.preferences`
places that exact dictionary inside `Forced` -> `mcx_preference_settings`, as
[Chrome's extension policy format](https://www.chromium.org/administrators/configuring-policy-for-extensions/) describes:

```xml
<dict>
  <key>enabled</key><true/>
  <key>observation</key><string>full</string>
  <key>enterpriseConsent</key><true/>
  <key>consentRevision</key><integer>1</integer>
</dict>
```

In every operating-system shape the extension reads only the validated managed
values above; installation policy such as `ExtensionSettings` remains separate.

`nddev-browseruse status` reports the additive `control_block`,
`consent_required` and `managed_policy` diagnostics when the extension supplies
them. `status --explain` (or `doctor`) adds a short remediation explanation for
a disconnected extension, consent, the owner's switch, managed policy and an
executor startup failure.

For migration from the unpacked ID, drain the old sessions before switching and,
when no valid enterprise consent policy exists, accept the disclosure in the
managed popup.

A staged Chrome update pauses new session admission while existing sessions can
finish and close. The extension reloads after the host acknowledges the drain.
If an older host cannot acknowledge, close active sessions and update the native
host or restart Chrome to apply the staged extension. For rollback, publish the
corrected package at a higher Chrome extension version.

See [Chrome self-hosted extension updates](https://developer.chrome.com/docs/extensions/how-to/distribute/host-on-linux),
[Chrome Enterprise Core enrollment](https://support.google.com/chrome/a/answer/9301891), and
[force installation by ID and custom URL](https://support.google.com/chrome/a/answer/6177447).

## Versions

- `nddev-browseruse status` names the host's build (`host.version` and the source commit
  `host.commit`) beside the connected extension's version.
- The host and the extension speak one contract. When they do not match, for example a store
  extension older than the host, the host refuses it, `status` reports `compatible: false`, and
  the extension shows `!` on its icon and explains in its popup which side to update.

## Native configuration and migration

The installer delivers `common.toml` and `profile.toml` under the per-user `nddev-browseruse`
configuration namespace. Valid operator edits survive reinstallation. An invalid file stops
installation/startup; it is never silently replaced with defaults. `config` validates a complete
composition before writing and supports `--runtime-dir`, `--default-device`, `--default-phone`
and `--adb-server`. Use an empty string to clear runtime/device/phone overrides; ADB needs a
valid endpoint. This command edits common-source fields; manually edit the profile if it owns
the native values instead. OS `HOME`/XDG/LOCALAPPDATA locations
remain platform conventions; application values no longer come from environment variables.

Reinstallation adds a newly introduced execution-budget section only when neither installed
source declares it. Defaults come from the compiled common configuration; all prior operator
values stay. An explicitly malformed or incomplete section is rejected instead of replaced.

Migrate `NDDEV_BROWSERUSE_RUNTIME_DIR`, `NDDEV_BROWSERUSE_DEVICE`,
`NDDEV_BROWSERUSE_PHONE` to these fields and clear the old variables. A nonempty old
setting refuses an operation with `invalid_configuration`. The config and local `--version` commands remain available for repair.
Phone operations also reject legacy ADB endpoint variables. Runtime/ADB changes require finishing
existing sessions and restarting the host; CLI defaults apply to the next CLI process. Explicit
`--device`/`--phone` wins over a default, and `--local` bypasses both defaults. Forwarding needs a
peer CLI at least 0.2.5 and cannot inherit that peer's routing defaults.

The host sends only validated executor budgets to its own executor before observation starts;
operator changes apply to new executor connections. A missing/invalid budget handshake stops
Full collection. Profiles and collection-generation tokens are read atomically, and late replies
cannot restore an older collection generation after Off or a private-site change.

After Edge assigns its listing ID, run the same installer with
`--browser edge --extension-id <assigned ID>`, plus the candidate's Bun/executor paths.
It adds an exact explicit native admission while preserving existing CWS/unpacked IDs. No Edge
listing ID is needed to prepare the package. Loading it and checking the installed Edge build
remain owner steps after the card exists.


## Public UI and contracts

The popup's Licenses link opens a local screen in the selected language, with the
original Apache/MIT, bundled npm, design-system and font notices. It works without
a native-host connection and follows the system theme. Native-host/executor notices
are included in their separate installation packet.

The popup uses the canonical Apache OpenNetwork DS release pinned in
`design-system.lock.json`. The vendored web package is copied unchanged and
checked by digest. Product font faces come from that release's verified font
manifest. Chromium badge colors are projected from the same tokens, rather than
maintained as a second palette. All fonts are local; the extension loads no UI
code, fonts or message catalogs from a CDN.

The UI has English, Russian, Kazakh, Arabic and Simplified Chinese catalogs.
Arabic uses RTL; dynamic messages use i18next with ICU. Chromium's Chinese locale
directory is `zh_CN`, while the UI language identifier is `zh-CN`.

`crates/contract` declares public settings and owner-facing browser types. Utoipa
produces `contracts/openapi.json`; Hey API produces the TypeScript types. The
native TS 7 typechecker stays separate from the TS 6 compiler API package needed
by the schema producer. `config/common.toml`, `dev.toml` and `production.toml`
are validated by the same typed loader, which rejects duplicate and unknown
values. `just generate` produces the shipped public projection. Check reads
only; test rebuilds generated files in an isolated output directory to catch drift.

The build-only schema generator uses the unchanged library files of js-yaml 4.3.2.
Its unused CLI/argparse dependency is omitted from a private local library distribution.
The original MIT notice, upstream npm integrity and per-file digests are retained under
`tools/codegen/vendor/js-yaml`; check validates them and test proves identical generated
contracts. This build-only directory is excluded from native and store packets.

## Preparing a distribution without registering a browser

On a supported Linux build host, use a clean Git checkout:

```sh
just setup
just verify
just build
just stage /absolute/new/native-candidate
just package-store /absolute/new/store-packet
```

`stage` checks that the release binary reports this exact source commit through
`--version`. It copies the executor, production dependencies, unpacked extension,
bundled agent skill and original Rust/npm/DS/font license notices. Bun 1.4.4 is an
external prerequisite. Neither command changes browser registration or global
skills. Finish existing sessions before the owner applies an update.

Store packaging runs on Linux with the system `zip` and `unzip` tools. It sorts
entries, fixes timestamps/modes and omits ZIP extra fields. Chrome and Edge ZIPs
have identical engine bytes and omit the unpacked public key; `unpacked/` retains
that key and its existing ID. SHA256SUMS and source/DS metadata accompany them.
A partial directory retains INCOMPLETE.txt. Build metadata records source and
destinations; qualification is recorded separately in the release receipt after
the acceptance and visual checks. Edge's future assigned extension ID needs explicit native
admission and browser acceptance before its listing can become operational.

`just store-materials /absolute/isolated-captures /absolute/new/materials` prepares
five localized listings, permission/privacy/reviewer field copy, 1280×800 actual-popup
compositions, 440×280 promos, optional 1400×560 marquees and 128/300 px logos. Captures
come from `NDDEV_BROWSERUSE_E2E_SHOTS` on an isolated browser acceptance run. Rust owns the input
bounds, copy, provenance and output hashes; a thin sandboxed browser renderer uses the
canonical DS/font package and does not load network resources. Inspect the PNGs before
marking the packet reviewed. Store acceptance remains each store's decision.
