# Bookmark Scrub

Bookmark Scrub is a Chrome extension (Manifest V3) that checks your saved bookmarks for dead links, redirects, server errors, unverified links and duplicates. You can review the results, export a full backup, delete selected bookmarks with confirmation, and undo the last deletions. The interface is available in English and Spanish.

![Bookmark Scrub results view with scan summary and three dead bookmarks listed.](docs/images/results.png)

## What it does

- Scans bookmarks on demand and checks each `http`/`https` link over the network.
- Classifies each link as working, dead, could not check, redirect or skipped protocol.
- Finds exact and possible duplicate bookmarks using URL normalization.
- Exports all bookmarks and folders as a Netscape bookmark HTML file that Chrome can import.
- Deletes selected bookmarks or duplicate copies only after you confirm, keeping a snapshot first.
- Restores deleted bookmarks in their original folder and position, or in a recovery folder if the original folder is gone.
- Keeps scan progress and partial results while the popup is closed or the service worker sleeps, and resumes paused or interrupted scans.
- Asks for website access only when you start a scan, and keeps duplicates, export and undo working even if you decline.
- Remembers the last known scan status of a restored bookmark, marked “Checked before restoring”, until the next scan.

## What it never does

- No account, telemetry, analytics, ads or remote servers. Nothing is sent anywhere except the direct link-check requests to the URLs you already saved.
- No cookies or credentials are sent with link checks (`credentials: "omit"`), and response bodies are cancelled as soon as the status is known.
- It never modifies bookmarks during a scan. Deletions happen only after you confirm them.
- It never marks a link as dead only because of a 401, 403, 405, 429, 5xx, timeout or network error. Those stay as “Could not check”.
- It never deletes every copy of a duplicate group unless the stored scan results confirm that every copy is dead and you selected all of them.
- It never checks links while website access permission is missing.
- It never runs analytics or downloads remote code.

## Install from the release zip

1. Download `bookmark-scrub-1.0.0.zip` from the release (or build it locally with `npm run package`; the zip is written to `dist/`).
2. Extract the zip into a folder. The folder must contain `manifest.json` at its top level.
3. Open `chrome://extensions` in Chrome.
4. Turn on **Developer mode** (top right).
5. Click **Load unpacked** and select the extracted folder.
6. Optionally pin **Bookmark Scrub** from the extensions menu.

This project is distributed as a zip for manual installation with Load unpacked. It is not published on the Chrome Web Store.

## Usage

1. Click the Bookmark Scrub toolbar icon to open the popup, or use **Full view** to open it in a tab.
2. Click **Scan all** (or **Start scan**).
3. On first use, a panel explains why website access is needed. Click **Allow and scan** to grant access and start immediately, or **Not now** to skip. You can allow access later by pressing **Scan all** again, or from `chrome://extensions` → Bookmark Scrub → Details → Site access.

   ![Permission panel explaining website access, with Allow and scan and Not now buttons.](docs/images/permission.png)

4. Watch the progress bar. Closing the popup does not stop the scan: it continues or resumes in the background. If you go offline, the scan pauses and resumes when the connection returns. If website access is removed mid-scan, the scan pauses, keeps earlier results and resumes once access is allowed again.
5. Review results in the tabs:
   - **Problems**: bookmarks grouped as Dead, Could not check, Redirects and Working.
   - **Duplicates**: duplicate groups with a keep badge on the oldest copy and checkboxes for copies you may select.
   - **All**: every scanned bookmark, worst results first.

   ![Duplicates tab showing two duplicate groups, each with a kept copy and a removable copy.](docs/images/duplicates.png)

6. Select bookmarks with their checkboxes, the **Select all** checkbox in a section, or the bottom buttons **Select dead**, **Select duplicates** and **Deselect all**. Duplicate copies are never preselected; **Select duplicates** only selects exact duplicates.
7. Click **Clean selected** (or the duplicates toolbar button). Review the confirmation dialog, then confirm or cancel. The confirmation explains when a duplicate copy will be kept or when every copy is dead.
8. Click **Export backup** at any time to download all bookmarks and folders as HTML. Export works without website access.
9. Click **Undo** to restore the last deletion. Undo works without website access.

While a scan is running or paused, delete and undo controls are disabled in every open view and the background rejects those operations. Wait for the scan to finish or cancel it first.

## Result meanings

| Result | Meaning |
| --- | --- |
| **Working** | The link returned a 2xx status. A HEAD response is enough when it is 2xx. |
| **Dead** | Confirmed 404 or 410 with a GET request, or an invalid/malformed URL. Only these are marked dead. |
| **Could not check** | Any other HTTP status (for example 401, 403, 405, 429 or 5xx), a timeout or a network failure. These are unverified and never marked dead. |
| **Redirects** | The request ended at a different URL (ignoring fragments) or reported a redirect status. The final URL and status are shown. |
| **Skipped protocol** | The bookmark is not `http` or `https` (for example `chrome://`, `file://` or `javascript:`), so it is not requested. |
| **Exact duplicate** | Two or more bookmarks have identical URLs, including query string and fragment. |
| **Possible duplicate** | URLs match after normalizing `http`/`https`, a leading `www.` and a trailing slash, but the original URLs differ. |
| **All dead (duplicate group)** | The stored scan results confirm every copy in the duplicate group is dead. |
| **Checked before restoring** | The bookmark was restored by Undo. It keeps the last status saved before it was deleted until a new scan checks it again. |

