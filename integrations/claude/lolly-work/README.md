# Lolly Work plugin for Claude

Connects Claude Code to one Lolly Work instance and teaches it how the instance
works.

- **A skill**, `lolly-work`: the four ways an agent reaches an instance, the
  render steps, invitations, the `lw` CLI and the rules an agent must not break.
- **An MCP connection** to the instance's organisation endpoint, `/api/v1/mcp`,
  with a service token.

## Install

```
/plugin marketplace add lolly-tools/claude-plugins
/plugin install lolly-work@lolly
```

Claude asks for two options:

- **Instance address**, such as `https://lolly.ing` or `https://work.example.com` (never `https://lolly.tools`; for open public `lolly.tools`, install `lolly@lolly` instead, which needs no account and no token).
- **Service token** (`lwt_...`). An instance owner mints one in **Console → Agents**, or with `lw tokens create --label <name> --scopes render`. The token is kept in your system's secure storage, not in a settings file.

The agent can then do what the token can do, and no more. The instance's audit trail records every call with the token's label.

To act under your own member account without an owner-minted `lwt_...` service token, sign in to your Work instance, open **Settings → My Agents → Add agent** (or **Invite agent** inside a document or project), and paste the configuration the dialog gives you directly into your MCP settings. That uses a separate personal/scoped endpoint and needs no option here.

## Check a change to this plugin

```bash
claude plugin validate integrations/claude/lolly-work --strict
claude --plugin-dir integrations/claude/lolly-work
```

The skill is written by hand from `/info/build/work-automation-api.html`, `/info/build/document-agents.html`
and `/info/build/lw-cli.html`. `tests/claude-plugin.test.ts` fails when a tool, a scope or a
command map row in those pages is missing from the skill.
