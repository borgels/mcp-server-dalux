# mcp-server-dalux

A [Model Context Protocol](https://modelcontextprotocol.io) server for the [Dalux Build API](https://app.swaggerhub.com/apis-docs/Dalux/DaluxBuild-api/4.15). It lets an MCP client (Claude or any other MCP-capable assistant) read Dalux **Field** data (tasks, safety issues, forms, inspection and test plans) and Dalux **Box** documents (file areas, folders, files, version sets), and optionally perform the few write operations the API offers.

> This is an independent, unofficial project. It is not developed, endorsed or supported by Dalux.

- Read-only by default; writes are opt-in per instance.
- One Dalux API identity per server instance; the server does no per-user authorization itself (see [Security model](#security-model)).
- Two transports: stdio for local clients, stateless streamable HTTP for containers and gateways.

[docs/usage.md](docs/usage.md) covers setting up the Dalux API identity, connecting clients, and typical workflows.

## Tools

| Tool | Purpose |
|---|---|
| `dalux_search_capabilities` | Find the right tool for a question; does not call Dalux. |
| `dalux_list_projects`, `dalux_get_project` | Projects and project templates, project metadata; `dalux_get_project` adds a `license` summary of the enabled modules (Box/Field tier, restrictions). |
| `dalux_list_project_users` | Users on a project. |
| `dalux_list_tasks`, `dalux_get_task`, `dalux_get_task_changes`, `dalux_list_task_attachments` | Tasks, approvals, safety issues and observations; change feed; attachments. |
| `dalux_task_overview` | Every task, defect, approval and safety item with its current status, responsible user, assigned role and work package (from the change feed, since the task itself has no status), counts by status, type, responsible and work package; filters for open/closed, usage, type, responsible, creator and work package. `closedAt` per task; `byCompany` adds the responsible company and open counts per company; `trend` (week/month) adds opened, closed and open-at-end per period, for a chart. |
| `dalux_list_forms`, `dalux_get_form`, `dalux_list_form_attachments` | Forms and checklists with their answers. |
| `dalux_form_overview` | Forms and checklists counted by status and template, newest first; filters for date, template, status, creator and work package. `trend` (week/month) adds the forms created per period by template, for a chart. |
| `dalux_list_quality_plans` | Inspection and test plans, items, zones, registrations. |
| `dalux_quality_overview` | Progress per inspection and test plan: control points, Dalux's planned/ongoing/completed counts and registrations by status, with totals. |
| `dalux_project_changes_since` | What has happened since a date on one project, or on every project the call may reach (at most 25): tasks opened and closed (by when they got their closed status) by usage and responsible company, open now, new registrations per inspection/test plan, forms per template, with totals; the tasks themselves for one project. Fixed answer form (`outputSchema`); names no person (companies instead); `complete: false` with `incomplete` per project. |
| `dalux_handover_readiness` | Whether a project is ready for handover: `status` (`ready`, `not_ready`, `unknown`) and `blockers`: control points without a registration, with only open registrations or a zone without one, open forms, and open defects, approvals and safety issues by responsible company. Fixed answer form (`outputSchema`); names no person. |
| `dalux_export_quality_plans` | All inspection and test plans of a project with control points, registrations (answered fields, status, author, location) and their photos, as one ZIP archive. Returns a short-lived download link or a local path, not the content. See [Exports](#exports). |
| `dalux_list_work_packages` | Work packages. |
| `dalux_list_file_areas`, `dalux_list_folders`, `dalux_list_files`, `dalux_list_version_sets` | Box structure and file metadata (`includeProperties` adds file properties to file lists). |
| `dalux_download_file` | Content of one file revision (size-capped). |
| `dalux_get_file_link` | A short-lived link, given by an embedding host, that streams a file revision to the person (no size cap). Only with `./gateway` and a `fileLinks` hook. |
| `dalux_show_attachments` | The photos and attachments on one task or defect (`taskId`) or one form or checklist (`formId`, also a plan registration's form), shown in the conversation: photos as MCP `image` content (JPEG/PNG, upright, scaled to `maxEdge`, default 1568 px, without metadata; up to `maxImages`, default 5, max 10), the location's drawing snapshots, and the text of PDFs. Lists every attachment and why one is not shown. Dalux Field only (no Box Pro). See [Photos and files in the conversation](#photos-and-files-in-the-conversation). |
| `dalux_show_file` | One Box file revision shown in the conversation: an image as `image` content, a PDF or text file as its text. Other formats point to `dalux_get_file_link`. |
| `dalux_list_companies` | Companies on a project or in the company catalog. |
| `dalux_list_property_mappings` | Property and metadata fields with their allowed values: file properties for a folder or file (Box), project metadata (for new projects or one project), company catalog metadata. |
| `dalux_upload_file` *(write)* | Upload a new file or a new revision. |
| `dalux_change_company` *(write)* | Create or update a project or catalog company. |
| `dalux_change_project` *(write)* | Create or update a project. |

**Project references.** Dalux addresses projects by an internal `projectId` (a long numeric id from `dalux_list_projects`), not by the project number or name people use. Read tools that take `projectId` also accept the project number or the exact project name (trimmed, case-insensitive) and resolve it to the internal id through the project list, read with one extra request on every call (nothing is kept between calls); the result then carries a `resolvedProject` field (id, number, name) showing what matched. A value of 12 or more digits, or one listed in `DALUX_ALLOWED_PROJECT_IDS`, is used unchanged without that request. Ids, numbers and names are matched together: a reference that matches no project, or more than one (for example one project's number and another project's name), returns an error with the number of candidates and up to five of their numeric `projectId` values; a project's number and name are Dalux's text and never appear in an error (`dalux_list_projects` shows them as data). Similar-project hints need at least three characters, and while `dalux_list_projects` is disabled errors name no projects. With `DALUX_ALLOWED_PROJECT_IDS` set, only allowed projects are considered. Write tools (`dalux_upload_file`, `dalux_change_company`, `dalux_change_project`) accept only an exact id; a number or name is refused with the `projectId` it matches, to retry with. If the project list has more pages than one lookup reads (25), a number or name is not resolved: reads pass the value to Dalux unchanged and writes are refused. If the project list cannot be read, the value is passed to Dalux unchanged. The audit log records the resolved id; a `projectId` that is not an exact id is logged as `projectIdSha256`, and a failed resolution is logged with a fixed message that names no projects.

Observed, not documented by Dalux: the Box endpoints (file areas, folders, files, version sets, download, upload, file property mappings) require Box Pro on the project; on other tiers Dalux answers `403 E40301` ("requires the project to have Box Pro enabled"). Before a Box call the server reads the project modules (one extra request on every Box call; the answer is not kept) and fails fast when they show a Box tier other than Pro, or a module list without Box. If the modules cannot be read or interpreted, the call goes ahead. `DALUX_LICENSE_PRECHECK=false` turns this check off.

Not offered by the Dalux Build API (4.15, the latest published version): creating or editing tasks, forms and inspection or test plans, user management, webhooks, and model or geometry queries (model files can be listed and downloaded as files). Dalux FM has a separate API that this server does not cover.

## Quick start

Requires Node.js 22 or later and a Dalux API key ([docs/usage.md](docs/usage.md#1-create-a-dalux-api-identity)).

Install from npm and run the stdio server:

```bash
npx mcp-server-dalux
```

Or build from source:

```bash
git clone https://github.com/borgels/mcp-server-dalux.git
cd mcp-server-dalux
npm ci
npm run build
```

Claude Code:

```bash
claude mcp add dalux \
  --env DALUX_API_KEY=<key> --env DALUX_BASE_URL=<base url> \
  -- node /path/to/mcp-server-dalux/dist/transports/stdio.js
```

Claude Desktop (`claude_desktop_config.json`), or any client that launches stdio servers:

```json
{
  "mcpServers": {
    "dalux": {
      "command": "node",
      "args": ["/path/to/mcp-server-dalux/dist/transports/stdio.js"],
      "env": {
        "DALUX_API_KEY": "<key>",
        "DALUX_BASE_URL": "<base url>"
      }
    }
  }
}
```

### Docker and HTTP

Images are published to `ghcr.io/borgels/mcp-server-dalux`: `latest` and the commit SHA from `main`, and `vX.Y.Z` for release tags. The container serves streamable HTTP at `/mcp` on port 3000, plus an unauthenticated `GET /healthz`.

```bash
TOKEN=$(openssl rand -hex 32); echo "$TOKEN"
docker run -d --name dalux-mcp -p 127.0.0.1:3000:3000 \
  -e DALUX_API_KEY=<key> \
  -e DALUX_BASE_URL=<base url> \
  -e MCP_HTTP_TOKEN="$TOKEN" \
  ghcr.io/borgels/mcp-server-dalux:latest

claude mcp add --transport http dalux http://127.0.0.1:3000/mcp \
  --header "Authorization: Bearer $TOKEN"
```

Clients send `Authorization: Bearer <MCP_HTTP_TOKEN>`. The server will not start on a non-loopback address without a token of at least 32 characters. It does not terminate TLS; run it behind a reverse proxy or gateway that does.

### Photos and files in the conversation

`dalux_show_attachments` and `dalux_show_file` let the AI look at photos and read documents, and let the person see them in the conversation, instead of handing out links.

- **Images** are returned as MCP `image` content (`{ type: 'image', data, mimeType }`), each behind a short text caption with its name, field, date and `attachmentId`. JPEG and PNG only (recognised by their bytes): decoded, turned upright from the EXIF orientation, scaled down by area averaging so the long edge is at most `maxEdge` (default 1568 px, what vision models use without scaling again) and encoded again as JPEG (quality lowered, then size, until it is at most 1 MB). Re-encoding drops all metadata, GPS included. A PNG is always decoded and encoded again: as PNG when it already fits (only the pixels go on, never text, Exif or XMP chunks), otherwise as JPEG. Images over 24 megapixels (read from the file's header before decoding) are refused as too large. Decoding and scaling run in the same worker thread as PDFs, so a large photo does not hold up the event loop either. One answer holds at most `maxImages` (default 5, max 10) and 4 MB of images; the rest are listed with the reason, and a photo over the limit is not downloaded.
- **PDFs** are returned as their text (pdf.js through `unpdf`), at most `maxDocumentChars` (default 40,000) per answer, with page markers. Every process reads all callers' files, so a PDF is read within fixed limits. The whole reading runs in a worker thread (one at a time per process) with a heap limit (`resourceLimits`), a watch on the process's resident memory (the decoders' buffers live outside the heap; the worker is terminated when it has grown by 640 MB) and the time limit (20 seconds per file, the call's own deadline), so a crafted file can neither take the process's memory nor hold up its event loop. The worker is bundled into the package's code and started from a `data:` URL, so it needs no file of its own at run time, also when a host bundles this package. Inside the worker a cheap first filter unpacks every compressed stream against a ceiling of 64 MB in total: each stream bounded by its `/Length` (also an indirect one), names with `#` escapes decoded, an indirect `/Filter` looked up and every Flate stage of a chain counted; a stream it cannot bound (unknown length, LZW, run-length, ASCII filters, Crypt) and an encrypted file are refused with the reason. The reader then reads page by page and stops at the character limit, at most 100 pages per answer. A PDF without text (a scan or a drawing) is listed, not shown. PDFs are not sent as embedded resources: AI apps do not reliably read them today.
- **Other formats** (GIF, WebP, HEIC, Office files, models) are listed only.
- **Nothing is kept.** Every file is fetched, prepared in memory and let go before the next one; nothing is written to disk or cached. The whole API key in a file's bytes (before and after re-encoding) withholds that file.
- **Audit** records counts and sizes only (`shownImages`, `shownDocuments`, `notShown`, `sizeBytes`, `imageBytes`), never a file name or content.
- **Embedding:** `callTool` returns the shown blocks in `shown` (text and image, in order), separate from `content`, so a host that only reads text is unaffected; a host passes `shown` on after `content`. Text in `shown` is redacted like the rest of the result; image data is never changed.
- **Where to find them:** task attachments and form attachments are project-wide lists in the Dalux Build API (4.15), so the tool reads the whole list (up to 40 × 25 pages, within 150 seconds) and keeps those of the task or form.

## Configuration

Configuration is read from the environment (see `.env.example`). Invalid numbers, URLs, `MCP_*` booleans, `DALUX_TRUST_FORWARDED_USER` and unknown tool names stop the server at startup. Other `DALUX_*` switches are enabled only by the exact value `true`.

### Dalux API

| Variable | Default | Description |
|---|---|---|
| `DALUX_API_KEY` | – | **Required.** Key of the Dalux API identity. |
| `DALUX_BASE_URL` | `https://field.dalux.com/service/api` | Customer-specific base URL (Dalux: company settings → API identities → copy API base URL), e.g. `https://node1.field.dalux.com/service/api`. Must be `https` on a `*.dalux.com` host. |
| `DALUX_ALLOW_CUSTOM_BASE_URL` | `false` | Allow an `https` base URL outside `*.dalux.com`. |
| `DALUX_TIMEOUT_MS` | `30000` | Timeout per request. |
| `DALUX_MAX_CONCURRENCY` | `4` | Maximum concurrent requests to Dalux. |
| `DALUX_MAX_DOWNLOAD_BYTES` | `26214400` (25 MB) | Upper bound for `dalux_download_file` (at most 100 MB); the per-call default is 10 MB. |

### Access control

| Variable | Default | Description |
|---|---|---|
| `DALUX_ENABLE_WRITES` | `false` | Enable the three write tools. |
| `DALUX_DISABLED_TOOLS` | – | Comma-separated tool names to disable, e.g. `dalux_list_project_users`. |
| `DALUX_ALLOWED_PROJECT_IDS` | – | Comma-separated project ids; tools taking a `projectId` reject any other and `dalux_list_projects` is filtered. Project numbers and names resolve only to allowed projects. The company catalog, project templates and the account-wide metadata mappings (`dalux_list_property_mappings` with `scope=companyCatalog`, or `scope=project` without `projectId`) are not restricted. |
| `DALUX_ALLOW_PROJECT_CREATE` | `false` | Allow project creation while `DALUX_ALLOWED_PROJECT_IDS` is set. |
| `DALUX_ALLOWED_ADMIN_EMAIL_DOMAINS` | – | Comma-separated domains allowed as `adminEmail` when creating projects. |
| `DALUX_LICENSE_PRECHECK` | `true` | `false` turns off the Box Pro check made before Box calls; Dalux then answers `403 E40301` itself. |
| `DALUX_AUDIT_LOG` | – | Path of a JSONL audit log: one record per tool call start, finish and error, with ids in clear text, duration, status and the caller passed by an embedding host or forwarded by a trusted gateway (`DALUX_TRUST_FORWARDED_USER`); export finish records add counts and the archive size under `details`. Write tools refuse to run if the log cannot be written. |

### HTTP transport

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

### Exports

`dalux_export_quality_plans` writes a ZIP archive and returns where to get it; the archive itself never passes through the conversation. How the archive is delivered depends on the mode, and the tool is refused when no delivery is configured:

- **HTTP with `DALUX_PUBLIC_BASE_URL`:** a download link served by the same server (below).
- **stdio:** the archive is kept in `DALUX_EXPORT_DIR` and the tool returns its path.
- **`./gateway`:** the host's `exportDelivery` hook (see [Embedding](#embedding-gateway)).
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

Before an export starts, the server checks the stored-archive limits and that the file system has at least the archive cap plus 64 MB free. Peak memory of one export is about `max(DALUX_EXPORT_MAX_INFLIGHT_BYTES, DALUX_EXPORT_MAX_FILE_BYTES)` for photos, plus the project's plan, form and attachment lists and the index, which are held in memory (proportional to the project, typically a few MB).

The archive holds `index.json` (plans → control points → registrations, each with every answered field, status, created/modified time and user, work package, location with building, level, room, drawing name and xyz/gps coordinates, plus coverage counts and a `failures` list), `index.csv` (one row per control point), `registrations.csv` (one row per registration) and `photos/<planCode>/<registrationId>-<n>.<ext>`, where `planCode` is the plan's kind and Dalux id (`test-<testPlanId>`), `registrationId` is the Dalux form id, and the paths are listed under each registration in `index.json`. File and folder names come from ids only, never from names. The index and CSV files are redacted of the API key before they are written, and a photo whose bytes contain the key is left out (listed in `failures`). Drawing snapshots from the form location are stored as `<registrationId>-location-<n>.<ext>`. File extensions are kept only for common photo, video, document and drawing types (jpg, jpeg, png, gif, webp, heic, heif, tif, tiff, bmp, pdf, mp4, mov, m4v, txt, csv, doc, docx, xls, xlsx, dwg, ifc); anything else is stored as `.bin` unless the content type is one of those. Plans are ordered by kind, name and id, control points by number, registrations by creation time. A file or list that cannot be read is recorded in `failures` instead of failing the export.

Download links are capability URLs: the 32-byte random token in the path is the only credential, the MCP bearer token is not required, and anyone holding the link can download the archive until it expires. Only a hash of the token is kept in memory (links do not survive a restart), unknown or expired tokens and any other path under `/downloads/` get `404`, responses are `Content-Disposition: attachment` and `Cache-Control: no-store`, and logs show a short hash instead of the token. A gateway in front must let `GET /downloads/*` through to the server without its own sign-in, or the link will not work for the user.

## Threat model

What this server guarantees about the API key, and what it does not. It is
the yardstick for every change that touches errors, results, exports or
audit.

**Scope.** Guarantees (a), (b) and (c) apply to the embeddable gateway
(`./gateway`), the surface a multi-tenant host uses. The standalone MCP
server, configured from the environment for one key, keeps best-effort
redaction: its errors, audit records, downloads and exports are redacted with
its key, but it is not held to these guarantees.

**Guaranteed:**

- **(a) The key never reaches anything persisted or shared:** audit sinks and
  the audit log file, logs, error texts, export hooks or export files.
  Errors are our own texts; audit records and everything a gateway instance
  returns are redacted with the instance's own key before they leave it. An
  export archive is redacted before it is written (its index and CSV files;
  photos whose bytes contain the key are left out), its file names are built
  from ids, and a download whose bytes contain the key is refused.
- **(b) No vendor-controlled free text in errors.** An error carries our own
  fixed text, the HTTP status, a documented Dalux error code from a fixed
  list, and a parsed Retry-After; never a response body, a Dalux message, a
  redirect's `Location`, or the message of an error thrown while reading a
  response. A failure kept inside an otherwise returned result is the
  status or our own text as well. Errors never quote the key, the configured address or a refused configuration value (a timeout names its limit in milliseconds).
- **(c) Results go only to the tenant whose key it is.** One gateway
  instance per tenant; every call runs in a scope of its own; nothing about a
  tenant is kept in process-wide state. The MCP server serves one key.

**Not guaranteed (residual risk):** Dalux deliberately echoing the
customer's own key back in data. Results are redacted on a best-effort
basis: the exact key and its URL- and JSON-encoded forms, in strings, object
keys and the string form of numbers and booleans, are replaced by
`"‹redacted›"` before anything is serialised. Only the whole key is matched
in a result, an error text, a file (downloaded, streamed or exported), its
name, type and size, and the ids handed to a hook: Dalux's data is passed on
as it came, and a text or a file that only shares some characters with the
key is ordinary data. A key that comes back otherwise transformed (cut
short, split into pieces, reversed, re-encoded, hashed, inside a compressed
file) is not recognised. Such data reaches only the tenant whose key it is,
which already holds it. **What leaves a gateway does not hold the key.** This is checked at
the sink, not inferred from our texts: every output is checked in its final
form, and one that fails the check is replaced by a fixed fallback. A tool
result as a whole (outer fields such as `isError` included), a streamed or
downloaded file, every entry path, the archive name and every finished file
of an export archive (a file that holds the key is left out, with the fixed
note `withheld.txt`) must not hold the whole key in any of its forms; the
tool list, audit records, stderr lines and construction errors must not hold
a piece of 6 characters of the key (or of one of its encoded forms). Pieces
are looked for only there, never in what goes back to the caller
(`SecretRedactor.forRecords`), and a value derived from a secret and
something public (base64 of `id:secret`, say) is added with `addDerived`, so
it is only ever matched whole. A result becomes a fixed
"withheld" error, an audit record or line becomes a fixed one, and a
construction error becomes the fixed refusal. Every error a gateway throws is a fresh error in final form: no `cause`, a `stack` of only `name: message` (no frames, paths or function names), and name, message and stack masked against the secret. An export whose local file path holds the key is refused before anything is written, and a configured export directory or audit log path that shares a piece of 6 characters with the key is refused when the gateway is created. The fallbacks are a small,
closed set (`src/fallbacks.ts`), and a key that shares a piece with any of
them, or with the tool list, is refused when the gateway is created.

**Scope.** The host is the embedding router. It is trusted and already holds the key and every credential it passes in. Out of scope: host-supplied code that misbehaves (hooks, a `toJSON` on a hook's result), and echoing back to the host a value the host itself passed in. In scope: values the vendor returns, and anything persisted.

**Key admission.** Every key is a secret the vendor issues. A gateway
accepts only printable ASCII (0x21-0x7E) of at least 16 characters, checked
before anything is built from the key. As a cheap first filter it also
refuses a key that shares a piece of 6 characters with a string literal in
`src/` (`src/fixed-corpus.generated.ts`, kept up to date by a test). The
refusal is a fixed text that never repeats the key. The standalone MCP server applies
the same redaction to errors, audit records, downloads and exports on a
best-effort basis; its other successful results are passed on as Dalux
returned them. Project references that match several
projects name the candidates from the project list (Dalux data).

## Security model

- **One shared identity.** Every caller acts with the rights of the configured Dalux API identity. Give it the least rights that work: no company access unless needed, and membership only in the user groups of the projects it needs. Rotate the key before it expires.
- **Per-user authorization belongs in front of the server.** The server checks a single bearer token and does not know the end user. For multi-user use, run it behind an identity-aware gateway (for example OIDC against your identity provider) that decides which users and groups may call which tools, holds the bearer token, and is the only network path to the server. Hosts can also embed the tools through the `./gateway` module export and pass the caller identity into the audit log.
- **Forwarded user identity is opt-in.** With `DALUX_TRUST_FORWARDED_USER=true`, the HTTP transport records the `X-MCP-User` header sent by the gateway as the caller in the audit log, the same field the `./gateway` export fills from `callTool(..., { caller })`. The header is only read on requests that present a valid `MCP_HTTP_TOKEN`, so only a client holding the token (the gateway) can assert an identity; the server refuses to start with the flag set and no token. A repeated header, or a value with a comma, control or non-ASCII characters, or more than 320 characters, is rejected with `400`. Without the flag the header is ignored and not logged. The gateway must strip any `X-MCP-User` header sent by the client and set its own. The identity is used for audit only: every call still runs with the rights of the shared Dalux API identity.
- **Tool access is not data access.** A gateway controls who may call which tool; every permitted caller still sees every project the API identity can see. To separate data, run several instances with different API identities or `DALUX_ALLOWED_PROJECT_IDS`, and route each group to its own instance.
- **Writes are off by default.** When enabled they can be narrowed with the allowlists above, and write tools are annotated as destructive so clients can ask for confirmation.
- **Dalux content is untrusted input.** Task texts, form answers, file names and file contents are written by project participants. Tool results label them as data; clients that combine this server with other tools should treat them accordingly.
- **The API key stays on the API origin.** The key is never sent to another origin (redirects are handled manually), pagination links are only followed on the configured base URL and resource, and error messages carry no Dalux text: the HTTP status, a documented Dalux error code with our hint, and a parsed Retry-After. Everything a gateway instance returns is redacted of its key (the whole key, in any of its forms) on a best-effort basis; audit records also of every piece of six characters or more. See the threat model above for what is and is not guaranteed.
- **Export links are bearer capabilities.** `dalux_export_quality_plans` returns a link that works without authentication until it expires (`DALUX_EXPORT_TTL_MINUTES`, optionally one-time). It reaches the language model and the conversation like any tool result. Disable the tool with `DALUX_DISABLED_TOOLS` where that is not acceptable.
- **Personal data.** Project users, assignees and attachments contain personal data, which reaches the language model your client uses. Disable `dalux_list_project_users` with `DALUX_DISABLED_TOOLS` if you do not need it.

Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Pagination

Dalux lists use opaque continuation links. List tools return `items`, `pagesFetched`, `nextPage`, `endOfIncrementalStream`, and `totalItems`/`totalRemainingItems` when Dalux provides them. Pass `nextPage` back as `pageLink` to continue. For incremental lists (files, forms, form attachments, version-set files), `endOfIncrementalStream: true` means you have caught up; keep the link and call it later to receive only changes.

## Embedding (`./gateway`)

A host application can run the tools in-process instead of over MCP:

```ts
import { createDaluxGateway, daluxToolCatalog } from 'mcp-server-dalux/gateway';

const gateway = createDaluxGateway({ apiKey: tenant.apiKey, baseUrl: tenant.baseUrl });
const result = await gateway.callTool('list_projects', {}, { caller: 'user@example.com' });
```

- **Explicit credentials.** `apiKey` and `baseUrl` (the customer-specific API base URL) are required; a missing value throws when the gateway is created. A gateway never reads `DALUX_API_KEY` or `DALUX_BASE_URL` from the environment, so one tenant cannot silently fall back to the process's credentials. The stdio and HTTP transports still read them from the environment.
- **Several tenants in one process.** Create one gateway per API identity. Each instance redacts error text, tool results and audit records with its own key only; no key is kept in a process-wide registry, and a dropped instance releases its key.
- **Instance policy from the host.** Pass `policy` to `createDaluxGateway`: `enableWrites` (default false), `disabledTools` (must name known tools), `allowedProjectIds`, `allowProjectCreate`, `allowedAdminEmailDomains` (lists must not be empty), `licensePrecheck` (default true) and `audit`, a function that receives each audit record instead of `DALUX_AUDIT_LOG` (without it the instance writes no audit; a write tool does not run if the sink throws on its start record). An instance with `policy` reads none of the policy or audit variables (`DALUX_ENABLE_WRITES`, `DALUX_DISABLED_TOOLS`, `DALUX_ALLOWED_PROJECT_IDS`, `DALUX_ALLOW_PROJECT_CREATE`, `DALUX_ALLOWED_ADMIN_EMAIL_DOMAINS`, `DALUX_LICENSE_PRECHECK`, `DALUX_AUDIT_LOG`, `DALUX_ALLOW_CUSTOM_BASE_URL`, `DALUX_EXPORT_DELIVERY`), so tenants in one process can have different settings. Under a policy a loopback `baseUrl` (a local mock) is refused unless the host passes `allowLoopbackBaseUrl: true` or `allowCustomBaseUrl: true`. An export then needs `exportDelivery`, and only the export limits and work directory (`DALUX_EXPORT_DIR`, `DALUX_EXPORT_MAX_*`, ...) are read. Each call runs in a scope of its own, so a call made from inside another instance's call never inherits its policy, sink or redactor, and every audit record is redacted as a whole with the instance's own key before the sink sees it. Without `policy` the instance uses the environment, like the MCP server. The limits (timeouts, retries, export caps) are still read from the environment and apply to every gateway in the process. Per-user and per-tenant authorization is the host's job.
- **Acting for the person (`actAs`).** Pass `{ actAs: { email } }` (the person's verified email, as in the shared template's `src/act-as.ts`) in the call context of `callTool` or `openFile`. The Dalux Build API has one identity, the key, and no way to act as a user, so the server holds the call to the person with the users Dalux lists on each project (`GET /1.2/projects/{projectId}/users`): with `policy.actAsProjects: 'own'` (default) a call on a project, by id, number, name or `pageLink`, goes only to a project where an `end_user` has that email (trimmed, case-insensitive, no aliases; an `api_identity` never counts), `list_projects` lists only those (`filteredByActAs`, `unreadableProjects`), and a number or name is resolved among them only; `'all'` reaches every project the key sees. `allowedProjectIds` applies on top. `me` in `responsibleUserId`/`createdByUserId` (`task_overview`, `form_overview`, `list_tasks`, `list_forms`) is the person's own user id on the project, and answers on one project carry `actingUser.userId`. A new project gets the person as `adminEmail` when none is named. Nothing of the lookup outlives the call, and the email is written to no result, audit record or text of ours. A malformed `actAs` refuses the call (`actAsRefused: 'invalid'`). Changes still reach Dalux as the API identity. Each user list read is one request (a list of projects: one per listed project, four at a time).
- **File links.** `get_file_link` lets a person get a file without the bytes passing through the conversation. The Dalux Build API has no link a person can open (a file's `downloadLink` needs the API key), so the host gives its own. Pass `fileLinks` to `createDaluxGateway`: after Dalux has confirmed the file (Box Pro, it exists, not deleted) the hook receives `{ projectId, fileAreaId, fileId, fileRevisionId }` (ids only) and returns `{ url, expiresAt }` (https); the tool result is that link with the file's name, size and revision. When the link is opened, the host calls `gateway.openFile({ projectId, fileAreaId, fileId, fileRevisionId }, context)`, which is checked and audited as a call of `get_file_link` (the tool must be enabled; `allowedProjectIds` applies; `projectId` must be the internal id), reads the metadata again (a file deleted since is refused) and returns `{ ok: true, body, fileName, contentType, sizeBytes? }` or `{ ok: false, result }` (an error result as from `callTool`). `body` is a `ReadableStream` of the bytes as Dalux sends them: the file is never buffered whole (only a few bytes are held back between chunks) and there is no size cap. The request timeout covers the headers; after that each chunk must arrive within the same time. The concurrency slot is released once the headers are in. The stream fails with a fixed text when Dalux stops sending, and, as for every other result, before any of it is passed on when the whole API key (in any of its forms, as Latin-1 or UTF-8 bytes) appears in the file, also when the key is split across chunks. A file that only shares some bytes with the key is the file's data and is passed on as it came. `fileName` has no path or control characters. Without a hook `get_file_link` is refused; the standalone server never offers links.
- **Exports.** `export_quality_plans` needs a delivery. Pass `exportDelivery` to `createDaluxGateway`: the hook receives `{ path, fileName, sizeBytes, contentType }` and owns the file from then on (move, upload or delete it), and whatever it returns (for example `{ delivery: 'host', url }`) is merged into the tool result. If the hook throws, the archive is deleted. Without a hook the tool is refused, unless `DALUX_EXPORT_DELIVERY=file` keeps archives in `DALUX_EXPORT_DIR` and returns the path. The export limits (`DALUX_EXPORT_*`) are process-wide: `DALUX_EXPORT_MAX_CONCURRENT` export slots and the stored-archive caps are shared by every gateway instance in the process, so one tenant's exports can make another's wait or be refused.
- **Answers in a fixed form.** `project_changes_since` and `handover_readiness` declare their answer as `outputSchema` (JSON Schema, object root) in `daluxGatewayTools` and `daluxToolCatalog`, and on the MCP server, which also returns their data as `structuredContent`; an answer that does not fit is passed on as text only, never refused. Their catalog entries have `withoutPeople: true`: the answer has no user id, name or email of ours (responsible users are given as their company, and `actingUser` is not added), so a host can give them to a role that sees companies, not people. Subjects and plan names are Dalux's own text.
- **Result format.** A successful `callTool` result has `structuredContent` and one text block: a short summary, a blank line, and the same data as compact JSON, as the MCP specification recommends (many clients read only the text). The JSON is built from the redacted result, so it holds exactly `structuredContent`. An error result has its text; `refused` when the call was refused for a reason a host can read (`project_not_allowed`, `project_not_found`, `not_a_project_user` with `unreadableProjects`, `membership_unreadable`, `license`, `admin_not_a_user`; `DALUX_REFUSAL_REASONS`) or `actAsRefused` (`invalid`); and, when the upstream API answered with an HTTP error (or a redirect, which is refused), `failure: { httpStatus, requestId?, errorCode? }`: the status, one of Dalux's documented error codes (`E40001`-`E40005`, `E40101`, `E40301`, `E40401`, `E40402`, `E50001`) when it gave one, and the vendor's request id from a response header (`REQUEST_ID_HEADERS` in `src/errors.ts`) only when it is a hex id of 8 to 64 characters (one run of hex digits, or groups of four or more joined by single hyphens, as in a UUID) and does not hold the shape of a personal number. A host can count failures from it without reading their text. Never the response body or the vendor's message.
- **Tool catalog.** `daluxToolCatalog` is a frozen list of every tool: `name` (without the `dalux_` prefix), `title`, `description`, `riskLevel` (`read` or `write`), `enabledByDefault`, `inputSchema` (JSON Schema), `broad` (true when a tool can read more than its name says; false for every Dalux tool) and `upstream`, the Dalux API requests the tool may make (`access`, `method` and versioned path template, including the Box Pro pre-check). It is generated from the same tool table as the MCP server, so it cannot drift from the registered tools. `daluxGatewayTools` holds the same definitions without `upstream` and `broad`; `gateway.tools` lists those enabled on the instance. Most `upstream` paths are templates relative to the API base URL; an entry whose path is a single `{field}` (for example `{fileDownload}`) stands for a link Dalux returns in that response field, which the server follows only on the API origin (it lies outside the API base path).

## Development

```bash
npm run dev          # stdio transport
npm run dev:http     # HTTP transport on 127.0.0.1:3000
npm run typecheck
npm test
DALUX_API_KEY=<key> DALUX_BASE_URL=<base url> npm run smoke:live   # read-only check against a real tenant
```

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.
- **Earlier versions:** versions released before 0.5.0 were licensed under Apache-2.0 and remain so.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them. See also [NOTICE](NOTICE).
