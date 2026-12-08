# Changelog

## Unreleased

- The package is not on npm: README and server.json no longer offer `npx`; install from the tarball on the GitHub
  release. `release.yml` attaches the tarball to a release for the tag and skips npm and the MCP Registry until the
  repository variable `NPM_PUBLISH` is `true`.

## 0.11.0

- **Export without storage** (#68): a host that passes `exportLinks` to
  `createDaluxGateway` can offer `export_quality_plans` without any file on
  disk. The tool call checks the project and the filters and returns the
  host's short-lived link, made from the export's parameters only
  (`{ export: 'quality_plans', projectId, kind, plans?, since?,
  includePhotos }`); no archive is built. When the link is opened, the host
  calls the new `gateway.openExport(request, context)`, checked and audited
  as a call of `export_quality_plans` (tool enabled, `allowedProjectIds`,
  `actAs`). It reads the lists, builds the index and returns the ZIP archive
  as a `ReadableStream` that is built while it is read: the photos are
  downloaded one at a time and written into the archive as they arrive, with
  backpressure from the reader, then the index and CSV files, then the
  central directory. Each entry is complete before its header is written, so
  no data descriptors are needed and no ZIP library is added. Nothing is
  written to disk; memory is the lists, the index and one file.
- The same limits apply as to an archive on disk (files, size per file and in
  all, time), and the same key handling: the index and CSV files are redacted,
  a photo that holds the key is left out, and every byte of the stream is
  checked for the whole key before it is passed on, also across entries. A
  failure after the first byte ends the stream with a fixed text, so the
  person sees a failed download rather than an archive that looks complete.
  Cancelling the stream aborts the download in flight, fetches nothing more
  and frees the export slot, also while a download waits to be retried; a
  stream still open after twice `DALUX_EXPORT_TIMEOUT_MS` is stopped, also
  when its reader is still reading slowly. The audit `finish` record is
  written when the export is opened, so the stream's outcome is not audited.
- `exportLinks` goes before `exportDelivery`. The disk-based deliveries
  (stdio, `DALUX_PUBLIC_BASE_URL` links, `exportDelivery`,
  `DALUX_EXPORT_DELIVERY=file`) are unchanged.
- A plan filter that matches no plan is refused when the link is made (only
  when every plan list could be read).

## 0.10.1

- The standalone MCP server (stdio and HTTP) now redacts its key from
  successful results too, as `./gateway` already did: the whole key, as it
  is, URL-encoded or JSON-escaped, in strings, object keys and the string
  form of numbers, is replaced by `‹redacted›` before the result is checked
  against the tool's output form and serialised. A piece of the key is
  ordinary data and passed on as it came. Text shown next to the data is
  redacted too; image data is not changed (its bytes are checked for the key
  before they are encoded, as before). A result whose text still holds the
  whole key is withheld whole.

## 0.10.0

- **Photos in the conversation** (#95): `show_attachments` shows the photos
  on one task or defect (`taskId`) or one form or checklist (`formId`, also a
  plan registration's form) as MCP `image` content, so the AI can look at
  them and the person sees them: upright from the EXIF orientation, scaled to
  `maxEdge` (default 1568 px), without metadata (a PNG is decoded and encoded
  again too, so no text, Exif or XMP chunk goes on), at most `maxImages`
  (default 5, max 10) and 4 MB per answer, and at most 24 megapixels (refused
  as too large from the header), each behind a caption with its
  `attachmentId`. Drawing snapshots of the location come too. PDFs and other
  documents are listed by name and not downloaded. Dalux Field alone is
  enough (form and task attachments do not need Box Pro).
- `show_file` shows one Box file revision when it is an image; other files are
  not downloaded, and the answer gives name and size and points to
  `get_file_link`. Reading a PDF's text is left for a later version (#97).
- Images are decoded and scaled in a worker thread, one at a time per
  process: `resourceLimits` on its heap, an absolute ceiling on the process's
  resident memory (the memory when the queue was last empty plus 640 MB; new
  images refused above it, a running one stopped when it passes it), 10 s per
  image and the call's deadline, the next image only after the previous
  worker has exited, and at most 24 waiting. The worker is bundled into the
  package's code and started from a `data:` URL (no file of its own at run
  time, also when a host bundles the package), with Node's built-in modules
  only and an empty environment.
- Nothing is kept: each file is fetched, prepared in memory and let go; the
  whole API key in a file's bytes withholds it. Audit gets counts and sizes
  only.
- Gateway: `callTool` returns the shown blocks in a new optional field
  `shown` (text and image, in order), apart from `content`, so hosts that
  read text only are unaffected. Image data is not redacted or changed; text
  in `shown` is.
- New dependencies, pure JavaScript and bundled into the worker: `jpeg-js`
  and `pngjs`. Their license texts are in THIRD_PARTY_LICENSES.txt (NOTICE).
- Key admission also refuses a key that shares a piece with zod's own words
  in an invalid-input answer ("received undefined").

## 0.9.0

- **What has happened since a date** (#90): `project_changes_since` counts,
  for one project or every project the call may reach (the person's own with
  `actAs`, the allowlist; at most 25), the tasks opened and closed in the
  period by usage and by responsible company, the tasks open now, new
  registrations per inspection and test plan (by the creation date of the
  registration's form, each form once per plan) and the forms created per
  template. Closed means got its closed status in the period (change feed),
  and the company of a closed task is the one responsible just before it was
  closed. With one project also the tasks themselves (`limit`, default 20).
  One project's failure on a call about all of them gives
  `incomplete: [{ projectId, reason: 'unreadable' }]`, not an error.
- **Ready for handover** (#92): `handover_readiness` gives `status`
  (`ready`, `not_ready`, `unknown`) and `blockers` with counts: control points
  without a registration, with only open registrations (every registration's
  form still open), and zones without a registration, per plan and listed;
  open forms by template, oldest first; open defects, approvals and safety
  issues by usage and responsible company (safety observations and good
  practice counted apart). `unknown` when nothing blocks but a list could not
  be read to its end or a task has no known status.
- Both answer in a **fixed form** (`outputSchema` on the MCP server and in the
  gateway catalog, data as `structuredContent`) and **name no person**: no
  user id, name or email of ours, the responsible user as their company, and
  no `actingUser`. The catalog marks them `withoutPeople: true`, so a host
  that grants tools per role can give them to a role that sees companies, not
  people. Read only; nothing kept between calls; `complete: false` with
  `incomplete` (`list_too_long`, `unreadable`, `too_many_projects`,
  `membership_unreadable`) when something could not be read.
- A separate status tool for the site meeting (#91) was not added, as the
  existing overviews already cover it; its two gaps went into them instead:
  - `task_overview`: `daysOpen` on open rows, and `orderBy: 'created'` (the
    oldest task first, as opposed to the longest since its last change).
  - `form_overview`: `counts.openNow`, the forms not closed now whatever the
    period.
- Key admission also refuses a key that shares a piece of 6 characters with
  one of our texts as it stands in JSON (`"text":"Invalid input…"`), where the
  quote or separator before or after it is part of the piece.

## 0.8.1

- **Overviews for charts** (#88): an AI app can draw the course of a project
  without adding up rows itself.
  - `task_overview`: `closedAt` per task (when it got its present closed
    status, from the change feed; cleared when reopened);
    `counts.openByWorkpackageId`; `byCompany: true` adds
    `responsibleCompany` (`companyId`, `name`) per row and
    `counts.openByResponsibleCompany`, read from the project's users and
    companies (two more lists, only when asked); `trend: 'week' | 'month'`
    adds `trend[]` with `period` (`2026-W47`, `2026-11`), `from`, `until`,
    `opened`, `closed` and `openAtEnd`, over the tasks that match the filters
    other than state and period. since/until set the periods (whole weeks
    from Monday, or months, in `timeZone`, default UTC); without since the
    last 8 weeks or 6 months, at most 26 periods.
  - `form_overview`: `trend: 'week' | 'month'` adds `trend[]` with `forms`
    and `byTemplate` per period.
- The corpus of our own texts (`src/fixed-corpus.generated.ts`) also holds the
  property names of object literals, since they become field names in
  answers (`httpStatus`).

## 0.8.0

- **Act for the person (`actAs`)** (#60), as in the shared server template
  (`src/act-as.ts`): `callTool(name, input, { caller, requestId, actAs: { email } })`.
  The Dalux Build API has one identity, the key, and no way to act as a user,
  so the server holds the call to the person with what the API gives: the
  users of each project, with email and `userType`.
  - With `policy.actAsProjects: 'own'` (the default when `actAs` is given),
    every call on a project, named by id, number or name or reached by a
    `pageLink`, goes only to a project where an `end_user` has the person's
    email (trimmed, case-insensitive, no aliases; an `api_identity` with the
    same email does not count). `list_projects` lists only those projects
    (`filteredByActAs`, `unreadableProjects`, no totals). A number or name is
    resolved among them only, also when a project they are not on has the
    same name or number. A `pageLink` into another project than the one named
    is refused. `allowedProjectIds` applies on top.
    `actAsProjects: 'all'` reaches every project the key sees.
  - "Me": `responsibleUserId` and `createdByUserId` take `me` in
    `task_overview`, `form_overview` and the new `createdByUserId` filter of
    `list_tasks` and `list_forms`; answers on one project add
    `actingUser.userId`.
  - A new project (`change_project`, `action: create`) gets the person as its
    `adminEmail` when none is named; the domain allowlist applies to it.
  - The membership is read inside the call and kept for nothing after it. The
    email is only compared with Dalux's user lists; it is never written to a
    result, an audit record or a text of ours. A malformed `actAs` refuses
    the call (`actAsRefused: 'invalid'`); it is never dropped.
  - Changes still reach Dalux as the API identity.
- **Refusals a host can read**: an error result has `refused` with one of
  `project_not_allowed`, `project_not_found`, `not_a_project_user`
  (with `unreadableProjects`), `membership_unreadable`, `license` (the Box Pro
  pre-check or Dalux's `E40301`) and `admin_not_a_user` (Dalux refused a new
  project's `adminEmail`, `E40002`).
- **Dalux's error code on `failure`**: `failure.errorCode` is one of the
  documented codes (E40001-E40005, E40101, E40301, E40401, E40402, E50001)
  when Dalux gave one; never any other text from the answer.
- Period filters of the overviews (`task_overview`, `form_overview`): a
  date that does not exist (2026-02-30) is refused instead of moved, and a
  date (YYYY-MM-DD) is counted in `timeZone` (IANA, default UTC), so
  "November" can be a Danish November (`Europe/Copenhagen`).
- Download redirects: one pinned dispatcher per client, reused, instead of a
  new one per hop. `fetchImpl` is documented: it must honour `dispatcher`,
  or the redirect hop off the API origin is not pinned.
- New dependency-free modules `src/act-as.ts`, `src/dalux/act-for.ts`,
  `src/dalux/membership.ts`, `src/dalux/refusal.ts`.
## 0.7.0

- New read tool `dalux_task_overview`: every task, defect, approval, safety
  issue, safety observation and good practice on a project with its current
  status, open or closed, responsible user, assigned role, work package, type,
  location and last change, and counts by status, usage, type and open per
  responsible user. The Dalux Build API gives status and responsible user only
  in the change feed (`/2.3/.../tasks/changes`), not on the task, so the tool
  reads the task list and the feed and keeps the latest value per task.
  Filters: `state` (default `open`), `usage`, `typeId` (sent to Dalux),
  `responsibleUserId`, `createdByUserId`, `workpackageId`, and a period
  (`since`/`until` on the last change or, with `periodOf: created`, the
  creation date; `until` is exclusive). Open tasks first, longest waiting on
  top; closed tasks last, newest on top; `limit` rows (default 100, max 500),
  the counts always cover every task read. The note says when the change
  feed has more than 25 pages: it is read from its start, so the latest
  changes are then missing and a status can be out of date.
- New read tool `dalux_quality_overview`: per inspection and test plan its
  work package, number of control points, Dalux's planned, ongoing and
  completed counts summed over the control points, and its registrations by
  status, with totals.
- New read tool `dalux_form_overview`: forms and checklists counted by status
  and by template, newest first, with filters for `since`, `until`, `template`,
  `status`, `createdByUserId` and `workpackageId`.
- All three answer in a fixed form (`counts`, rows, `complete`, `truncated`,
  `note`), read at most 25 pages per list and keep nothing between calls.
## 0.6.3

- Download redirects: a redirect off the API origin is followed only when
  every address its host name resolves to is public (new client option
  `resolveHost`, default the system resolver). A name that cannot be resolved
  is refused. A redirect that carries the API key is refused before its host
  name is looked up. The connection of that hop is pinned: it goes through an
  undici `Agent` whose connect-time lookup checks every address again and
  connects only to the answer it checked, so a name that turns private
  between the check and the connection is refused (new dependency `undici`).
  More non-public ranges are refused (IPv4-compatible, NAT64, 6to4, Teredo and
  site-local IPv6 addresses, 192.0.0.0/24, the documentation ranges and
  198.18.0.0/15), and IPv6 addresses are compared in their short form.
- Loopback base URL: an embedded instance under a host's policy refuses a
  loopback `baseUrl` (a local mock) unless the host passes
  `allowLoopbackBaseUrl: true` or `allowCustomBaseUrl: true`. The standalone
  server and a gateway without a policy still allow it.
- A refused API key (HTTP 401, with or without `E40101`) says that the key
  may be wrong, removed, or past the validity period it was given in Dalux,
  and where a new key is added. The Dalux Build API has no way to read when a
  key ends.
- `dalux_upload_file`: `contentBase64` must be base64 (standard or URL-safe)
  and at most 100 MB decoded, so no character is dropped silently from the
  file.
## 0.6.2

- Redaction of answers: only whole secrets and their encoded forms (as they
  are, URL-encoded, JSON-escaped) are removed from what goes back to the
  caller: results, their data, error texts, downloaded, streamed and exported
  files, a file's name, type and size, and the ids handed to the `fileLinks`
  hook. Dalux's data is otherwise passed on as it came, and a result is
  withheld, a stream stopped or a file left out only when it still holds a
  whole secret. Pieces of a secret are redacted only in audit records, log
  lines and construction errors (`SecretRedactor.forRecords`).
- `SecretRedactor.byteScanner` and `matchesBytes` look for whole secrets
  only; the stream holds back the longest whole form less one byte between
  chunks, so a key split across chunks is still seen before any of it is
  passed on.
- `SecretRedactor.addDerived`: a value derived from a secret and something
  that is not secret (base64 of `id:secret`, say) is matched whole only.
- When one secret contains another, the longer one is replaced first.
- New `test/gateway-whole-secret.test.ts`.

## 0.6.1

- No stored answers: nothing Dalux returns is kept between tool calls. The
  project modules for the Box Pro pre-check (previously cached for 5 minutes)
  and the project list used to resolve a project number or name (previously
  cached for 60 seconds) are now read fresh on every call, so a license
  change or a renamed project shows up on the next call.
  `rememberProjectModules`, `forgetProjectList` and the cache constants are
  gone, and `resolveProjectRef` no longer takes a `now` option.
- CI: every `actions/checkout` step runs with `persist-credentials: false`.

## 0.6.0

- New read tool `dalux_get_file_link` and gateway method `openFile` (#62): a
  short-lived link, given by an embedding host through the new `fileLinks`
  hook, that streams a file revision to the person when it is opened, so a
  large drawing or model never passes through the conversation and the host
  stores nothing. The Dalux Build API has no link a person can open itself.
  `openFile` is checked and audited as `get_file_link`, reads the file's
  metadata again, and streams without buffering the whole file or a size
  cap; the request timeout covers the headers and then each chunk, the
  concurrency slot is released once the headers are in, and the stream is
  stopped before any 6-character piece of the API key would be passed on,
  also one split across chunks (`SecretRedactor.byteScanner`).
  Every other value on the way out is checked too: the ids handed to the
  `fileLinks` hook (a match refuses the link before the hook is asked), and
  the download name, type and size given with the stream (a name that
  matches is replaced by the fixed `dalux-file`).
  The stream's own errors are sealed like every other error that leaves the
  gateway (`sealedError`): a fixed text, no cause, no frames in the stack. Without a hook the tool is refused.
- `DaluxClient.openStream` streams a binary response; downloads share the
  redirect handling with it.

## 0.5.1

- Licensor and copyright holder corrected to Borgels Services ApS in `LICENSE`,
  `NOTICE` and `CONTRIBUTING.md`. The license is unchanged (FSL-1.1-ALv2).

## 0.5.0

- License changed from Apache-2.0 to the Functional Source License, Version 1.1,
  ALv2 Future License (FSL-1.1-ALv2). You may read, run, modify and use the code
  internally and contribute changes; offering it as a competing commercial
  product or service is not allowed. Each version becomes Apache-2.0 two years
  after its release. Versions released before 0.5.0 remain under Apache-2.0
  (see `NOTICE`).

## 0.4.0

- Gateway error results carry failure metadata: when the upstream API
  answered with an HTTP error (or a redirect, which is refused), the result has `failure: { httpStatus,
  requestId? }`, so a host can count failures by status without reading
  their text. `requestId` is the vendor's own id from a response header
  (`REQUEST_ID_HEADERS`, the vendor's documented header first), kept only
  when it is a hex id of 8 to 64 characters (one run of hex digits,
  or groups of four or more joined by single hyphens, as in a UUID) and does not hold the
  shape of a personal number. It is checked again after redaction, so an id
  that shared a piece with the key is dropped. Never the body, the vendor's
  error code or message. The shared helpers are in `src/errors.ts`
  (`vendorRequestId`, `requestIdFrom`, `failureMetadata`).
- An error of ours that wraps one of Dalux's as its cause (the export's
  "Could not read the quality plans") keeps that error's metadata. When
  reading an error body fails (a timeout or a dropped connection), the error
  is now the status Dalux answered with, not a transport error, so it keeps
  its status and request id.

## 0.3.1

- Gateway results: the data is now in the text block too. A successful
  `callTool` result has one text block with the summary, a blank line and
  then `structuredContent` as compact JSON (`summary\n\n{...}`), as the MCP
  specification recommends for tools that return structured content. Before,
  the text held only the summary, so a client that reads only the text (as
  Claude does) got no data. The JSON is built from the final, redacted copy,
  so it is exactly `structuredContent`, and the sink check covers it. Error
  results and `structuredContent` are unchanged.
- A download redirect is followed only after its complete target URL
  passes the key check (plain and decoded); one that carries the key is
  refused with a fixed error and never fetched. Links Dalux returns
  (`self`, `nextPage`) get the same check before they are followed.
- A `projectId` Dalux returns replaces the host's reference only in its
  fixed numeric shape; anything else is not taken as a project. The Box
  licence error no longer names the project.
- The whole finalisation of a result runs inside the error boundary: a
  throw there ends in the fixed withheld result. The README states the
  scope: the host is trusted; vendor values and anything persisted are in
  scope.
- The export archive is built in memory and written to disk only after
  the sink check on its complete bytes; no partial file exists. A gateway
  refuses a key that shares a piece with the paths it can create (the
  audit log without a host policy and the export directory). Project
  reference errors name the number of candidates and their numeric
  `projectId` values, never a project's number or name.
- Export: the finished archive's complete bytes (the zip format's own
  records included) are checked before the move or delivery, and the
  export directory and its subdirectory are checked before anything is
  created; either refuses the export with a fixed error.
- Delivery: the final destination of a file delivery is checked after a
  name collision, just before the move, and the whole archive object a
  host's hook receives (size included) is checked before the hook is
  called; either refuses the export with a fixed error. Errors about a
  link or the base URL no longer name the host, origin or base path.
- Errors leave in final form: every error a gateway throws is a fresh
  error with no `cause`, a `stack` of just `name: message` (no frames,
  paths or function names), and name, message and stack masked against the
  secret; the sink check runs on the finished object, its non-enumerable
  fields included.
- Every element of a failure list (`failures`, `failure`, `errors`,
  `error`, `warnings`), at any depth and whatever its fields, becomes
  `{ status?, message }` with our own text; a failure context such as
  `metadata` or `amount` holds through wrappers such as `data`.
- Network, timeout and redirect errors name the method only, not the
  configured address.
- An export whose local file path (`DALUX_EXPORT_DIR` and the archive's
  name) holds a piece of the key is refused with a fixed error before
  anything is written or handed to the host's hook.
- The sink check: every output of a gateway (the tool list, results, audit records and stderr lines, export entry paths, archive names and finished files, construction errors) is checked in its
  final form, and one that holds a piece of 6 characters of the key is
  replaced by a fixed fallback (`src/fallbacks.ts`): a withheld result, a
  fixed audit record or line, or the fixed refusal. A key that shares a
  piece with a fallback or with the tool list is refused at creation.
- Key admission: printable ASCII (0x21-0x7E) of at least 16 characters,
  checked before anything is built from the key; the corpus of our own
  string literals stays as a cheap first filter.
- A text in a failure list of a successful answer (`failures`, `errors`,
  `warnings` and the like) is replaced by our own text, like a failure
  object.
- The threat model's guarantees apply to the gateway (`./gateway`); the
  standalone MCP server keeps best-effort redaction. The MCP server now runs
  each call in a scope with its redactor, and every audit record (finish and
  policy refusals included) and every audit failure written to stderr is
  redacted with the same redactor, through the shared `redactDeep`.
- The redaction marker is `‹redacted›` (non-ASCII brackets).
- Key admission: a gateway refuses a key shorter than 16 characters, or one
  that shares a 6-character piece with any of this server's own texts
  (`src/fixed-corpus.generated.ts`, kept up to date by a test), with a fixed
  text that never repeats it.
- Every string leaving the gateway passes the instance's redactor as the
  last step: results, construction errors, whole stderr lines, and whole
  archive entry paths and archive names after concatenation (a photo whose
  path matches is left out; the archive name falls back to a fixed name).
- A failure reported inside a successful body (a `status` of 400 or more,
  an `error` field, or a message in `failures`, `errors`, `metadata` and the
  like) keeps only its status and our own text.
- Exports: the CSV files are built from data redacted as data (before CSV
  escaping); a plan, registration or project id that holds a piece of the key
  is replaced by a number of our own in file and folder names.
- An error body that cannot be read is dropped (the error is the status); a
  network error names a system error code only from a fixed list.

- Threat model in the README: what is guaranteed about the key (never
  persisted or shared; no vendor text in errors; results only to the key's
  tenant) and the residual risk (Dalux echoing the key back in data,
  transformed).
- Numbers and booleans whose string form matches the key, or a piece of it,
  become the string `"‹redacted›"`, so JSON stays valid. The gateway redacts
  a result first and copies it as JSON afterwards, so a deep result cannot
  exhaust the stack.
- `download_file` refuses, with a fixed text, a file whose bytes contain the
  key or a piece of it, checked before base64 encoding.
- `export_quality_plans` redacts the archive's index and CSV files before
  they are written, leaves out photos whose bytes contain the key, and builds
  the archive's file names from ids only (never a project's number or name,
  never a shortened id).
- An error thrown while reading a successful body becomes a fixed text.

- `./gateway`: every result is redacted, best-effort, with the instance's key,
  the text and the structured data, object keys included. Strings nested deeper than 64
  levels are left out instead of passed on unredacted.
- A failure kept inside a result that is otherwise returned (`get_project`
  metadata, the failures of a quality-plan export) is the HTTP status or this
  server's own message, never Dalux's own error text, which can quote part of
  the key.
- No Dalux text in errors. `DaluxHttpError` keeps the status, an error code
  only when it is one of Dalux's documented codes (with our hint), and a
  parsed Retry-After; Dalux's message, developer hint, field errors and body
  are no longer quoted, and `payload` is gone (`condition` tells "no task
  changes"). An error body over 64 KB is discarded whole. Redirect errors no
  longer quote the `Location`, link and upload errors no longer quote Dalux's
  answer, and network errors name only a system error code. Audit records
  carry only documented codes. Configuration errors no longer quote the
  rejected value.
- The redactor also removes the JSON-escaped form of a key and any piece of
  it of 6 characters or more. Values at any depth beyond the limit are
  replaced, strings included.
- Project references that match several projects still name the candidates
  from the project list (Dalux data, redacted like any result).

- `./gateway`: `createDaluxGateway` takes `policy` (`enableWrites`,
  `disabledTools`, `allowedProjectIds`, `allowProjectCreate`,
  `allowedAdminEmailDomains`, `licensePrecheck`, `audit` sink). An instance
  with a host policy reads no policy or audit variable from the environment,
  so tenants in one process can have different settings. An unknown disabled
  tool, an empty allowlist or a malformed value throws when the instance is
  created. Without `policy` nothing changes. Under a host policy the
  refusals name the host's setting, not an environment variable.
- `./gateway`: every gateway call runs in a call scope of its own (policy or
  environment, sink, redactor), so a call made from inside another
  instance's call (from its audit sink, its fetch or its export hook) never
  inherits that instance's policy, sink or redactor.
- Audit records are redacted as a whole with the instance's redactor before
  they reach the sink or the log file: tool name, input field names, caller,
  request id and reason, refusals included. Text is redacted before it is
  cut short, so no part of a key survives a cut.
- `createDaluxGateway` refuses an `apiKey` shorter than 8 characters, the
  shortest secret the redactor protects.
- `export_quality_plans` reads only the export limits and work directory
  (`getExportLimits`), never the delivery settings (`DALUX_EXPORT_DELIVERY`,
  `DALUX_PUBLIC_BASE_URL`, `DALUX_EXPORT_TTL_MINUTES`,
  `DALUX_EXPORT_ONE_TIME`): delivery is the target's (the host's hook or the
  transport's). Under a host policy without `exportDelivery` the refusal
  names the host.
- `daluxToolCatalog` entries carry `broad`, the mark the server family's
  gateway catalogs use for a tool that can read more than its name says.
  It is false for every Dalux tool: each reads only the requests listed in
  its `upstream`. Hosts that grant tools per role read the mark from the
  catalog instead of setting it by hand.
- New read tool `dalux_export_quality_plans`: exports the inspection and
  test plans of a project (optionally filtered by kind, plan and change
  date) as one ZIP archive with `index.json` (plans, control points,
  registrations with every answered field, status, author, location,
  coverage counts and a list of partial failures), `index.csv`,
  `registrations.csv` and the registration photos and attachments under
  `photos/<planCode>/<registrationId>-<n>.<ext>` (extensions from an
  allowlist, otherwise `.bin`). Downloads run through the client's
  concurrency limit and are capped per file, in bytes in flight, in
  number, in total archive size (index included) and in time, listing
  included (`DALUX_EXPORT_*`). Archives held on disk are capped by
  `DALUX_EXPORT_MAX_STORED_BYTES` and `DALUX_EXPORT_MAX_STORED_ENTRIES`,
  and an export is refused when they or the free disk space run out. With
  `DALUX_PUBLIC_BASE_URL` (an origin) set, the HTTP transport serves the
  archive at `GET /downloads/<token>/<file>.zip` (random 32-byte capability
  token, no bearer token, `DALUX_EXPORT_TTL_MINUTES` lifetime, optional
  one-time links, deleted on expiry) and the tool returns that link. stdio
  returns a local path; HTTP without a public URL and gateways without an
  `exportDelivery` hook refuse the tool unless `DALUX_EXPORT_DELIVERY=file`
  is set. Each process works in its own subdirectory of
  `DALUX_EXPORT_DIR`, which must not be a symlink, must belong to the
  server user and must not be group- or world-writable. Audit finish
  records of the export carry counts and the archive size; download tokens
  are never logged.
- Internal project ids made of one uppercase letter and at least 15
  digits are recognised like numeric ids and used without a project list
  lookup. Project numbers such as `S2024` or `S-1234` are still resolved.
- Audit records may carry a `details` object with tool-supplied figures.

- MCP tool calls return every error as a tool error redacted with the
  instance's own redactor, including errors a handler throws without going
  through the Dalux client.
- Read tools that take `projectId` also accept the project number or the
  exact project name and resolve it to the internal project id through the
  project list (cached for 60 seconds per client instance); results then
  carry `resolvedProject`. Ids of 12 or more digits and ids in
  `DALUX_ALLOWED_PROJECT_IDS` are used unchanged without an extra request.
  Ids, numbers and names are matched together; an unknown or ambiguous
  reference returns an error listing up to five candidate projects (none
  while `dalux_list_projects` is disabled; similar-project hints need three
  characters). With `DALUX_ALLOWED_PROJECT_IDS` set, only allowed projects
  are considered. Write tools accept only an exact id and refuse a number
  or name with the `projectId` it matches. When the project list is longer
  than one lookup reads, numbers and names are not resolved (reads pass the
  value through, writes are refused). Audit records carry the resolved id;
  a `projectId` that is not an exact id is logged as `projectIdSha256`, and
  failed resolutions are logged with a fixed message. The tool catalog
  lists `GET /5.1/projects` for these tools.
- Behaviour change for embedders: `createDaluxGateway` in `./gateway`
  requires `apiKey` and `baseUrl` and no longer falls back to
  `DALUX_API_KEY`, `DALUX_BASE_URL` or the default base URL; a missing
  value throws when the gateway is created. The stdio and HTTP transports
  still read the environment.
- Secret redaction is per client instance instead of a process-wide
  registry, so gateways for different API identities in one process never
  share or retain each other's keys. Error text, tool results and audit
  records of an instance are redacted with its own key.
- `./gateway` exports `daluxToolCatalog`, a frozen, typed catalog of every
  tool with its schema, risk level and the Dalux API requests it may make,
  generated from the shared tool table, and the `DaluxGateway` type.
- Published to npm and the MCP Registry from tagged releases.
- HTTP transport: `DALUX_TRUST_FORWARDED_USER=true` records the `X-MCP-User`
  header from an identity-aware gateway as `caller` in the audit log, as
  `./gateway` `callTool(..., { caller })` does. The header is only honoured
  on requests with a valid `MCP_HTTP_TOKEN`, and the server refuses to
  start with the flag set and no token. A repeated header or an invalid
  value (comma, control or non-ASCII characters, over 320 characters) is
  rejected with `400`. Without the flag the header is ignored.

## 0.3.0

- New read-only tool `dalux_list_property_mappings`: file property mappings
  and allowed values for a folder or file (Box), and project and company
  catalog metadata mappings and values. Enabled by default, also in the
  `./gateway` export.
- `includeProperties` on `dalux_list_files` and on version set file lists.
- `dalux_get_project` adds a `license` summary of the project modules
  (`{ box, field, restrictions }`), unless Dalux returns a `license` field.
- Box tools fail fast when the project modules show a Box tier other than
  Pro (or a module list without Box), which the Box endpoints require (observed: `403 E40301`). The module
  lookup costs one request per project, cached for 5 minutes; failed
  lookups never block a call. `DALUX_LICENSE_PRECHECK=false` turns it off.
- `DALUX_ALLOWED_PROJECT_IDS` does not restrict the account-wide scopes of
  `dalux_list_property_mappings` (`scope=companyCatalog`, or `scope=project`
  without `projectId`). An invalid `DALUX_LICENSE_PRECHECK` value stops the
  server at startup.
- `dalux_get_task_changes` returns an empty result instead of an error when
  Dalux answers `404 "No task changes on project"`.
- The `E40301` hint names the project license and Box Pro.
- Audit targets include `includeProperties` and a hash of `key`.

## 0.2.0

### Upgrade notes

- The HTTP transport refuses to start on a non-loopback address, or with
  `MCP_ALLOW_ANY_ORIGIN=true`, unless `MCP_HTTP_TOKEN` is set to at least 32
  printable ASCII characters. `MCP_HTTP_ALLOW_UNAUTHENTICATED=true` is an
  explicit escape hatch for isolated networks.
- Invalid configuration (`PORT`, `MCP_*` and `DALUX_*` numbers, `MCP_*`
  booleans, the base URL, tool names in `DALUX_DISABLED_TOOLS`) stops the
  server at startup. `DALUX_*` switches still require the exact value `true`.
- Tokens shorter than 32 printable ASCII characters are rejected, also on
  loopback. The Docker image now needs `MCP_HTTP_TOKEN` to start.
- Node.js 22 or later is required (the image uses Node 24).
- `DALUX_BASE_URL` must be `https` on a `*.dalux.com` host unless
  `DALUX_ALLOW_CUSTOM_BASE_URL=true`. Use the customer-specific URL shown in
  Dalux.
- Download limits are lower: 10 MB per call by default, server ceiling
  `DALUX_MAX_DOWNLOAD_BYTES` (default 25 MB, maximum 100 MB).
- Tool inputs are strict: unknown arguments are rejected.
- Audit log records changed: `targetHash` is replaced by `target` with ids in
  clear text; new fields `caller`, `durationMs`, `httpStatus`, `errorCode`.
  Write tools fail closed if the audit log cannot be written.
- The Docker image binds `0.0.0.0` by default and has a health check on
  `/healthz`.

### Security

- HTTP: fail-closed authentication, failed-authentication limiting (valid
  tokens are never throttled), Host checks on loopback binds, 400/413 handling,
  `WWW-Authenticate`, `/healthz`, graceful shutdown.
- Dalux client: the API key is never sent across origins (no automatic
  redirects), error bodies are capped and redacted, query strings are kept
  out of error messages, downloads are capped while streaming.
- Write tools are annotated as destructive; optional allowlists for projects
  and admin e-mail domains; content returned from Dalux is marked as
  untrusted data.

### Changes

- Errors follow Dalux's documented error model with hints per error code.
- GET requests are retried on 429/502/503/504 and connection failures,
  honouring `Retry-After`; concurrency is limited per process
  (`DALUX_MAX_CONCURRENCY`).
- Upload parts send `Content-Range` and `Content-Disposition`.
- One tool table for the MCP server and the `./gateway` export; gateway
  input is validated with the same schemas; `callTool` accepts an optional
  caller context for the audit log.
- Write bodies follow the Build API 4.15 schemas; empty writes are refused.
- `DALUX_DISABLED_TOOLS` hides tools; list results include
  `totalItems`/`totalRemainingItems`; results are compact JSON.
- Caller-supplied ids and pagination links are validated before use.
- `User-Agent: mcp-server-dalux/<version>`.
- Dependencies updated; CI-gated image publishing with SBOM and provenance;
  SHA-pinned actions.

## 0.1.1

- Pagination follows the `links: [{ rel, href }]` array the Build API
  actually answers (seen live on `GET /5.1/projects`, 2026-09-23), not only
  the `link { self, nextPage }` object. Before, every list stopped after its
  first page and never reported a continuation link.
- `smoke:live` reads list items from `data`, as the API wraps them.

## 0.1.0

Initial release.

- 22 tools against the Dalux Build API (Field + Box modules): projects, users,
  tasks/safety issues (incl. incremental change feed), forms, inspection/test
  plans, work packages, file areas/folders/files, version sets, file download,
  companies, and capability discovery.
- Write tools (`dalux_upload_file`, `dalux_change_company`,
  `dalux_change_project`) gated behind `DALUX_ENABLE_WRITES=true`.
- Opaque-link pagination with incremental-stream detection (`nextPage == self`),
  resumable via `pageLink`.
- Stateless streamable HTTP transport + stdio transport; JSONL audit log;
  secret redaction in errors; same-origin guard on pagination links.
