# Privacy Policy

Bookmark Scrub is a local Chrome extension. It has no server, no account system, no analytics and no advertising. It does not sell, share or transmit your data to the developer or to any third party.

## Data stored on your device

Bookmark Scrub stores its data only in `chrome.storage.local` on your device. It does not use `chrome.storage.sync` and does not sync extension data between devices.

| Stored data | Why it is stored |
| --- | --- |
| Scan state and progress: queued bookmark URLs, position, checked count and partial results | Keeps a scan running or resumable while the popup is closed or the service worker sleeps. |
| Scan results and metadata: bookmark ID, title, URL, folder path, HTTP status, result type, localized label, final URL for redirects and check timestamps | Shows the last results and survives restarts and undo operations. |
| Duplicate groups: normalized URL, copy count and bookmark references | Shows duplicates and protects at least one copy per group when deleting. |
| Undo snapshots: deleted bookmark title, URL, original parent folder ID and path, original position index and last known scan result | Restores the last 10 deletions and marks restored bookmarks as checked before restoring. |
| Pending scan request flag | Remembers for up to 2 minutes that you requested a scan while Chrome’s permission prompt was open, so the scan can start once access is granted, even if the popup closed. |

This data stays in your browser profile until you delete it by uninstalling Bookmark Scrub or clearing the extension’s storage. Deleting a bookmark updates or removes its stored scan result, and successful undo restores the bookmark and updates the stored data. The undo history keeps the last 10 deletions until they are undone, replaced by newer deletions or removed with the extension’s storage.

## Network requests

Bookmark Scrub makes network requests only when you start a scan and have granted the optional website access permission.

- Requests go directly from your browser to the bookmarked `http` or `https` URLs. No request is sent to any Bookmark Scrub server because there is none.
- The extension first sends a `HEAD` request. If that is not a 2xx response or fails, it sends a `GET` request to confirm the result. Redirects are followed.
- Requests are sent without cookies or credentials (`credentials: "omit"`). No custom identifying headers are added.
- The extension reads only the HTTP status and final URL. The response body is cancelled as soon as the status is known.
- Like any browser request, each request reaches the website you are checking and exposes normal connection information (such as your IP address and user agent) to that website. Those websites handle that information under their own privacy policies. Links using other protocols (for example `chrome://`, `file://` or `javascript:`) are skipped and never requested.

Exporting a backup creates a local file download from your own bookmark data. It does not upload anything.

## Permissions and control

- `bookmarks`, `storage` and `alarms` are required for the extension’s local features: reading and changing bookmarks, saving local scan and undo data, and resuming paused scans.
- Website access for `http://*/*` and `https://*/*` is optional and requested only when you start a scan. If you decline, duplicates, export and undo still work.
- You can grant or revoke website access at any time from the extension’s permission prompt, from `chrome://extensions` → Bookmark Scrub → Details → Site access, or from Chrome’s site access settings.
- If website access is removed during a scan, the scan pauses, keeps earlier results and never marks unchecked links as dead.

## No tracking or third parties

Bookmark Scrub contains no analytics, telemetry, crash reporting, advertisements, tracking pixels, remote code or third-party scripts. It does not use your data for any purpose other than the local features described above.

If this policy changes, the update will be documented in this file and in `CHANGELOG.md`.
