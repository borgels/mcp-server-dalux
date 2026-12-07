# Security

How the server protects the Dalux API key and the data it reads, and where the responsibility of the client or host begins. Report vulnerabilities as described in [SECURITY.md](../SECURITY.md).

## Security model

- **One shared identity.** Every caller acts with the rights of the configured Dalux API identity. Give it the least rights that work: no company access unless needed, and membership only in the user groups of the projects it needs. Rotate the key before it expires.
- **Per-user authorization belongs in front of the server.** The server checks a single bearer token and does not know the end user. For multi-user use, run it behind an identity-aware gateway (for example OIDC against your identity provider) that decides which users and groups may call which tools, holds the bearer token, and is the only network path to the server. Hosts can also embed the tools through the `./gateway` module export and pass the caller identity into the audit log.
- **Forwarded user identity is opt-in.** With `DALUX_TRUST_FORWARDED_USER=true`, the HTTP transport records the `X-MCP-User` header sent by the gateway as the caller in the audit log, the same field the `./gateway` export fills from `callTool(..., { caller })`. The header is only read on requests that present a valid `MCP_HTTP_TOKEN`, so only a client holding the token (the gateway) can assert an identity; the server refuses to start with the flag set and no token. A repeated header, or a value with a comma, control or non-ASCII characters, or more than 320 characters, is rejected with `400`. Without the flag the header is ignored and not logged. The gateway must strip any `X-MCP-User` header sent by the client and set its own. The identity is used for audit only: every call still runs with the rights of the shared Dalux API identity.
- **Tool access is not data access.** A gateway controls who may call which tool; every permitted caller still sees every project the API identity can see. To separate data, run several instances with different API identities or `DALUX_ALLOWED_PROJECT_IDS`, and route each group to its own instance.
- **Writes are off by default.** When enabled they can be narrowed with the allowlists in [configuration.md](configuration.md#access-control), and write tools are annotated as destructive so clients can ask for confirmation.
- **Dalux content is untrusted input.** Task texts, form answers, file names and file contents are written by project participants. Tool results label them as data; clients that combine this server with other tools should treat them accordingly.
- **The API key stays on the API origin.** The key is never sent to another origin (redirects are handled manually), pagination links are only followed on the configured base URL and resource, and error messages carry no Dalux text: the HTTP status, a documented Dalux error code with our hint, and a parsed Retry-After. Everything a gateway instance or the standalone server returns is redacted of its key (the whole key, in any of its forms) on a best-effort basis; audit records also of every piece of six characters or more. See the threat model below for what is and is not guaranteed.
- **Export links are bearer capabilities.** `dalux_export_quality_plans` returns a link that works without authentication until it expires (`DALUX_EXPORT_TTL_MINUTES`, optionally one-time). It reaches the language model and the conversation like any tool result. Disable the tool with `DALUX_DISABLED_TOOLS` ([configuration.md](configuration.md)) where that is not acceptable.
- **Personal data.** Project users, assignees and attachments contain personal data, which reaches the language model your client uses. Disable `dalux_list_project_users` with `DALUX_DISABLED_TOOLS` if you do not need it.

## Threat model

What this server guarantees about the API key, and what it does not. It is
the yardstick for every change that touches errors, results, exports or
audit.

**Scope.** Guarantees (a), (b) and (c) apply to the embeddable gateway
(`./gateway`), the surface a multi-tenant host uses. The standalone MCP
server, configured from the environment for one key, keeps best-effort
redaction: its errors, audit records, downloads, exports and successful
results are redacted with its key (results with the same whole-key redaction
and final check as the gateway's), but it is not held to these guarantees.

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
`"‹redacted›"` before anything is serialised, as are credential-shaped pairs
such as `x-api-key: …`. Only the whole key is matched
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
note `withheld.txt`), and every byte of a streamed export archive, checked
together with the bytes before it, must not hold the whole key in any of its forms; the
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
the same redaction to errors, audit records, downloads, exports and
successful results on a best-effort basis: in a result only the whole key, in
any of its forms, is matched, image data is passed on unchanged, and a result
whose text still holds the whole key is withheld. Project references that match several
projects name the candidates from the project list (Dalux data).
