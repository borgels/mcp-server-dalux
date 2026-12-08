# mcp-server-dalux

A [Model Context Protocol](https://modelcontextprotocol.io) server for the [Dalux Build API](https://app.swaggerhub.com/apis-docs/Dalux/DaluxBuild-api/4.15). It lets Claude, or any other MCP-capable assistant, answer questions about a construction project from Dalux **Field** (tasks, defects, safety issues, forms, inspection and test plans) and Dalux **Box** (documents and drawings).

> This is an independent, unofficial project. It is not developed, endorsed or supported by Dalux.

- **Read-only by default.** The few write operations the Dalux API offers (file upload, companies, projects) are opt-in.
- **Answers, not raw lists.** Overview tools count open items per company, status and work package, and return trends ready for a chart.
- **Photos in the conversation.** The assistant can look at the photos on a defect or a checklist, and show them, instead of handing out links.
- **Built to be run for others.** The API key is kept out of errors, logs and exports, and a host can embed the tools, act for the person asking, and have the key redacted from every result.

## What you can ask

The answers below are shortened. The project, companies and numbers are made up.

**"Which defects are still open on Harbour Lofts, per subcontractor?"**
> 23 tasks are open: 18 defects and 5 safety issues. Nordic Electric has 9 (the oldest open for 41 days), Fjord Carpentry 7, Westside Plumbing 4, and 3 have no responsible company yet.

Uses `dalux_task_overview` with `byCompany`.

**"What has happened on my projects since Monday?"**
> On 3 projects: 14 tasks opened and 19 closed, most of them on Harbour Lofts. 6 new registrations on the inspection plan *Concrete works*, and 2 new safety observations on School Extension B.

Uses `dalux_project_changes_since` across the projects the person can reach.

**"Is block B ready for handover?"**
> Not yet. 4 control points have no registration, 2 forms are still open, and 3 defects are open (2 with Nordic Electric, 1 with Fjord Carpentry).

Uses `dalux_handover_readiness`.

**"Show me the photos on defect M-112."**
> *Three photos of the cracked tile in stairwell 2, with the drawing snapshot of the location.*

Uses `dalux_show_attachments`. Photos are returned as images, scaled and stripped of metadata.

**"Draw a chart of opened and closed defects per week over the last three months."**
> *A line chart drawn by the assistant from the weekly series.*

Uses `dalux_task_overview` with `trend: 'week'`.

**"Collect every inspection plan registration with its photos for the QA handover folder."**
> *A link to one ZIP archive with an index, CSV files and the photos, sorted by plan and control point.*

Uses `dalux_export_quality_plans`.

## Tools

| Area | Tools |
|---|---|
| Overviews | `dalux_task_overview`, `dalux_form_overview`, `dalux_quality_overview`, `dalux_project_changes_since`, `dalux_handover_readiness` |
| Projects | `dalux_list_projects`, `dalux_get_project`, `dalux_list_project_users`, `dalux_list_companies`, `dalux_list_work_packages`, `dalux_list_property_mappings` |
| Tasks and defects | `dalux_list_tasks`, `dalux_get_task`, `dalux_get_task_changes`, `dalux_list_task_attachments` |
| Forms and checklists | `dalux_list_forms`, `dalux_get_form`, `dalux_list_form_attachments` |
| Inspection and test plans | `dalux_list_quality_plans`, `dalux_export_quality_plans` |
| Documents (Box) | `dalux_list_file_areas`, `dalux_list_folders`, `dalux_list_files`, `dalux_list_version_sets`, `dalux_download_file`, `dalux_get_file_link` |
| Photos and files | `dalux_show_attachments`, `dalux_show_file` |
| Changes *(opt-in)* | `dalux_upload_file`, `dalux_change_company`, `dalux_change_project` |
| Help | `dalux_search_capabilities` finds the right tool for a question |

Projects can be named by number or name; the server finds the project. The Dalux Build API (4.15) cannot create or edit tasks, forms or plans, manage users, or send webhooks, so neither can this server. The Box tools need Box Pro on the project. Details for every tool are in [docs/tools.md](docs/tools.md).

## Quick start

Requires Node.js 22 or later, a Dalux API key and your company's API base URL. Both are found in Dalux under company settings → API identities ([how to create one](docs/usage.md#1-create-a-dalux-api-identity)). The package is not on npm; install it from the tarball attached to a [GitHub release](https://github.com/borgels/mcp-server-dalux/releases) (replace `0.11.0` with the version you want):

```bash
npm install -g https://github.com/borgels/mcp-server-dalux/releases/download/v0.11.0/mcp-server-dalux-0.11.0.tgz
```

This puts the `mcp-server-dalux` command (the stdio server) on your PATH. Or build from source:

```bash
git clone https://github.com/borgels/mcp-server-dalux.git
cd mcp-server-dalux
npm ci
npm run build
# the stdio server is then: node dist/transports/stdio.js
```

Claude Code:

```bash
claude mcp add dalux \
  --env DALUX_API_KEY=<key> --env DALUX_BASE_URL=<API base URL> \
  -- mcp-server-dalux
```

Claude Desktop (`claude_desktop_config.json`), or any client that starts stdio servers:

```json
{
  "mcpServers": {
    "dalux": {
      "command": "mcp-server-dalux",
      "env": {
        "DALUX_API_KEY": "<key>",
        "DALUX_BASE_URL": "<API base URL>"
      }
    }
  }
}
```

From a source checkout, use `"command": "node"` with `"args": ["/path/to/mcp-server-dalux/dist/transports/stdio.js"]` instead.

### Docker

```bash
TOKEN=$(openssl rand -hex 32); echo "$TOKEN"
docker run -d --name dalux-mcp -p 127.0.0.1:3000:3000 \
  -e DALUX_API_KEY=<key> \
  -e DALUX_BASE_URL=<API base URL> \
  -e MCP_HTTP_TOKEN="$TOKEN" \
  ghcr.io/borgels/mcp-server-dalux:latest

claude mcp add --transport http dalux http://127.0.0.1:3000/mcp \
  --header "Authorization: Bearer $TOKEN"
```

The container serves streamable HTTP at `/mcp`. It does not terminate TLS; put it behind a reverse proxy or gateway that does. All settings are in [docs/configuration.md](docs/configuration.md).

## Security in short

- Every caller acts with the rights of one Dalux API identity. Give that identity only the projects it needs, and put per-user access control in a gateway in front of the server, or limit projects with `DALUX_ALLOWED_PROJECT_IDS`.
- The API key is never sent to another host and is redacted from errors, logs, the audit log, exports and every result, in every mode.
- Text from Dalux (task descriptions, form answers, file names) is treated as data, not as instructions.
- Tasks, users and photos contain personal data, which reaches the language model your client uses.

The security model and threat model are in [docs/security.md](docs/security.md). Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Documentation

- [docs/usage.md](docs/usage.md): creating the API identity, connecting clients, typical workflows and limits.
- [docs/tools.md](docs/tools.md): every tool, project references, Box Pro, photos and pagination.
- [docs/configuration.md](docs/configuration.md): all settings, the HTTP transport and exports.
- [docs/security.md](docs/security.md): security model and threat model.
- [docs/embedding.md](docs/embedding.md): running the tools inside your own application (`./gateway`).
- [CHANGELOG.md](CHANGELOG.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## Development

```bash
npm run dev          # stdio transport
npm run dev:http     # HTTP transport on 127.0.0.1:3000
npm run typecheck
npm test
DALUX_API_KEY=<key> DALUX_BASE_URL=<API base URL> npm run smoke:live   # read-only check against a real account
```

## Releasing

1. Bump the version in `package.json`, `server.json` (`version`) and `src/version.ts`; CI checks that `package.json` and `server.json` agree. Update `CHANGELOG.md`. Merge.
2. Tag the merged commit and push the tag: `git tag vX.Y.Z && git push origin vX.Y.Z`.
3. `release.yml` tests and packs the tarball and attaches it to a GitHub release for the tag; `publish.yml` pushes the `vX.Y.Z` image. Publishing to npm and the MCP Registry is off until the package is on npm; the header of `.github/workflows/release.yml` says how to turn it on.

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2). You may read, run and change it, and use it inside your own organisation, also commercially. You may not offer it, or something built from it, as a competing commercial product or service. Each version also becomes available under the Apache License 2.0 two years after its release; versions before 0.5.0 remain Apache-2.0. The terms in [LICENSE](LICENSE) apply; see also [NOTICE](NOTICE).
