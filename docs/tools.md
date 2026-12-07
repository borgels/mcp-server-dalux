# Tools

Every tool, what it reads or changes, and how the server talks to the Dalux Build API. For setup see [usage.md](usage.md); for settings see [configuration.md](configuration.md).

## All tools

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
| `dalux_export_quality_plans` | All inspection and test plans of a project with control points, registrations (answered fields, status, author, location) and their photos, as one ZIP archive. Returns a short-lived download link or a local path, not the content. With an embedding host's export links, the call only returns the link, and the archive is built from Dalux as a stream when the link is opened, with nothing stored. See [Exports](configuration.md#exports). |
| `dalux_list_work_packages` | Work packages. |
| `dalux_list_file_areas`, `dalux_list_folders`, `dalux_list_files`, `dalux_list_version_sets` | Box structure and file metadata (`includeProperties` adds file properties to file lists). |
| `dalux_download_file` | Content of one file revision (size-capped). |
| `dalux_get_file_link` | A short-lived link, given by an embedding host, that streams a file revision to the person (no size cap). Only with `./gateway` and a `fileLinks` hook ([embedding.md](embedding.md)). |
| `dalux_show_attachments` | The photos and attachments on one task or defect (`taskId`) or one form or checklist (`formId`, also a plan registration's form), shown in the conversation: photos as MCP `image` content (JPEG/PNG, upright, scaled to `maxEdge`, default 1568 px, without metadata; up to `maxImages`, default 5, max 10), and the location's drawing snapshots. PDFs and other documents are listed by name, to be opened in Dalux. Lists every attachment and why one is not shown. Dalux Field only (no Box Pro). See [Photos and files in the conversation](#photos-and-files-in-the-conversation). |
| `dalux_show_file` | One Box file revision shown in the conversation when it is an image (`image` content). Other files are not downloaded: the answer gives name and size and points to `dalux_get_file_link`. |
| `dalux_list_companies` | Companies on a project or in the company catalog. |
| `dalux_list_property_mappings` | Property and metadata fields with their allowed values: file properties for a folder or file (Box), project metadata (for new projects or one project), company catalog metadata. |
| `dalux_upload_file` *(write)* | Upload a new file or a new revision. |
| `dalux_change_company` *(write)* | Create or update a project or catalog company. |
| `dalux_change_project` *(write)* | Create or update a project. |

## Project references

Dalux addresses projects by an internal `projectId` (a long numeric id from `dalux_list_projects`), not by the project number or name people use. Read tools that take `projectId` also accept the project number or the exact project name (trimmed, case-insensitive) and resolve it to the internal id through the project list, read with one extra request on every call (nothing is kept between calls); the result then carries a `resolvedProject` field (id, number, name) showing what matched. A value of 12 or more digits, or one listed in `DALUX_ALLOWED_PROJECT_IDS`, is used unchanged without that request. Ids, numbers and names are matched together: a reference that matches no project, or more than one (for example one project's number and another project's name), returns an error with the number of candidates and up to five of their numeric `projectId` values; a project's number and name are Dalux's text and never appear in an error (`dalux_list_projects` shows them as data). Similar-project hints need at least three characters, and while `dalux_list_projects` is disabled errors name no projects. With `DALUX_ALLOWED_PROJECT_IDS` set, only allowed projects are considered. Write tools (`dalux_upload_file`, `dalux_change_company`, `dalux_change_project`) accept only an exact id; a number or name is refused with the `projectId` it matches, to retry with. If the project list has more pages than one lookup reads (25), a number or name is not resolved: reads pass the value to Dalux unchanged and writes are refused. If the project list cannot be read, the value is passed to Dalux unchanged. The audit log records the resolved id; a `projectId` that is not an exact id is logged as `projectIdSha256`, and a failed resolution is logged with a fixed message that names no projects.

## Box Pro

Observed, not documented by Dalux: the Box endpoints (file areas, folders, files, version sets, download, upload, file property mappings) require Box Pro on the project; on other tiers Dalux answers `403 E40301` ("requires the project to have Box Pro enabled"). Before a Box call the server reads the project modules (one extra request on every Box call; the answer is not kept) and fails fast when they show a Box tier other than Pro, or a module list without Box. If the modules cannot be read or interpreted, the call goes ahead. `DALUX_LICENSE_PRECHECK=false` turns this check off.

## Not offered by the Dalux Build API

Version 4.15, the latest published version, does not offer creating or editing tasks, forms and inspection or test plans, user management, webhooks, and model or geometry queries (model files can be listed and downloaded as files). Dalux FM has a separate API that this server does not cover.

## Photos and files in the conversation

`dalux_show_attachments` and `dalux_show_file` let the AI look at photos and drawings, and let the person see them in the conversation, instead of handing out links.

- **Images** are returned as MCP `image` content (`{ type: 'image', data, mimeType }`), each behind a short text caption with its name, field, date and `attachmentId`. JPEG and PNG only (recognised by their bytes): decoded, turned upright from the EXIF orientation, scaled down by area averaging so the long edge is at most `maxEdge` (default 1568 px, what vision models use without scaling again) and encoded again as JPEG (quality lowered, then size, until it is at most 1 MB). Re-encoding drops all metadata, GPS included. A PNG is always decoded and encoded again: as PNG when it already fits (only the pixels go on, never text, Exif or XMP chunks), otherwise as JPEG. Images over 24 megapixels (read from the file's header before decoding) are refused as too large. One answer holds at most `maxImages` (default 5, max 10) and 4 MB of images; the rest are listed with the reason, and a photo over the limit is not downloaded.
- **PDFs and other documents** are not read: they are listed by name (`show_file` also gives the size from Dalux's metadata), to be opened in Dalux or through `dalux_get_file_link`, and they are not downloaded.
- **A worker thread.** Every process works on all callers' files, so images are decoded and scaled in a worker thread, one at a time per process (`src/dalux/sandbox.ts`): `resourceLimits` on its heap; an absolute ceiling on the process's resident memory (the memory when the queue was last empty, plus 640 MB; a new image waits up to 2 seconds for memory to come back and is then refused as busy, and a running one is stopped when it passes it, watched every 10 ms); 10 seconds per image and the call's own deadline; the next image starts only once the previous worker has exited; at most 24 images wait, more are refused as busy. A crafted image can neither take the process's memory nor hold up its event loop. The worker is bundled with its libraries into the package's code and started from a `data:` URL, so it needs no file of its own at run time, also when a host bundles this package; it gets Node's built-in modules only and an empty environment.
- **Nothing is kept.** Every file is fetched, prepared in memory and let go before the next one; nothing is written to disk or cached. The whole API key in a file's bytes (before and after re-encoding) withholds that file.
- **Audit** records counts and sizes only (`shownImages`, `notShown`, `sizeBytes`, `imageBytes`), never a file name or content.
- **Embedding:** `callTool` returns the shown blocks in `shown` (text and image, in order), separate from `content`, so a host that only reads text is unaffected; a host passes `shown` on after `content`. Text in `shown` is redacted like the rest of the result; image data is never changed.
- **Where to find them:** task attachments and form attachments are project-wide lists in the Dalux Build API (4.15), so the tool reads the whole list (up to 40 × 25 pages, within 150 seconds) and keeps those of the task or form.
- **Licenses:** the bundled jpeg-js and pngjs are listed in NOTICE, with their license texts in THIRD_PARTY_LICENSES.txt (also in `dist/`).

## Pagination

Dalux lists use opaque continuation links. List tools return `items`, `pagesFetched`, `nextPage`, `endOfIncrementalStream`, and `totalItems`/`totalRemainingItems` when Dalux provides them. Pass `nextPage` back as `pageLink` to continue. For incremental lists (files, forms, form attachments, version-set files), `endOfIncrementalStream: true` means you have caught up; keep the link and call it later to receive only changes.
