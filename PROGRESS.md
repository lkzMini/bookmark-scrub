# Progress

## Step 1 - Tests
- [x] Pure logic moved from `background.js` to `lib/logic.js` (ES module).
- [x] Service worker configured as `"type": "module"` in `manifest.json`.
- [x] Node built-in test runner (`node --test`) wired with a fake `chrome` API.

## Step 2 - Backup and undo
- [x] "Exportar respaldo" downloads all bookmarks/folders as Netscape HTML (escaped titles/URLs).
- [x] Deletion snapshots (title, URL, parentId, index, folderPath) saved to `chrome.storage.local` before deleting; storage failure deletes nothing.
- [x] `deleteBookmarks` and `deleteDuplicates` share `deleteBookmarksWithUndo`.
- [x] "Deshacer" restores the last deletion in place, survives restarts, falls back to "Bookmark Scrub - Recuperados", keeps last 10 deletions.
- [x] Background enforces keeping at least one copy per duplicate group.

## Step 3 - Correct detection
- [x] HEAD 2xx is trusted; any other HEAD result (or failure) is confirmed with GET.
- [x] Every request uses `credentials: "omit"` and cancels the response body once the status is known.
- [x] Dead only for 404/410 confirmed by GET or invalid URL; 401/403/405/429/5xx/timeouts/network errors are "No se pudo comprobar".
- [x] Generic "Failed to fetch" never claims DNS/SSL/refused connections.
- [x] Offline pauses the scan without recording failures.
- [x] Duplicate comparison keeps query + fragment; scheme/www/trailing slash variants are "possible" duplicates.
- [x] Duplicate checkboxes are never preselected; smart-select only picks exact duplicates.

## Step 4 - Scan that survives
- [x] Queue, nextIndex, progress and results persisted in `scrubScanState` after each batch.
- [x] Alarm `scrubScanResume` resumes paused/interrupted scans; startup/installed hooks also resume.
- [x] Serialized start/cancel/resume control prevents duplicate runs; popup shows paused state and asks to resume when online.
- [x] Bookmarks deleted during the scan are pruned and filtered out of results.
- [x] Popup handles paused state and triggers `resumeScan` on `online`.

## Step 5 - Safe rendering
- [x] All `innerHTML` usage removed from `popup.js`; titles, URLs, folder names and errors use `textContent`/DOM nodes.
- [x] Duplicate headers rendered with DOM nodes and show exact vs possible duplicate labels.
- [x] Bookmark URLs are clickable only when `http:`/`https:` (validated by `isHttpUrl`); other protocols render as plain text.
- [x] `popup.js` is an ES module in both `popup.html` and `full.html`.

## Finish
- [x] All rules covered by automated tests (including failed backup/snapshot, missing folder undo, HEAD 404/GET 200, fragment-only differences, offline pause, worker restart resume, duplicate protection, safe rendering).
- [x] Full diff reviewed; remaining code comments translated to English.
- [x] Pushed to the existing private `origin/main`.

## Next
- None. Ready for manual testing in a new Chrome profile.

## Bug fixes after real Chrome testing

### 1. Undo loses data
- [x] Failed restores keep pending items in the undo entry; the entry is removed only when nothing remains pending.
- [x] Total failure returns `success: false`; partial failure returns `restored`/`failed`/`partial` and the UI reports both cases.
- [x] Tests: `undo keeps pending items when restoring fails and reports failure`, `undo keeps only failed items on partial restore`, `formatUndoResult reports total failure, partial restore and success`.

### 2. Concurrent operations
- [x] Deletions and undos run through a single background operation queue (`enqueueOperation`).
- [x] Tests: `concurrent undo calls restore the same bookmark only once`, `concurrent deletes and undos run through a single queue`.

### 3. Restore position
- [x] When the original folder exists, an out-of-range saved index is clamped to the end of that folder.
- [x] "Bookmark Scrub - Recuperados" is used only when the original folder no longer exists; create failures in an existing folder stay pending.
- [x] Fake `chrome.bookmarks.create` now rejects out-of-range indexes like Chrome.
- [x] Tests: `undo restores at the end of an existing folder when saved index is out of range`, `undo restores at the end when folder has fewer items than saved index`, `undo does not use the recovered folder when the original folder still exists`.

### 4. Delete report
- [x] Background returns `deletedIds` containing only bookmarks actually removed.
- [x] `executeClean` removes only `deletedIds` from local state and uses `formatDeleteResult` to report how many were kept and why (duplicate protection, keep flag, removal errors).
- [x] Tests: `deleteBookmarks returns deletedIds only for bookmarks actually removed`, `deleteBookmarks excludes ids whose removal failed from deletedIds`, `formatDeleteResult reports how many were kept and why`, `executeClean removes only deletedIds and reports kept bookmarks`.

