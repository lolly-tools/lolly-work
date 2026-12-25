# Installing the Lolly control plane

**The install guide is at <https://lolly.tools/info/operate/install-work.html>** (and served at `/info/operate/install-work.html` on combined deployments). This file stays a short pointer so the two cannot drift.

Start with [downloads and platform choices](https://lolly.tools/info/operate/run-your-own-server.html), including Linux, macOS, Windows/WSL, Kubernetes and **Lolly Work for YunoHost**.

You need **Node 24+** and pnpm 11.26.0. The server is zero-build: it runs
TypeScript directly, no compile step, no external assets.

```bash
git clone --branch v1.2.7 --depth 1 https://github.com/lolly-tools/lolly-work.git
cd lolly-work
npm install --global pnpm@11.26.0
pnpm install --frozen-lockfile
pnpm run demo            # http://localhost:8787, passwordless sign-in links print at boot
```

That is a fully seeded governed deployment in memory. For a real one - configuration,
first sign-in, the first owner, Postgres, secrets, and every deployable shape - go to
**<https://lolly.tools/info/operate/install-work.html>**.

[Try Lolly Work](https://lolly.tools/info/start/what-lolly-work-does-today.html#try-the-demo) with sample data before installing.
