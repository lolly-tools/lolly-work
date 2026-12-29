# The `lw` CLI

`lw` administers a Lolly Work instance from a terminal. It calls the same API as
the console. To render artwork on your own machine, use the `lolly` command
instead. Canonical page: `/info/build/lw-cli.html`.

## Sign in

```bash
export LW_BASE=https://work.example.com    # or --base <url>
lw login                                   # prints a code and the /activate address
lw whoami
lw --json audit head                       # machine output
```

Run `lw` from a `lolly-work` checkout: `node cli/lw.ts <args>`, `pnpm run cli
<args>`, or plain `lw` after `npm link`. It is not in the container image or the
Helm pod. The session is kept at `~/.config/lolly-work/session`: never read,
print or copy that file.

`LW_TOKEN=lwt_…` runs any command as a service token, and outranks a stored
session. A scoped token reaches only what its scopes open; other commands answer
`403 TOKEN_SCOPE`. The member-workflow commands refuse tokens.

## Command map

| You want to | Commands |
|---|---|
| See who you are, what is connected and whether the audit chain holds | `whoami`, `summary`, `fleet`, `instance`, `links`, `audit`, `preview` |
| Host the signed instance pack | `instance pack`, `instance pack-rm` |
| Let people sign in | `invite add`, `invite ls`, `invite rm` |
| Give automation its own identity | `tokens` |
| Connect an agent with a service token | `mcp config` |
| Choose the tool for a visual intent | `intent resolve` |
| Render and recover renders | `renders`, `render-batches` |
| See approval requests and get a reviewed file | `approvals`, `approvals artifact` |
| Send finished files to a destination | `destinations`, `deliveries` |
| Manage grants and policy as code | `grants`, `export`, `apply` |
| Provision people from an identity provider | `scim token` |
| Apply retention and handle accounts | `retention run`, `users` |
| Connect and leave asset sources | `providers` |
| Add and review catalog assets | `catalog submit`, `catalog queue`, `catalog approve`, `catalog return` |
| Send a large file | `upload` |
| Edit metadata, collections and versions | `catalog fields`, `catalog meta`, `catalog collection`, `catalog versions` |
| Post a message to members | `msg send` |
| Review design-system sources or a project | `brand`, `projects transfer-preview` |
| Run database and signing setup | `migrate`, `audit retire-key`, `c2pa init` |
| Run partner programmes | `programmes`, `companies`, `people`, `domains`, `folders`, `templates`, `catalog rights` |
| Put a CDN in front of the instance | `edge` |

## Tokens for agents

```bash
lw tokens create --label brand-agent --scopes render --tools qr-code,event-card
lw tokens                      # label, role, scopes, tools, last used, revoked
lw tokens limits <id>          # calls a minute, renders a day and a month
lw tokens revoke <id>
lw mcp config --base https://work.example.com
```

The secret prints once. `--scopes` without `--role` gives the `automation` role,
which holds what the scopes need and none of an admin's other authority.
`--tools` limits the token to the listed tools. `--days <n>` sets the lifetime
(90 by default, 1 to 365). `lw mcp config` makes no request and never prints the
token: the settings name the `LW_TOKEN` variable.

## One link for many people

```bash
lw invite link create --name "Design team" --max 25 --days 14 --group design
lw invite link ls
lw invite link set <id> --max 40 --days 30
lw invite link off <id>
```

Many people create an account through one link, with Google, GitHub or another
single sign-on. A link lasts 7 days unless `--days` says otherwise. These need a
person's `lw login`; a service token cannot make invite links.

## Durable renders

```bash
lw renders submit render.json --idempotency-key campaign-v1 --json
lw renders show <renderId> --json
lw renders output <renderId> --out artwork.svg
lw renders evidence <renderId> --out evidence.json
lw renders retry <renderId> --idempotency-key campaign-v1-retry
lw renders deliver <renderId> --destination <id> --name "Launch poster" --idempotency-key poster-v1
```

A retry makes a new render linked to the original. Output and evidence need an
explicit file path.

## Exit codes worth reading

- `lw audit verify` and `lw audit head` exit `2` when the audit chain is broken.
- `lw intent resolve` exits `0` when every surface is ready, `4` otherwise and
  `1` for a refused request.

## Before a change

`lw invite add`, `lw invite link create`, `lw apply`, `lw grants`, `lw tokens create`, `lw retention run`
and `lw users` change a live instance at once. Show the person the exact command
and the instance (`lw instance`) and wait for their yes.
