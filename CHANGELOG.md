# Changelog

All notable changes to Bookmark Scrub are documented in this file.

## [1.0.0] - 2026-12-27

### Added

- Bookmark scanning in batches with progress, pause and resume support across popup closes and service worker restarts.
- Link classification for working links, confirmed dead links (404/410/invalid URL), redirects, unverified links (401/403/405/429/5xx, timeouts, network errors) and skipped protocols.
- Duplicate detection for exact duplicates and possible duplicates (scheme, `www.` and trailing slash variants), with duplicate protection that keeps at least one copy unless stored results confirm every copy is dead.
- Full bookmark backup export as a Netscape HTML file.
- Delete flow with a confirmation dialog and local snapshots before deletion; undo restores the last 10 deletions to the original folder and position, or to a recovery folder when the original folder no longer exists.
- Restored bookmarks keep their previous scan status marked “Checked before restoring” until the next scan.
- Optional website access permission requested only when starting a scan, with an explanation panel and clear allow/decline options; declining keeps duplicates, export and undo usable. Removing permission mid-scan pauses the scan and keeps earlier results.
- Localized interface in English and Spanish, including messages, numbers, dates, backup file, recovery folder and accessibility labels.
- Accessible UI: keyboard navigation, arrow keys on tabs, visible focus outlines, focus-managed dialogs that close with Escape and restore focus, live regions and text contrast of at least 4.5:1.
- Responsive text wrapping so labels, buttons, titles, URLs and statuses are not clipped at the popup size or in the full-page view.
- Automated test suite using the Node.js built-in test runner and a fake Chrome API, plus a packaging script and GitHub Actions workflow.

### Fixed

- Toolbar popup keeps its fixed 800×600 size instead of shrinking to a narrow window.
- A scan paused because website access was removed now offers an “Allow and continue” button in both pages to resume the same scan from its saved position, and refusing permission can never leave a pending scan that starts later.
- Secondary action buttons now have proper secondary styling with hover, focus and disabled states; “Clean selected” in Duplicates stays disabled until a duplicate is selected.
- Duplicate rows show the folder path instead of the bookmark title, and duplicate group headings show the real URL of the kept bookmark instead of a normalized URL.
- The scan-complete toast now uses the same review count as the Problems tab and reports dead links, the welcome hint no longer hardcodes a bookmark count, statistics labels no longer split words in Spanish, and the compact layout shows at least 3 results at 800×600 with no text below 12px.

### Privacy and security

- Scan and undo data are stored only in `chrome.storage.local`.
- Link checks send no cookies or credentials (`credentials: "omit"`), cancel response bodies after reading the status and contact only the bookmarked websites.
- Deletions and undos are serialized with scan start to avoid overlapping operations.
- Stored results are versioned and deduplicated by bookmark ID; stale or incompatible scan data is discarded while undo history is kept.