### 5. Duplicate protection
- [x] Background keeps at least one copy per duplicate group unless stored scan results confirm every copy is `not_found`, `gone` or `invalid_url` and all copies were requested; UI hints are ignored.
- [x] Duplicate groups whose copies are all dead show selectable checkboxes for every copy; confirmation dialog explains when all copies will be deleted or when one copy will be kept.
- [x] Tests: `all-dead duplicate group can be fully deleted with stored scan confirmation`, `duplicate protection keeps one copy unless stored results confirm all dead`, `allBookmarksConfirmedDead requires stored dead results for every copy`, `getDuplicateSelectionWarnings distinguishes all-dead from protected groups`, `confirmation dialog mentions the all-dead duplicate exception`.

### 6. Stale data
- [x] Deletions update stored scan results, scan metadata, duplicate groups and broadcast `dataUpdated` to every open page.
- [x] Undo maps restored bookmarks to their previous scan result under the new bookmark id, restores duplicate groups, persists the updated data, and reloads stats/results/duplicates while clearing selections.
- [x] Tests: `deleting bookmarks updates stored results, meta and duplicate groups`, `undo maps restored bookmarks to previous results with new ids and persists across reopen`, `executeClean reports kept bookmarks and refreshes all views from background`, `undo refreshes results, duplicates, counters and clears selections`.

### 7. False redirects
- [x] `classifyStatus` compares URLs with `stripFragment`, so fragment-only differences are not reported as redirects.
- [x] Tests: `classifyStatus ignores fragment-only differences when detecting redirects`, `scan does not report a redirect when only the fragment differs`.

### 8. Old results
- [x] Stored scan state, results and metadata include `SCAN_SCHEMA_VERSION`; old-version or unversioned scan data is removed on startup while `scrubUndoStack` is preserved.
- [x] `getDuplicates`, deletions and undos initialize first so stale results can never authorize an action.
- [x] Tests: `old-version scan results are discarded on startup while undo history is kept`, `old-version scan state is discarded without touching undo history`, `current-version scan results are kept on startup`, `SCAN_SCHEMA_VERSION is a positive integer used to version stored results`.

### 9. Interface
- [x] Popup body is fixed at 800x600 with `overflow-x: hidden` and no viewport or percentage sizing on `html`/`body`, so Chrome opens it at the intended size.
- [x] Toast is raised to `bottom: 88px` in both popup and full-page styles so it no longer covers the bottom action buttons.
- [x] Removed the "Seleccionar errores" and "Seleccionar redirecciones" quick buttons and their event bindings from both pages.
- [x] Tests: `popup has a fixed 800x600 body and no viewport or percentage sizing on html/body`, `toast does not cover the bottom action buttons`, `quick select buttons for errors and redirects are removed`.

### 10. Delete or undo during a scan corrupts results
- [x] Background rejects deletions and undos with a clear Spanish error while a scan is running or paused.
- [x] Starting a scan is serialized with deletions and undos through the same operation queue, so they can never overlap.
- [x] Starting a new scan clears stored results, metadata and duplicates from the previous scan so they cannot be mixed or used as proof that a link is dead.
- [x] Stored and in-memory results are deduplicated by bookmark id on startup and while appending scan batches.
- [x] UI disables delete and undo buttons while a scan is running or paused, and re-enables them when it completes or is cancelled.
- [x] Tests: `exact reproduction: undo and delete during a new scan are rejected and results stay consistent`, `undo is rejected while a paused scan exists`, `delete and undo work after cancelling a running scan`, `starting a scan waits for a deletion in progress to finish`, `stored scan results never keep more than one result per bookmark ID`, `delete and undo buttons are locked while a scan is running or paused`.

### 11. Reopening hides the results
- [x] `loadCachedResults` hides `#empty-state` and shows `#action-bar` when a completed scan with results is loaded.
- [x] With no previous scan, `#empty-state` stays visible and `#action-bar` stays hidden in both `popup.html` and `full.html`.
- [x] Tests: `loading completed results hides empty state and shows action bar`.

## Publication checklist

