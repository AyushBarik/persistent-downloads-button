# Test Suite — Persistent Downloads Button

Agent-led test suite. These tests are executed by an AI agent driving a real
browser; there is no committed test code. This file is the spec an agent (or a
human) follows to re-run them. Last full run: **2026-08-04, 16/16 passing**
(results at the bottom).

## How the harness works

- **Browser:** Playwright Chromium via `launchPersistentContext` with
  `--disable-extensions-except=<ext>` / `--load-extension=<ext>`, headed.
- **Downloads:** created with `chrome.downloads.download()` from the service
  worker so they are real entries in download history. Playwright's download
  interception must be overridden first (`Browser.setDownloadBehavior
  {behavior:'allow', downloadPath:…}` on a browser-level CDP session),
  otherwise files are renamed to GUIDs.
- **Local fixtures:** a localhost HTTP server serving three target pages and
  the downloadable files:
  - `upload_input.html` — visible `<input type=file>`; on `change` records
    `window.__received = {name, type, size, sha256}`.
  - `dropzone.html` — **no** file input; full-page div with
    `dragover`/`drop` handlers recording the same object.
  - `plain.html` — no input, no drop handler.
  - Downloads: `sample.txt`, `sample.png` (256×256 red circle, real PNG),
    `noext-image` (PNG bytes, no extension), `doomed.txt` (deleted mid-suite),
    `big.bin` (201 MB, streamed).
- **Driving the popup:** `popup.html` is opened in a background tab while the
  upload target is the active tab. Because the popup targets
  `tabs.query({active:true, currentWindow:true})`, this exercises the exact
  code path of the real toolbar popup. Rows' buttons are `visibility:hidden`
  until hover — hover the row before clicking, or fall back to a JS click.
- **Verification:** page-side `window.__received` (name/MIME/size/SHA-256
  compared against the served bytes) plus the popup row's status text
  (`Sent to page ✓ (input|drop)` / error strings).

### The activeTab caveat (important)

`chrome.scripting.executeScript` on an arbitrary page is authorized in real
use by the **activeTab** grant, which Chrome confers only on a genuine
toolbar click. Automation cannot produce that gesture —
`chrome.action.openPopup()` opens the popup but does **not** grant activeTab
(verified empirically). The suite therefore runs against a scratch **copy**
of the extension whose manifest adds `host_permissions` for the test hosts
(`http://localhost:<port>/*`, `https://*.google.com/*`), standing in for the
grant. Two things keep this honest:

- A probe asserts the **unmodified** extension is denied `executeScript`
  without user invocation ("Cannot access contents of the page") — the
  security posture is real.
- The activeTab-granting click itself is a **manual check** (below).

## Automated tests