## Undo and backup

- Before deleting anything, Bookmark Scrub stores a snapshot of each bookmark (title, URL, original parent folder, position and previous scan result) in local extension storage. If the snapshot cannot be saved, nothing is deleted.
- **Undo** restores the last deletion, including partial restores. Up to the last 10 deletions are kept.
- Restored bookmarks go back to their original folder and position. If the original folder no longer exists, they are placed in a recovery folder named **Bookmark Scrub - Recovered** (Spanish UI: **Bookmark Scrub - Recuperados**). An existing recovery folder with either name is reused instead of creating a duplicate.
- Restored bookmarks keep their previous scan status marked **Checked before restoring** until the next scan replaces the results.
- If some bookmarks fail to restore, those items stay pending in the undo entry and the notification reports how many were restored and how many remain pending. If none could be restored, the deletion stays on the undo stack.
- Deleting a bookmark never removes the last copy of a duplicate group unless stored scan results confirm every copy is dead and all copies were selected. Explicit “keep” choices are respected.
- **Export backup** creates a local HTML file download. It contains all bookmarks and folders and can be imported through Chrome’s bookmark manager.

## Permissions

| Permission | When asked | Why it is needed |
| --- | --- | --- |
| `bookmarks` | At install | Read the bookmark tree for scanning, backups and duplicate checks; create and remove bookmarks for delete and undo. |
| `storage` | At install | Save scan progress, partial and completed results, duplicate groups and undo snapshots locally in `chrome.storage.local`. |
| `alarms` | At install | Wake the background service worker to resume a paused or interrupted scan. |
| Website access for `http://*/*` and `https://*/*` | Only when you start a scan, through **Allow and scan** | Send HEAD/GET requests to your saved `http`/`https` bookmarks to read their HTTP status and final URL. It is an optional host permission, not requested at install. You can decline it and still use duplicates, export and undo, or grant and revoke it later in Chrome’s extension details. |

## Known limits

- Link checking reads HTTP status and the final URL only. It does not sign in, run page scripts, detect soft 404 pages, paywalls or changed content.
- Some sites block automated, cross-origin or cookie-less requests and answer with 403, 405, 429 or 5xx. Those results appear as **Could not check**, never as dead.
- Only `http` and `https` links are checked; other protocols are skipped and shown as skipped protocol.
- Scans run on demand, not on a schedule. A large bookmark collection can take a few minutes because requests are sent in small batches with a short delay.
- Duplicate detection compares URLs only, not page content. Different fragments or query strings are kept distinct, and possible duplicates (scheme, `www.` or trailing slash differences) are never selected automatically.
- Undo keeps the last 10 deletions and is not a full archive; use **Export backup** for a complete backup.
- If a bookmark is deleted from Chrome during a scan, it is removed from that scan’s queue and results.
- The interface is available in English and Spanish. The extension targets desktop Chrome with Manifest V3.
- If you uninstall the extension or clear its storage, locally stored scan results and undo history are removed.

## Tests

The project has no runtime dependencies and uses the Node.js built-in test runner.

```sh
npm test
```

or

```sh
node --test
```

Tests run against a local fake Chrome API. They never use real bookmarks and never make network requests. The same command runs in the GitHub Actions workflow on every push.

To build the distribution zip:

```sh
npm run package
```

This creates `dist/bookmark-scrub-1.0.0.zip` containing only the extension files and license.

---

## Resumen en español

Bookmark Scrub es una extensión de Chrome (Manifest V3) para revisar marcadores guardados. Analiza enlaces caídos, redirecciones, errores del servidor, enlaces sin verificar y duplicados. Permite revisar los resultados, exportar un respaldo completo, eliminar marcadores seleccionados con confirmación y deshacer las últimas eliminaciones. La interfaz está disponible en inglés y español.

**Qué hace**

- Analiza los marcadores cuando lo pedís y comprueba cada enlace `http`/`https` por red.
- Marca cada enlace como funciona, caído, no se pudo comprobar, redirección o protocolo omitido.
- Detecta duplicados exactos y posibles comparando las URL normalizadas.
- Exporta todos los marcadores y carpetas como un archivo HTML compatible con Chrome.
- Elimina solo después de tu confirmación y guarda una copia previa para poder deshacer.
- Restaura lo eliminado en su carpeta y posición originales, o en una carpeta de recuperación si la original ya no existe.
- Conserva el progreso y los resultados parciales aunque se cierre el popup o se reinicie el servicio en segundo plano, y reanuda los análisis pausados.
- Pide acceso a los sitios recién cuando iniciás un análisis. Si lo rechazás, los duplicados, la exportación y deshacer siguen funcionando.
- Mantiene el último estado conocido de un marcador restaurado, con la marca «Verificado antes de restaurar», hasta el próximo análisis.