### Step 1 - Permissions
- [x] `manifest.json`: removed `host_permissions`; added `optional_host_permissions` for `http://*/*` and `https://*/*`; kept `bookmarks`, `storage`, `alarms`.
- [x] Both pages show the explanation panel with "Permitir y escanear" and "Ahora no" when scanning without permission.
- [x] `chrome.permissions.request` is called directly inside the click handler in `popup.js`, never in `background.js` and never after an await.
- [x] Background stores the `scrubPendingScanRequest` flag for 2 minutes, handles `chrome.permissions.onAdded`, consumes the flag once, and never starts the scan twice.
- [x] Refusing permission keeps duplicates, export and undo working and shows a persistent note explaining how to allow access later.
- [x] Removing permission during a scan pauses it with `pausedReason: "permission"`, keeps earlier results, never marks links dead, and resumes once access is granted again.
- [x] Fake Chrome extended with `permissions` API and permission event triggers; tests added in `tests/permissions.test.js`.

### Step 2 - English and Spanish
- [x] Moved all visible text to `_locales/en/messages.json` and `_locales/es/messages.json`; English is the default locale and manifest name/description/action title use `__MSG_` keys.
- [x] Added `lib/i18n.js` with `chrome.i18n.getMessage`, locale-aware number/date formatting, and one shared `applyI18n` helper that fills `data-i18n`, `data-i18n-title`, `data-i18n-aria-label` and sets the page `lang`.
- [x] Localized buttons, notices, errors, confirmations, results, plurals, dates, numbers, titles, aria labels, backup HTML and filename, and the recovered folder.
- [x] Stored results without `labelKey` still render their old labels; existing Spanish recovery folder `"Bookmark Scrub - Recuperados"` is found and reused before creating a new localized folder.
- [x] Fake Chrome now provides `i18n` with locale switching; tests in `tests/i18n.test.js` check both catalogs have the same keys/placeholders, no key is missing or unused, no hardcoded visible page text exists, and English/Spanish outputs work.

### Step 3 - Details
- [x] Lock delete/undo in every open window during a scan.
  - Background broadcasts active, paused, cancelled and completed scan states to every open page; the popup applies remote state and calls `updateScanActionLock()`.
  - Tests in `tests/step3.test.js` cover the broadcasts and the popup handler.
- [x] Restored bookmarks keep last known status marked as "checked before restoring".
  - Undo stores `restoredBeforeScan: true` with the previous result; `resultLabel` appends the localized marker ("Checked before restoring" / "Verificado antes de restaurar") until the next scan replaces the results.
  - Tests cover the marker in both languages, persistence across reopen, and clearing after a new scan.
- [x] Keyboard navigation, focus visibility, Escape dialogs and focus return.
  - Added `lib/a11y.js` (focus trap, Escape close, focus restore), roving tabindex/arrow keys on tabs, focus management in the confirmation dialog and permission panel, visible `:focus-visible` outline, and tab/tabpanel/dialog/live-region ARIA attributes.
  - Tests in `tests/a11y.test.js` and `tests/step3.test.js`.
- [x] Text contrast >= 4.5:1 and no clipped text in either language.
  - Updated both stylesheets: accessible text/muted/accent/button/status colors, readable disabled buttons without opacity, and wrapping rules replacing all ellipsis/nowrap clipping. Dialog content scrolls inside 600px height.
  - Contrast and wrapping tests in `tests/step3.test.js`. Visual check in real Chrome remains in the manual checklist.
- [x] Remove unused code, styles and texts.
  - Removed the dead auth section from HTML, locales, JS and CSS; removed unused `totalBookmarks`, `currentTab`, `$$`, tab DOM refs, `#selectedCount`, scrollbar rules and unused CSS variables.

### Step 4 - Documents
- [x] README.md (English + Spanish summary), PRIVACY.md, LICENSE (MIT), CHANGELOG.md, package license.
  - README covers what it does/never does, install from release zip via chrome://extensions developer mode / Load unpacked, usage, result meanings, undo, permissions table, known limits and tests.
  - PRIVACY.md documents local storage keys and the only outgoing requests (bookmarked URLs, no cookies/credentials, status and final URL only).
  - LICENSE is MIT "Copyright (c) 2026 lkzMini"; `package.json` has `"license": "MIT"`; CHANGELOG.md starts at 1.0.0.
  - No personal data, local paths or image placeholders; `tests/docs.test.js` verifies the documents.

### Step 5 - Package
- [x] Zip script, zip verification, GitHub Actions workflow.
  - `scripts/package.mjs` uses only Node built-ins (plus `zlib`) to write `dist/bookmark-scrub-1.0.0.zip` with manifest, background, popup/full pages, styles, `lib`, icons, `_locales` and `LICENSE` only (no tests, `PROGRESS.md`, `.git`, scripts or docs); wired as `npm run package`.
  - The script re-reads the zip (CRC and size checks), extracts it to a temporary folder, and verifies every file named by `manifest.json` and referenced by the pages exists; the temporary folder is removed.
  - `.github/workflows/test.yml` runs `node --test` on every push with `permissions: contents: read`.
  - Tests in `tests/package.test.js` cover zip contents, byte equality with sources, extraction verification failure, built-ins-only imports and the workflow.

