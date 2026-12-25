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

## Next
- Step 3: correct detection (GET confirmation, credentials omit, body cancel, strict dead classification, offline pause, possible duplicates, no preselection).