**Qué nunca hace**

- No tiene cuentas, telemetría, analíticas, publicidad ni servidores propios. Nada sale del navegador salvo las consultas directas a las URL de tus marcadores.
- No envía cookies ni credenciales en las comprobaciones (`credentials: "omit"`).
- No modifica marcadores durante el análisis; solo elimina después de que confirmás.
- No marca un enlace como caído por respuestas 401, 403, 405, 429, 5xx, tiempos de espera o errores de red: quedan como «No se pudo comprobar».
- No elimina todas las copias de un grupo de duplicados salvo que los resultados guardados confirmen que todas están caídas y las hayas seleccionado.
- No comprueba enlaces si falta el permiso de acceso a sitios web.

**Instalación desde el zip de la versión**

1. Descargá `bookmark-scrub-1.0.0.zip` desde la versión publicada (o generá el zip localmente con `npm run package`; se crea en `dist/`).
2. Descomprimí el zip en una carpeta que tenga `manifest.json` en la raíz.
3. Abrí `chrome://extensions` en Chrome.
4. Activá el **Modo de desarrollador** (arriba a la derecha).
5. Hacé clic en **Cargar descomprimida** y elegí la carpeta extraída.

**Uso**

- Hacé clic en el icono de Bookmark Scrub para abrir el popup o usá **Vista completa** para abrirlo en una pestaña.
- Pulsá **Escanear todo** (o **Iniciar análisis**). La primera vez se explica por qué se necesita acceso a los sitios: elegí **Permitir y escanear** o **Ahora no**. Podés habilitarlo más tarde desde el mismo botón o en `chrome://extensions` → Bookmark Scrub → Detalles → Acceso a sitios.
- Revisá las pestañas **Problemas** (Caídos, No se pudo comprobar, Redirecciones, Funcionan), **Duplicados** y **Todos**.
- Seleccioná marcadores con las casillas, **Seleccionar todo** o los botones inferiores. Las copias duplicadas nunca vienen preseleccionadas; **Seleccionar duplicados** solo elige duplicados exactos.
- Pulsá **Limpiar seleccionados** y confirmá el diálogo. El aviso explica cuándo se conserva una copia duplicada o cuándo todas las copias están caídas.
- **Exportar respaldo** descarga todos los marcadores y carpetas en HTML, sin necesidad de acceso a sitios.
- **Deshacer** restaura la última eliminación. Se guardan las últimas 10 eliminaciones; si la carpeta original ya no existe se usa **Bookmark Scrub - Recuperados** (o la carpeta existente con ese nombre). Lo restaurado conserva su último estado con la marca «Verificado antes de restaurar» hasta el próximo análisis.
- Mientras hay un análisis en curso o pausado, los botones de eliminar y deshacer quedan deshabilitados en todas las ventanas abiertas.

**Permisos**

- `bookmarks`: leer el árbol de marcadores y crear o quitar marcadores al eliminar y deshacer.
- `storage`: guardar localmente el progreso, los resultados, los duplicados y el historial de deshacer.
- `alarms`: reanudar análisis pausados o interrumpidos.
- Acceso a sitios web (`http://*/*`, `https://*/*`): permiso opcional que se pide solo al iniciar un análisis para consultar el estado HTTP de tus enlaces. Se puede rechazar o revocar en cualquier momento.

**Límites conocidos**

- Solo se consulta el estado HTTP y la URL final. No inicia sesión, no ejecuta scripts de la página y no detecta páginas de error encubiertas ni cambios de contenido.
- Algunos sitios bloquean solicitudes automáticas o sin cookies y responden 403, 405, 429 o 5xx; esos casos quedan como «No se pudo comprobar».
- Solo se comprueban enlaces `http` y `https`; los demás protocolos se omiten.
- Los análisis se inician manualmente y pueden tardar unos minutos en colecciones grandes.
- Los duplicados se comparan solo por URL, no por contenido. Los posibles duplicados no se seleccionan automáticamente.
- Deshacer guarda las últimas 10 eliminaciones; para un respaldo completo usá **Exportar respaldo**.
- La interfaz está disponible en inglés y español para Chrome de escritorio con Manifest V3.
- Al desinstalar la extensión o borrar sus datos se eliminan los resultados y el historial guardados localmente.

**Pruebas**

```sh
npm test
```

o

```sh
node --test
```

Las pruebas usan una API falsa de Chrome, no usan marcadores reales ni hacen solicitudes de red. Para generar el zip de distribución: `npm run package`.