### Step 6 - Push
- [x] Clean status, secrets/personal data scan, push `main` to private origin.
  - Verified the working tree is clean before pushing.
  - Scanned tracked files and the entire git history for tokens, private keys, API key assignments, local paths, machine names, local addresses and email addresses: no secrets or local paths found; the only matches were the commit author metadata already present on the remote and the docs test's own regex.
  - Pushed `main` to `origin` without tags or releases; the repository stays private.

## Bug fixes after second real Chrome test

### 1. Popup opens too narrow
- [x] Removed `max-width: 100vw` and `max-height: 100vh` from the popup `body`; it keeps the fixed 800x600 size so Chrome sizes the toolbar popup from its content instead of shrinking it.
- [x] Tests: `popup has a fixed 800x600 body and no viewport or percentage sizing on html/body`.

### 2. Resume a permission-paused scan
- [x] Both `popup.html` and `full.html` show an "Allow and continue" / "Permitir y continuar" button next to the paused message when the pause reason is `permission`, including when the page opens with the scan already paused.
- [x] The button calls `chrome.permissions.request` directly inside the click handler before any await; accepting resumes the same scan from its saved position without restarting or dropping results, and refusing keeps it paused with the button visible.
- [x] Tests: `both pages offer Allow and continue while paused for permission`.

### 3. Refusing permission leaves no pending scan flag
- [x] Every refusal path in both permission flows sends `clearPendingScanRequest`; the background serializes it with pending-request storage and removes `scrubPendingScanRequest`.
- [x] Tests: `refusing permission clears the pending scan flag so no scan starts later`, `popup clears the pending scan flag on every refusal path`.

### 4. Small action buttons look unstyled
- [x] "Select dead", "Select duplicates" and "Deselect all" now use `.btn-secondary` plus `.btn-sm` in both pages, so they get the secondary background/text, hover, `:focus-visible` outline and disabled styles.
- [x] Tests: `select-dead, select-duplicates and deselect-all use secondary button styling`.

### 5. Duplicates "Clean selected" enabled with no duplicate selected
- [x] `#btnCleanDupes` starts `disabled` in both pages and stays disabled until at least one `.dupe-check` is checked in the duplicates tab.
- [x] Tests: `Clean selected in the duplicates tab starts disabled and follows duplicate selection`.

### 6. Duplicate rows show the bookmark title as folder
- [x] Added `formatFolderPath` using `folderPath` (or `path` without the title for older data) joined with ` › `, e.g. "Bookmarks bar › Lab", falling back to the localized root label.
- [x] Tests: `duplicate rows show the folder path instead of the bookmark title`.

### 7. Duplicate heading shows normalized URL
- [x] Added `sortDuplicateGroup` and render the real URL of the kept (oldest) bookmark in the group heading; `normalizedUrl` remains only a fallback.
- [x] Tests: `duplicate group heading shows the real URL of the kept bookmark`.

### 8. Scan-complete toast count disagrees with Problems tab
- [x] Added `summarizeResults` and `formatScanSummary`; the Problems badge, dead stat and toast now use the same review count, and the toast reports dead links, e.g. "Scan complete: 4 to review, 1 dead.".
- [x] Tests: `scan-complete toast uses the Problems count and reports dead links`.

### 9. Welcome text hardcodes a bookmark count
- [x] Removed "~1700 bookmarks" from `emptyHint` in both locales instead of hardcoding a number.
- [x] Tests: `welcome hint has no hardcoded bookmark count`.

### 10. Statistics labels split words in Spanish
- [x] `.stat-label` uses normal word wrapping with no hyphenation or anywhere-breaking; Spanish "Redirecciones" fits at 800px with the compact 12px label size and 0.4px letter spacing.
- [x] Tests: `statistics labels never split words and fit at 800px in both languages`.

### 11. Header, stats, tabs and bottom bar leave little room at 800x600
- [x] Compacted both stylesheets (paddings, font sizes, badges, section headers/actions and result rows) while keeping every font size at 12px or larger; the layout budget fits at least 3 results in the worst case of two open sections.
- [x] Tests: `compact popup layout shows at least 3 results at 800x600 with no text below 12px`.

