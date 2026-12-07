# Configuration

Configuration is read from the environment (see `.env.example`). Invalid numbers, URLs, `MCP_*` booleans, `DALUX_TRUST_FORWARDED_USER` and unknown tool names stop the server at startup. Other `DALUX_*` switches are enabled only by the exact value `true`.

## Dalux API

| Variable | Default | Description |
|---|---|---|
| `DALUX_API_KEY` | – | **Required.** Key of the Dalux API identity. |
| `DALUX_BASE_URL` | `https://field.dalux.com/service/api` | Customer-specific base URL (Dalux: company settings → API identities → copy API base URL), e.g. `https://node1.field.dalux.com/service/api`. Must be `https` on a `*.dalux.com` host. |
| `DALUX_ALLOW_CUSTOM_BASE_URL` | `false` | Allow an `https` base URL outside `*.dalux.com`. |
| `DALUX_TIMEOUT_MS` | `30000` | Timeout per request. |
| `DALUX_MAX_CONCURRENCY` | `4` | Maximum concurrent requests to Dalux. |
| `DALUX_MAX_DOWNLOAD_BYTES` | `26214400` (25 MB) | Upper bound for `dalux_download_file` (at most 100 MB); the per-call default is 10 MB. |

## Access control

| Variable | Default | Description |
|---|---|---|
| `DALUX_ENABLE_WRITES` | `false` | Enable the three write tools. |
| `DALUX_DISABLED_TOOLS` | – | Comma-separated tool names to disable, e.g. `dalux_list_project_users`. |
| `DALUX_ALLOWED_PROJECT_IDS` | – | Comma-separated project ids; tools taking a `projectId` reject any other and `dalux_list_projects` is filtered. Project numbers and names resolve only to allowed projects. The company catalog, project templates and the account-wide metadata mappings (`dalux_list_property_mappings` with `scope=companyCatalog`, or `scope=project` without `projectId`) are not restricted. |
| `DALUX_ALLOW_PROJECT_CREATE` | `false` | Allow project creation while `DALUX_ALLOWED_PROJECT_IDS` is set. |
| `DALUX_ALLOWED_ADMIN_EMAIL_DOMAINS` | – | Comma-separated domains allowed as `adminEmail` when creating projects. |
| `DALUX_LICENSE_PRECHECK` | `true` | `false` turns off the Box Pro check made before Box calls; Dalux then answers `403 E40301` itself. |
| `DALUX_AUDIT_LOG` | – | Path of a JSONL audit log: one record per tool call start, finish and error, with ids in clear text, duration, status and the caller passed by an embedding host or forwarded by a trusted gateway (`DALUX_TRUST_FORWARDED_USER`); export finish records add counts and the archive size under `details`. Write tools refuse to run if the log cannot be written. |

## HTTP transport

Images are published to `ghcr.io/borgels/mcp-server-dalux`: `latest` and the commit SHA from `main`, and `vX.Y.Z` for release tags. The container serves streamable HTTP at `/mcp` on port 3000, plus an unauthenticated `GET /healthz`. Clients send `Authorization: Bearer <MCP_HTTP_TOKEN>`. The server will not start on a non-loopback address without a token of at least 32 characters.

| Variable | Default | Description |
|---|---|---|
| `MCP_HTTP_TOKEN` | – | Bearer token, at least 32 printable ASCII characters (also on loopback). Required unless bound to loopback. |
| `MCP_HTTP_HOST` or `HOST` | `127.0.0.1` (`0.0.0.0` in the image) | Bind address; `MCP_HTTP_HOST` takes precedence. |
| `PORT` | `3000` | Listen port. |
| `MCP_ALLOWED_ORIGINS` | localhost origins | Comma-separated browser origins allowed to call the server. |
| `MCP_ALLOW_ANY_ORIGIN` | `false` | Allow any origin; requires a token. |
| `MCP_ALLOWED_HOSTS` | loopback names on a loopback bind | Comma-separated accepted `Host` header names. |
| `MCP_MAX_BODY_BYTES` | `10485760` | Maximum request body. |
| `MCP_AUTH_FAILURE_LIMIT`, `MCP_AUTH_FAILURE_WINDOW_MS` | `20`, `60000` | Failed-authentication limit per client address; `0` disables it. |
| `MCP_HTTP_ALLOW_UNAUTHENTICATED` | `false` | Permit a non-loopback bind without a token. Only for isolated networks. |
| `DALUX_TRUST_FORWARDED_USER` | `false` | Record the `X-MCP-User` request header as the caller in the audit log. Only honoured on requests with a valid `MCP_HTTP_TOKEN`; the server refuses to start with this set and no token. Accepts `true`/`false` (also `1`/`0`, `yes`/`no`, `on`/`off`). |

## Exports

`dalux_export_quality_plans` writes a ZIP archive and returns where to get it; the archive itself never passes through the conversation. How the archive is delivered depends on the mode, and the tool is refused when no delivery is configured:

- **HTTP with `DALUX_PUBLIC_BASE_URL`:** a download link served by the same server (below).
- **stdio:** the archive is kept in `DALUX_EXPORT_DIR` and the tool returns its path.
- **`./gateway` without storage:** the host's `exportLinks` hook. The tool only returns the host's link, and the archive is built as a stream while the person downloads it (`openExport`); nothing is written to disk (see [embedding.md](embedding.md)).
- **`./gateway` with a file:** the host's `exportDelivery` hook gets the finished archive on disk.
- **`DALUX_EXPORT_DELIVERY=file`:** opts HTTP and gateway mode into keeping the archive on the server disk and returning the path.

