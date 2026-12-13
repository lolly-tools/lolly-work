# Invitations: act for one person

A person invites an agent to a shared document, a shared project or their whole
account. The agent works with that person's permissions, checked at each call,
until the invitation expires (one hour to seven days) or is revoked. Canonical
page: `/info/build/document-agents.html`.

## Connect

- **Endpoint.** Streamable HTTP MCP at `/api/workspace/mcp` on the instance. It
  answers with JSON and offers no SSE stream.
- **Credential.** `Authorization: Bearer <connection key>` on every request. The
  key is shown once, in the **Invite agent** dialog. Lolly Work keeps only a
  hash and cannot show the key again.
- **Setting up.** The dialog's **Copy MCP configuration** gives settings to
  paste into the client's private MCP settings. Never put the key in a
  repository, a document or a chat that others read.
- **Leaving.** HTTP `DELETE` on the endpoint disconnects the live room. An idle
  agent leaves the room after two minutes and its key stays usable.

A service token is refused here. This endpoint is not the public Lolly MCP
server on lolly.tools, which renders and holds no documents.

## A document

| Tool | What it does |
|---|---|
| `read_document` | Joins the live room. Returns the durable revision, the document state and the current editing claims |
| `apply_document_ops` | Applies a small batch of canvas operations (Editor only) |

- Send `expectedRevision` from the read and a unique `batchId`.
- After an uncertain answer, repeat the batch unchanged with the same id. A
  changed batch needs a new id.
- A revision conflict means read again.
- Read the accepted and rejected ids before you say an edit succeeded.

The server checks project permissions, input locks, room limits and people's
editing claims for every operation. An edit a person has claimed is theirs.

## A project

Start with `read_project`. Sessions and ready assets come in pages (`offset`,
`limit`, default 50, at most 100). `unfinishedUploads` lists the inviter's
active uploads and `fileLimits` gives the allowance.

| Tool | What it does | Needs |
|---|---|---|
| `read_project` | Sessions, assets, folders, unfinished uploads and limits | Viewer |
| `read_session` | A saved session's state | Viewer |
| `read_asset_part` | Verified bytes from a ready file, within a daily allowance | Viewer |
| `create_session` | A new session from a name, a tool id, inputs and a unique `requestId` | Editor |
| `create_folder`, `move_project_item` | Organise sessions and finished files | Editor |
| `begin_asset_upload`, `upload_asset_part`, `finish_asset_upload` | Send a file in parts of at most 1 MiB, each with its SHA-256 | Editor |

- **Retry `create_session` with the same arguments and `requestId`.** The retry
  returns the original session. Changed arguments with that id are refused.
- **Folder creation has no retry receipt.** Read the project before repeating an
  uncertain one.
- **Keep the upload's file id.** Read `unfinishedUploads` before repeating an
  uncertain reservation. Only the uploader can finish.
- For a Lolly Design session, pass `sessionId` to `read_document` and
  `apply_document_ops`.

An archived project allows reads only. Each invitation can create at most 1,000
sessions.

## An account

Made from **Ask Lolly**. A fixed list of tools, each answering exactly as Lolly
Work would answer the person, so a tool the person may not use refuses the agent
in the same words.

| Tools | What they do |
|---|---|
| `read_profile` | Who the agent acts for and the policy that applies |
| `list_projects`, `list_project_sessions`, `read_session` | The person's projects and saved sessions |
| `list_tools`, `describe_tool`, `validate`, `resolve_intent` | Find a tool and check input values |
| `render_tool`, `get_render`, `get_render_output`, `cancel_render` | Make a file, on a host that runs renders |
| `submit_batch`, `get_batch` | Make many files from rows |
| `search_assets` | Search the catalog |
| `list_destinations`, `deliver_render` | Send a finished file to a destination |

A Viewer invitation only reads. `deliver_render` is off until an administrator
turns on **Account agents may deliver outside**. An account invitation does not
join a live Design document: that needs a document or project invitation.

## What an agent can never do

- Reach a project, an administrator tool or a provider credential outside the
  invitation.
- Replace a whole session, change membership, or rename or delete project
  contents.
- Invite people, decide approvals, or touch sign-in, passwords, tokens or other
  agents.
- Keep working after expiry, revocation, the inviter's loss of access or a
  disabled account.

Any key, token or signed address inside an answer is withheld before the agent
sees the answer.

## The record

Everyone in the room sees the agent's name beside its inviter's. The audit trail
records the invitation, each connection and every tool call, refused calls and
partly accepted batches included, with the tool name and the outcome.
Credentials and document arguments are never copied into the record.
