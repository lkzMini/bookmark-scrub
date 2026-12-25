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

## Next
- Step 4: persist scan queue/progress/results after each batch, resume via alarms, safe start/cancel/resume, ignore bookmarks deleted during scan.
- Step 5: remove all `innerHTML` usage with user data and restrict clickable links to http/https.