| Variable | Default | Description |
|---|---|---|
| `DALUX_PUBLIC_BASE_URL` | – | Origin clients reach the HTTP server at, e.g. `https://mcp.example.com` (no path; downloads are served at the server root). Enables download links at `GET /downloads/<token>/<file>.zip`. `https`, or `http` on loopback. |
| `DALUX_EXPORT_DELIVERY` | – | `file`: keep archives in `DALUX_EXPORT_DIR` and return the path, also in HTTP and gateway mode. Such files are not deleted automatically. |
| `DALUX_EXPORT_DIR` | `<os temp>/mcp-server-dalux-exports` | Export directory. Must be a real directory (not a symlink) owned by the server user and not writable by group or others. Each process works in its own subdirectory (`dalux-export-XXXXXX`) and cleans only that one, plus subdirectories of earlier processes older than 25 hours. |
| `DALUX_EXPORT_TTL_MINUTES` | `30` | Lifetime of a download link (1 to 1440); the archive is deleted when it expires. |
| `DALUX_EXPORT_ONE_TIME` | `false` | Delete an archive after its first complete download. Link previews in chat clients or mail scanners that fetch the URL can use up a one-time link before the user clicks it. |
| `DALUX_EXPORT_MAX_TOTAL_BYTES` | `2147483648` (2 GB) | Cap on one archive, index files included; once reached, the remaining photos are skipped and listed as failures. |
| `DALUX_EXPORT_MAX_STORED_BYTES` | `4294967296` (4 GB) | Cap on the archives a process holds on disk at once (links not yet expired plus exports being written). A new export gets at most the remaining room; when none is left it is refused. Live links are never evicted. |
| `DALUX_EXPORT_MAX_STORED_ENTRIES` | `20` | Cap on the number of such archives. |
| `DALUX_EXPORT_MAX_FILE_BYTES` | `67108864` (64 MB) | Cap per downloaded file (at most 256 MB). |
| `DALUX_EXPORT_MAX_INFLIGHT_BYTES` | `268435456` (256 MB) | Memory reserved for downloads in flight: each running download reserves `DALUX_EXPORT_MAX_FILE_BYTES`, and downloads start only while the reservations fit (at least one runs). |
| `DALUX_EXPORT_MAX_FILES` | `20000` | Cap on the number of photos and attachments. |
| `DALUX_EXPORT_TIMEOUT_MS` | `900000` (15 min) | Time budget per export, reading the lists included; lists and files not read by then are listed as failures. |
| `DALUX_EXPORT_MAX_CONCURRENT` | `2` | Exports running at the same time per process. |

A streamed export (`openExport`) uses the same limits, except the stored-archive caps and the free-space check, which do not apply: nothing is stored. It downloads one file at a time, so its memory is about `DALUX_EXPORT_MAX_FILE_BYTES` plus the lists and the index. `DALUX_EXPORT_TIMEOUT_MS` counts from the opening, download time included: photos not written by then are skipped and the index ends the archive. A stream still open after twice that time is stopped, whether its reader stopped reading or is still reading slowly: set the limit with the slowest expected download in mind. It takes an export slot (`DALUX_EXPORT_MAX_CONCURRENT`) until it has ended or the reader has cancelled it.

Before an export to disk starts, the server checks the stored-archive limits and that the file system has at least the archive cap plus 64 MB free. Peak memory of one export is about `max(DALUX_EXPORT_MAX_INFLIGHT_BYTES, DALUX_EXPORT_MAX_FILE_BYTES)` for photos, plus the project's plan, form and attachment lists and the index, which are held in memory (proportional to the project, typically a few MB).

The archive holds `index.json` (plans → control points → registrations, each with every answered field, status, created/modified time and user, work package, location with building, level, room, drawing name and xyz/gps coordinates, plus coverage counts and a `failures` list), `index.csv` (one row per control point), `registrations.csv` (one row per registration) and `photos/<planCode>/<registrationId>-<n>.<ext>`, where `planCode` is the plan's kind and Dalux id (`test-<testPlanId>`), `registrationId` is the Dalux form id, and the paths are listed under each registration in `index.json`. File and folder names come from ids only, never from names. The index and CSV files are redacted of the API key before they are written, and a photo whose bytes contain the key is left out (listed in `failures`). Drawing snapshots from the form location are stored as `<registrationId>-location-<n>.<ext>`. File extensions are kept only for common photo, video, document and drawing types (jpg, jpeg, png, gif, webp, heic, heif, tif, tiff, bmp, pdf, mp4, mov, m4v, txt, csv, doc, docx, xls, xlsx, dwg, ifc); anything else is stored as `.bin` unless the content type is one of those. Plans are ordered by kind, name and id, control points by number, registrations by creation time. A file or list that cannot be read is recorded in `failures` instead of failing the export.

Download links are capability URLs: the 32-byte random token in the path is the only credential, the MCP bearer token is not required, and anyone holding the link can download the archive until it expires. Only a hash of the token is kept in memory (links do not survive a restart), unknown or expired tokens and any other path under `/downloads/` get `404`, responses are `Content-Disposition: attachment` and `Cache-Control: no-store`, and logs show a short hash instead of the token. A gateway in front must let `GET /downloads/*` through to the server without its own sign-in, or the link will not work for the user.
