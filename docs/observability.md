# Observability

Browser sessions expose their lifecycle and activity through the host's observation
interface. Collection has three profiles and removes secrets before retaining data.
The extension switch can stop collection without closing the browser session.

## Profiles

The extension's popup has one switch with three positions. The host keeps the choice and every
executor follows it.

| Profile | Collected |
| --- | --- |
| **Full** (explicit choice) | Standard, plus the activity journal with content: each execution's code and result, Playwright actions with their locators and values, navigations, network requests with their redacted URLs, headers and textual bodies, console errors, warnings and failed assertions, page errors, dialogs and downloads; the recorder's network capture. |
| **Standard** | The host's lifecycle, security and outcome events, such as one per execution with its duration, outcome and error class. No URL, title, locator, value or body. |
| **Off** | Nothing new is collected or exported: no journal, no recorder, no telemetry. Records not yet written or sent are discarded. Sessions, permissions and the errors agents and the owner see keep working. |

The popup shows the profile and what it collects; `nddev-browseruse status` reports the profile the
host applies. A selected profile is not proof that collection works: the journal itself is.

## Updating the extension

A new installation or an upgrade without the current disclosure revision starts
with effective control paused and collection Off. The popup explains operational
page transfer and local activity collection, and asks the owner to choose Full,
Standard or Off. New installations suggest Standard; no choice is submitted
automatically. An existing observation preference, control switch and private
sites are retained. Confirming Off permits ordinary agent work without collecting
activity. The host version must pass the compatibility gate before work resumes.

Each native connection initially reports Off and disabled control, including after
a worker restart. Only after the host identifies a compatible build and the owner
has accepted the disclosure does the worker apply the saved preferences. Startup
and extension-connected diagnostic records suppressed during this interval are
never replayed. An older host remains paused and the popup links to installation.

## Where the data goes

```text
executor (Playwright events, raw) -> NDDev.activity -> host (Rust policy) -> activity journal
host (the browser's own events: dialogs) ---------------------------^          |
                                                     nddev-browseruse activity <-+  (agents)
host -> explicit bounded metadata sink (Standard and Full) -> local stderr
```

- **Activity journal.** The executor only collects what Playwright shows it and hands raw records
  to the host over its private browser session. The host's Rust policy (`src/activity/`) removes
  secrets, leaves noise out, folds repeats, stores bodies once by hash and writes JSON lines per
  session under the host's state directory. Dialogs come from the browser's own events, because a
  Playwright listener would keep a dialog open. Retention is one week; each session and the whole
  journal have a size bound. It outlives the session's own area, so an agent can read what an
  earlier session did.
- **Metadata diagnostics.** The executable explicitly installs a bounded local stderr writer.
  It accepts named events, outcomes, error classes, counts and durations, without URL or
  page-content fields. Executor runtime failures emit `browser.executor.failed` with fixed error
  classes (`bun_missing`, `bun_not_executable`, `executor_missing`, `config_invalid`,
  `spawn_failed`, `start_timeout`, `exited_early`, `invalid_ready`, `exited`), never filesystem
  paths or stderr. Off invalidates queued records; changing back to Full does not replay
  records from the earlier policy. Importing the Rust library initializes no subscriber.
  An embedding application owns any separately configured exporter.
- **Agents** read the journal with `nddev-browseruse activity`. It filters by session, execution,
  type, errors only and text, and prints a thin timeline by default and full records by id.

The standalone product contains no NDS telemetry SDK or automatic network exporter.
An NDS adapter composes its own context and observation transport through the public port.
The local activity journal remains separate from metadata diagnostics.

## Private sites and what the owner sees

The popup's **Private sites** lists sites, each with its subdomains, whose content the journal
never keeps. "Keep <site> private" adds the site of the owner's tab, and × removes one. Agents
still work there.

A record of a private site keeps only:
- its type and time;
- its execution, page and tab;
- its outcome: the action's name, an HTTP method and status, an execution's success.

It is marked `"private": true` and has no URL, locator, value, text, code, output, headers or body.
Console messages, toasts, dialogs and page errors of such a site are not kept at all.

Two more cases count as private:
- an execution while a private page is open, since its result may carry that page;
- a record that names no page while a private page is open.

A site made private applies at once, also to pages already open.

The popup's **What the agent did here** shows the newest steps of the agent group of the owner's
tab, newest first, as the journal holds them.

## What is collected, and what is not

The journal removes these recognized secret fields before retention:
- authorization, cookie and set-cookie headers;
- credentials and fragments in URLs;
- query, form and JSON fields whose names mark a secret (token, password, code, secret,
  signature, session, key and the like);
- values typed into password, one-time-code and payment fields;
- multipart and unstructured request bodies.

The extension omits large inline request bodies from browser events and preserves the request
metadata. Event batches are bounded by serialized UTF-8 size. The native host discards an
oversized complete frame without ending the browser connection or disturbing other sessions.
In Full, an event that still exceeds the frame limit leaves only its method, tab and omission
class in the session journal.

Unrecognized sensitive content in ordinary page text can remain in a Full journal.
Private sites omit content; Off disables collection. Operational results still reach
the chosen agent to carry out the owner's request in every profile.

Noise is left out:
- requests to analytics and advertising hosts;
- successful static assets (images, fonts, styles, scripts, media);
- `data:`, `blob:` and extension URLs;
- successful third-party reads;
- console messages below a warning (`log`, `info`, `debug`), which agents already read in their
  execution's reply.

Failed requests are always kept.

Duplicates are folded:
- consecutive identical requests (method, URL, status) become one record with a count;
- repeated identical console messages are counted, not repeated;
- an identical body is stored once.

The recorder classifies a filled field within a configured time bound. If the field disappeared
or the browser did not confirm its type in time, the fill value is redacted too. A normal field
can therefore be conservatively redacted on a slow browser.

Every record, body and journal has a size bound. Bodies are kept for textual types only (JSON,
text, XML, form, GraphQL).

## Revoking in-flight collection

The Rust host issues an opaque collection generation with `NDDev.observation`.
`NDDev.activity` and `NDDev.capture` must carry that generation. Changing away from
Full or changing private-site rules invalidates it. A new Full profile gets a
new generation. Requests and actions keep their original generation, execution
and timestamp across asynchronous work. The host checks again inside the writer
lock; the policy acknowledgement drains writes already in progress. Held journal
records and unsent batches are discarded. Delivery failures are not replayed.

The executor has one activity sender, bounded record/byte queues and bounded
network lookups. Body capture requires a known size within the configured limit,
no content encoding and no service worker response. Unknown-size, compressed and
oversized responses retain metadata without reading a body for the journal.

The workflow recorder (`recorder.start()` and the popup's Record control) writes
images through `NDDev.capture`; the executor never writes these image files itself.
Each image is tied to the authorized tab's document generation. Any frame
navigation invalidates it. The whole image is omitted if the authoritative frame
tree contains a private site, including a private child frame. A new document
requires a stopped/drained screencast stream and fresh authorization. Output
stays below the session artifacts directory; existing files are never replaced.
Recordings have duration, byte and queue limits. Off, Standard and private-site
changes stop the current workflow recording; Full does not restart it.

Recognized textual secrets are redacted in journal records. **Pixels in retained
images are not masked.** Explicit screenshots and the separate `recording` video
helper are requested operational artifacts; observation Off does not revoke the
agent's access to them or erase existing files. Stop those explicit tasks to end
them. This distinction also applies to private-site rules, which limit retained
observation rather than the agent's permission to use a tab.