| ID | What it verifies | Expected |
|----|------------------|----------|
| T0 | Real downloads land with correct filenames | 4 files, names intact |
| T0b | Worker can read a downloaded file via `file://` (unpacked/CLI loads get file access by default) | fetch succeeds |
| T1 | **Popup Upload button → page opened *before* the download existed**, file input target | `Sent to page ✓ (input)`; page receives exact name/MIME/bytes (SHA-256) |
| T2 | **Popup Upload → page opened *after* the download** | same as T1 |
| T3 | Page with no file input but a drop handler | `Sent to page ✓ (drop)`; dropzone receives the file |
| T4 | Extensionless download (PNG bytes) | sniffed as `image/png`, delivered as `noext-image.png` |
| T5 | Page with no input and no drop handler | popup shows `Error: no file input found and drop not handled`, stays open |
| T6 | File deleted from disk, then Upload | popup shows `Could not read file from disk` (after read retries) |
| T7 | **Full drag path**: real `dragstart` on a popup row (arms tab + stores session token), then a *trusted* drop on the page carrying only the `application/x-fdb-download-id` marker (CDP `Input.dispatchDragEvent`) | file delivered via drop catcher; `fdbPendingDrag` token consumed |
| T8 | Forged drop: marker type present but **no** drag token in `storage.session` | nothing delivered (a page can't exfiltrate downloads by faking the marker) |
| T9 | Popup UI: rows for all downloads, sizes/times, upload buttons, rows draggable, file-access notice hidden, empty-state hidden | all true |
| T10 | `dragstart` payload: `DownloadURL` = `mime:name:file://…`, marker type set, session token has right download id | all true |
| T11 | Refresh button: `downloads.erase({exists:false})` | deleted file's row and history entry gone; files on disk untouched |
| T12 | Row click calls `chrome.downloads.open(id)` (spied) | called once with the right id, no error. OS app launch is **suppressed in automated Chromium** — see manual checks |
| T13 | 201 MB file | popup shows `File too large (200 MB max)` |
| T14 | **Live google.com**: open Lens dialog ("Search by image"), popup Upload of `sample.png` | delivery `ok (input)` and Lens visibly reacts — navigates to results **or** renders image-derived suggestions inline (observed: "what is this symbol", "what color is this called in english") |

## Security-posture checks folded into the suite

- Without user invocation, the unmodified extension **cannot** inject into
  pages (activeTab enforced) — probe.
- A page dispatching a drop with the marker type but no popup-initiated drag
  gets nothing (T8); the marker never names a file, and the token is consumed
  on successful delivery (T7).

## Manual checks (cannot be automated)

1. **Real toolbar click grants activeTab** — load unpacked, open any page,
   click the toolbar icon, press a row's Upload button: must deliver without
   any host permissions. (This is standard Chrome behavior; the automated
   suite substitutes host_permissions for it.)
2. **OS drag-out** — drag a row from the popup to Finder/desktop: file copies
   out (`DownloadURL` path). Drag onto a page: drop catcher delivers it.
3. **Row click opens the file in the OS default app** and folder button
   reveals it in Finder — `downloads.open`/`downloads.show` are silent no-ops
   in automation builds (verified: no error, no process, no tab).
4. **"Allow access to file URLs" notice** — with the toggle off in
   `chrome://extensions`, popup shows the notice; Open button lands on the
   extension's settings page; notice self-clears after enabling.

## Re-running

Recreate the harness from this spec (an agent previously implemented it as a
single Node script + 3 fixture pages in a scratch directory; ~350 lines).
Sequence: start fixture server → copy extension + add test host_permissions →
launch persistent context → override download behavior → run T0–T14 in
order. The only ordering constraints: T1/T3's target pages must be opened
before the first download; doomed.txt must be deleted before T6; T11 runs
after T6.

## Latest results — 2026-08-04

Playwright 1.62.1 / bundled Chromium, macOS 15 (Darwin 24.5.0), headed.

```
PASS T0   downloads complete with real filenames
PASS T0b  extension worker reads downloaded file via file://
PASS T1   popup Upload → pre-existing page with file input   (sha256 verified)
PASS T2   popup Upload → fresh page opened after download    (sha256 verified)
PASS T3   popup Upload → dropzone-only page (drop path)      (sha256 verified)
PASS T4   extensionless file sniffed as PNG and renamed
PASS T5   plain page: clear error in popup, popup stays open
PASS T6   deleted file: "Could not read file from disk"
PASS T7   drag path: dragstart + trusted marker drop delivers, token consumed
PASS T8   forged marker drop with no drag token delivers nothing
PASS T9   popup lists downloads, notice hidden, rows draggable
PASS T10  dragstart sets DownloadURL, marker type, session token
PASS T11  refresh erases history entries for deleted files
PASS T12  row click invokes chrome.downloads.open(id)        (OS launch: manual)
PASS T13  file over 200 MB rejected with popup error
PASS T14  google.com Lens upload — Lens rendered suggestions for the image
```

16/16 passing (re-run after the fixes below: still 16/16). Notable evidence: on google.com,
uploading the generated red-circle PNG through the popup made Lens produce
image-derived suggestions ("what is this symbol", "what color is this called
in english"), confirming the synthesized File is accepted by a major
real-world upload flow.

---

# Round 2 — drag reliability and real-site uploads

Prompted by two field reports: drag into Claude works only sometimes, and
ChatGPT uploads are inconsistent.

## Live-site findings (signed-in Claude, real extension)

PDF, PNG and TXT delivered through the popup's Upload button:

| | PDF | PNG | TXT |
|---|---|---|---|
| current code | attaches | attaches | attaches |
| drop-first variant | attaches | attaches | attaches |

Claude renders a *content preview* ("2 lines", the PDF's first text) rather
than the filename, so any check that greps page text for the filename scores
working uploads as failures — an earlier version of this suite did exactly
that and produced a bogus all-red grid. Screenshots are the ground truth.

The ⚠️ badge Claude shows on image attachments is **not** caused by the
extension: attaching the same PNG through a native browser file pick, with
the extension uninvolved, produces the identical badge. Claude's upload API
returns HTTP 200 for it either way.

Claude has exactly **one** file input, which is why its uploads are robust.
ChatGPT has three, two of them `sr-only` 1x1 decoys (`#upload-photos`,
`#upload-camera`, both `accept="image/*"`) ahead of a strict `#upload-files`.

**Retracted:** an earlier round of this suite claimed the `offsetParent`
preference in `pageReceiveFile` was a confirmed ChatGPT bug. It is not.
Targeting `#upload-files` instead — via accept-matching — makes ChatGPT
strictly *worse*: it rejects PDF and TXT with "File type must be one of
image/webp…", while the current code's target accepts all three. The
`accept` attribute and the actual handler disagree on that site in both
directions, so do not build selection logic on it. Input selection was
deliberately left unchanged.

## Fixes applied

1. **Propagation shim** (`installPropagationShim`, MAIN world). A page that
   registered a capture-phase `drop` listener before injection — i.e. any
   page already loaded when the popup opens — can call
   `stopImmediatePropagation` and the catcher never runs. The shim ignores
   those calls for drags carrying the extension's marker type only. No new
   permissions: it rides the existing activeTab grant.
2. **All frames** (`armTab`, `pickFrame`). The catcher arms every frame, and
   delivery targets the frame that can take the file — top frame if it has an
   input, else the largest subframe that does. Previously an input inside an
   iframe failed for both the button and the drag. One frame is chosen rather
   than broadcasting, so a page with several inputs cannot attach twice.
   Cross-origin subframes still need real host permissions (activeTab only
   covers the tab's top-level origin).
3. **Drag token lifetime.** `DRAG_TTL_MS` cut from 5 min to 30 s, and the
   token is now consumed after *every* delivery attempt rather than only on
   success. Previously an abandoned drag left a live token that rode along on
   the next unrelated drop and delivered the wrong file.

## Round 2 tests (`verify_fixes.js`) — all passing

| Test | Verifies |
|---|---|
| FIX1 | page using capture-phase `stopImmediatePropagation` now receives the drop |
| FIX1b | the page's own `stopImmediatePropagation` still works on ordinary events |
| FIX2 | delivery reaches a file input inside an iframe |
| FIX3 | drag token cleared after a *failed* delivery |
| FIX3b | a stale token no longer delivers the wrong file on a later drop |
| REG | ordinary dropzone still delivers, and delivers the right file |

Drag-conflict variants covered separately: bubble-phase dropzone,
capture-phase, capture + `stopPropagation`, capture on `document`, and
file-input-only. Only capture + `stopImmediatePropagation` was ever blocking.

## Still not verifiable in automation

- **Real OS drags.** CDP synthesizes a drag inside the renderer; it never
  produces a macOS drag out of the extension popup, so the drag *transport*
  (pasteboard round-trip, popup teardown mid-drag) is untested. Everything
  after the drop event is covered.
- **activeTab scoping.** A genuine toolbar click can't be automated. If a
  drag lands on a tab that wasn't active when the popup opened, injection is
  denied and `armTab`'s `.catch(() => {})` swallows it silently.
- **The drag path reports nothing.** Unlike the button, every drag failure is
  silent. Worth fixing; not yet done.
- **ChatGPT logged in.** All ChatGPT evidence here is from a logged-out
  session. The original report remains unreproduced.

---

# Round 3 — robustness pass (2026-11-28)

Same harness shape as above (Playwright 1.62.1, scratch copy with localhost
host permission). 29 checks; 13 failed before the fixes, 0 after.

| Test | Verifies | Before |
|---|---|---|
| A, B, B2 | input upload (SHA-256), dropzone, plain page error | pass |
| C1, C2 | extensionless PNG sniffed; filename with spaces, `#`, `%`, accents | pass |
| C3–C5 | `.py` and unknown text extensions arrive as `text/plain`, unknown binary as `""` (what a native pick gives) instead of `application/octet-stream` | **fail** |
| D, D2 | file edited on disk after it was cached delivers the current bytes, including a same-size edit | **fail** — old copy delivered |
| E | three overlapping `warmCache()` runs keep `cachedBytes` equal to what is cached | **fail** — counted 3x |
| F40/100/190, F201 | 40, 100 and 190 MB uploads arrive intact (190 MB ≈ 10 s); 201 MB refused | pass |
| G | drag dropped beside the second of two file inputs lands in that one | **fail** — always the first |
| G2–G4 | token consumed; `accept="image/*"` input skipped for a txt; input inside an iframe | pass |
| H | list scroll position survives a re-render | pass |
| I | progress percentage updates while a download runs | **fail** — stuck at 0% |
| J | double-clicking Upload delivers once | **fail** — twice |
| M | Upload on `chrome://` page says "Can't upload on this page" | **fail** — raw error |
| O | failed drag shows a notice on the page | **fail** — silent |
| O2, O3 | forged marker drop delivers nothing; real drag onto dropzone delivers | pass |
| P | deleted file: "Could not read file from disk" | pass |
| P2 | after that failure, the next drag still carries a `file://` DownloadURL | **fail** — one unreadable file flipped the popup to "no file access" |
| P3, P4 | Refresh removes the deleted file's row, keeps the rest, touches no files | **fail** — Chrome never updated `exists` |

Not covered this round: live Claude/ChatGPT/Gemini (the MIME fallback change
above is unverified there), real OS drags, Windows paths.

## Round 3, later the same day — delivery rework

Read-ahead cache removed (D2 and E above no longer apply), base64 done by the
browser's native functions where present, and the file streamed into the page
in 3 MB messages with the old single-argument injection as fallback. Full
suite: 50/50.

| Test | Verifies |
|---|---|
| S0–S6 | 0 B, 1 B, one chunk −1/exact/+1, two chunks, 10 MB: SHA-256 intact via stream |
| S7, S8 | 100 MB in ~0.5 s (was ~6.4 s), 190 MB in ~1.1 s (was ~10 s) |
| S9 | page swallows every window message: handover fails, fallback delivers |
| S10–S12 | channel cannot open, or drops mid-stream: fallback delivers (100 MB in ~2 s) |
| S13, S14 | native base64 removed from worker and page: both paths still deliver |
| S15 | two simultaneous deliveries each get their own file |
| R1–R4 | `.xlsm` keeps its name; "BM…" text is not a bitmap; UTF-16 is not an mp3; page that blocks all drops is not reported as sent |
| Q1, Q2 | cancelled `file://` download erased; cancelled web download hidden in popup only |
