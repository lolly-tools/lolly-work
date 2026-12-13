# The organisation MCP endpoint and the automation API

`/api/v1/mcp` on a Lolly Work instance. Streamable HTTP, no session kept between
calls, `Authorization: Bearer lwt_…` on every request. Each tool call runs the
HTTP route named below as the token, with that route's own scope check, role,
tool list, visibility, input policy and validation. The endpoint adds no
authority of its own.

Canonical pages: `/info/build/work-automation-api.html`, `/info/manage/render-jobs.html`, `/info/build/work-api.html`,
`/info/manage/partner-agents.html`.

## Tools

| Tool | What it does | Route | Scope |
|---|---|---|---|
| `list_tools` | The tools this token may use, a page at a time | `GET /api/v1/discovery/tools` | `render` or `documents` |
| `describe_tool` | One tool's effective input schema | `GET /api/v1/schema/:toolId` | `render` or `documents` |
| `validate` | Check input values without rendering | `POST /api/v1/validate` | `render` or `documents` |
| `resolve_intent` | Choose the tool for each surface of a visual intent | `POST /api/v1/intents/resolve` | `render` |
| `render_tool` | Submit a durable render | `POST /api/v1/renders` | `render` |
| `get_render` | State, attempts, failure and receipt | `GET /api/v1/renders/:id` | `render` |
| `get_render_output` | The finished file, or a link to that file | `GET /api/v1/renders/:id/output/default` | `render` |
| `cancel_render` | Stop queued or running work | `DELETE /api/v1/renders/:id` | `render` |
| `submit_batch` | Up to 200 rows as one batch | `POST /api/v1/render-batches` | `render` |
| `get_batch` | Counts and ordered rows | `GET /api/v1/render-batches/:id` | `render` |
| `search_assets` | Search catalog assets by text | `GET /api/v1/catalog/search` | `catalog.read` |
| `request_approval` | Ask for an export review of one of this token's finished renders | `POST /api/v1/approvals` | `approvals.request` |
| `get_approval` | One approval request this token made | `GET /api/v1/approvals/:id` | `approvals.request` |
| `withdraw_approval` | Withdraw a request nobody has decided yet | `POST /api/v1/approvals/:id/withdraw` | `approvals.request` |
| `list_destinations` | The destinations this token may send to | `GET /api/v1/destinations` | `delivery` |
| `deliver_render` | Send a finished render to a destination | `POST /api/v1/renders/:id/deliveries` | `delivery` and `render` |

`tools/list` leaves out a tool the token's scopes do not open. A tool called by
name anyway gets the route's own refusal. A host with no long-lived server
leaves out the render tools and keeps `resolve_intent`; discovery then reports
`agents.organisationMcp.renderTools: false`.

## Resources

| Resource | Holds |
|---|---|
| `lolly-work://me` | The token's programme, company, scopes, tools, expiry, limits and today's use |
| `lolly-work://brand` | The brand's `DESIGN.md`, design tokens, `AGENTS.md`, checks and skills |
| `lolly-work://partner/company` | A partner token's own company and its logos |
| `lolly-work://partner/kit` | That company's partner kit and logos, by surface |
| `lolly-work://partner/templates` | The templates in the token's feed, what each leaves open and whether each is retired |

The brand's files and the partner reads need `catalog.read`. Each read counts as
one call. The same answers are at `GET /api/v1/context/*`.

## Scopes

Scopes and the tool list are fixed when an owner mints the token. To change
them, the owner mints a new token.

| Scope | Opens |
|---|---|
| `render` | Renders, durable renders, batches, their jobs, tool schemas, validation and intent resolution |
| `documents` | Compile, validate, inspect, measure, optimize, diff and package, their jobs and tool schemas |
| `files` | Uploads and file references |
| `delivery` | Listing destinations and sending this token's own finished job to one |
| `catalog.read` | Catalog files, tool files, catalog fields and catalog search |
| `audit.read` | The audit trail and its head |
| `approvals.request` | Filing, reading and withdrawing an export review on this token's own render |

## The REST API in a script

```bash
export LW_TOKEN=lwt_...
curl -H "Authorization: Bearer $LW_TOKEN" https://work.example.com/api/v1/discovery/me
curl -H "Authorization: Bearer $LW_TOKEN" -H 'content-type: application/json' \
  -d '{"toolId":"qr-code","format":"svg","inputs":{"url":"https://example.com"}}' \
  https://work.example.com/api/v1/render > qr.svg
```

`POST /api/v1/render` answers with the file. Add `?async=1` for a job to poll,
or name a callback URL. The document verbs, job results, retries and callbacks
are on the HTTP routes only.

## Delivery and approvals

`deliver_render` sends this token's own finished render, unchanged. The file
needs a Content Credential, as any send does. A destination with an approval
chain refuses a token with `HUMAN_APPROVAL_REQUIRED` and sends nothing. A token
that holds `approvals.request` is the exception: its delivery waits for a
person's approval.

## Limits

Every message counts against the instance's `rateLimit.automation` bucket, and
against the token's own limits when the token has some. A token in a partner
programme starts with 120 calls a minute and 2,000 renders a day. A `429` or a
`503` carries `Retry-After`: wait that long.

## Errors

A refused tool call returns `isError: true` with `{ code, message, status }`.
The codes are the HTTP API's. Branch on the code, never on the message.

| Code | Status | Meaning |
|---|---|---|
| `INVALID_INPUT` | 400 | A required field is missing or malformed |
| `INTENT_INVALID` | 400 | The visual intent was refused; `errors` lists each problem |
| `TOOL_NOT_FOUND` | 404 | No tool has this id on this instance |
| `UNSUPPORTED_FORMAT` | 400 | This deployment cannot produce the format |
| `FORMAT_NOT_ALLOWED` | 403 | Policy excludes the format for this tool |
| `TOKEN_SCOPE` | 403 | The token's scopes do not cover the route; `requiredScopes` lists what would |
| `INPUT_LOCKED` | 422 | The caller supplied a locked input |
| `INPUT_HIDDEN` | 422 | The caller supplied an input that policy hides |
| `INPUT_NOT_ALLOWED` | 422 | The value is not one a choice rule allows |
| `BRAND_RULE_VIOLATION` | 422 | An input breaks a reviewed design-system rule for that format |
| `ROW_VALIDATION_FAILED` | 422 | A batch row does not satisfy the tool's contract |
| `IDEMPOTENCY_KEY_REUSED` | 409 | The same idempotency key was sent with different request bytes |
| `HUMAN_APPROVAL_REQUIRED` | 403 | The destination needs a person's approval |
| `OUTPUT_EXPIRED` | 410 | Retention removed the output; the record and receipt remain |
| `RENDER_BUSY` | 503 | The render worker is at capacity; retry after `Retry-After` seconds |

## What the audit trail records

`mcp.connect` and each `mcp.tool-call`, with the token's label, the tool, the
outcome and any refusal code. Input values are never recorded.
