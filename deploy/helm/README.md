# Lolly Work

Official upstream Helm chart for the free, MPL-2.0 Lolly control plane. Lolly
provides organisation sign-in, governed tools and assets, collaboration and audit.
The project charges no software fee and receives no usage commission. Operators
provide their infrastructure and identity service.

**Which page should open?** A default production installation serves the console at
`/admin` and the API. For the creative app at `/`, provide a matching web shell and
a neutral or organisation pack. See the [shell setup guide](https://lolly.tools/info/operate/work-deployment-options.html#helm-values-to-know).
For a disposable console evaluation, use [the evaluation values](https://lolly.tools/info/operate/platform-deployment.html#evaluate-on-a-cluster)
in an isolated cluster. Passwordless sign-in and temporary storage are for demos only.

The chart runs one writable Work owner, with a PostgreSQL database supplied by the
operator. Replacement uses `Recreate`; additional nodes do not provide application
high availability. The optional Chromium worker is disabled by default.

Use the [official installation directory](https://lolly.tools/info/operate/official-installations.html)
for publication status, immutable release pins and platform qualification.
Follow the [Kubernetes installation guide](https://lolly.tools/info/operate/platform-deployment.html#install-for-production)
for secrets, database, real owner sign-in, ingress and verification.

Rancher users can add the published HTTP repository under **Apps > Repositories**.
The included `questions.yaml` covers initial connection settings. Review the full
values YAML, identity admission/owner mapping, storage and TLS before installation;
the form does not register an identity client or provision PostgreSQL.

The chart supports external Secrets, immutable image digests, shell/pack claims or
OCI copies, migration hooks, resource bounds and optional worker isolation. Suggested
Prometheus alerts and a Grafana dashboard are available beside the ServiceMonitor, all
three off by default; the [metrics reference](https://lolly.tools/info/operate/metrics.html)
explains them. See `values.yaml`, `values.schema.json` and `values-small-suse.yaml` in the source.
Use `values-official-release.yaml` for qualified immutable image pins. Check the
release in the first line of that file before installing. It can differ from the
chart's default application version. The file is generated from the same release record as the VM/Dokploy packages and keeps
the worker disabled. Merge your operator configuration separately. Explicit tag
selection and custom registries remain available through the base chart values.
Take an independent backup and complete a restore before every application upgrade.
Keep previous images, configuration, content and signing keys. A database migration
may require restoration or forward repair; an older image alone is insufficient.

Owners and admins see a notice in the console when a newer release is published,
with the upgrade steps for how the app was installed (`install.route`: `helm`,
`rancher`, `fleet`, `argocd` or `other`). The server reads this repository's
`index.yaml` once a day, the same plain request `helm repo update` makes, carrying
nothing about the instance or its people. Turn it off with `updates.check: false`,
or point `updates.feedUrl` at an internal mirror. The index is not signed, so the
notice is information only; the steps check the chart's Sigstore bundle. Lolly
Work never upgrades its own release: its ServiceAccount would need write access
to every object the chart owns, Secrets and the release record included, which
is close to cluster-admin for a process people reach over the network. The chart
grants the app no Kubernetes API rights.

Every install and upgrade runs the migration Job first. Helm removes the previous
Job (`before-hook-creation`) and waits for it to go, so the last Job and its logs
stay readable until the next upgrade. `helm rollback` does not run the Job. If an
upgrade stops in the pre-upgrade hook, read the error before changing anything
(names below are for a release called `lolly-work`):

- `server-side apply failed for object <namespace>/lolly-work-migrate`: the
  cluster API refused or dropped the request that creates the new Job, after the
  previous Job was already removed. Check that the API server answers, then run
  the same `helm upgrade` again. Nothing needs deleting by hand.
- `lolly-work-migrate still exists. status: Terminating`: the previous Job was
  still being deleted when `--timeout` ran out. Wait until `kubectl get job` no
  longer lists the Job, then run the upgrade again.
- `Job Failed`: the migration itself failed. Read
  `kubectl logs job/lolly-work-migrate`, fix the cause, then upgrade again.

These cases were checked with Helm 4.3.0 on K3s 1.35, including an upgrade after
an install that failed its readiness wait, repeated upgrades and a rollback.

Report issues through [the upstream repository](https://github.com/lolly-tools/lolly-work/issues).
Support is community best effort; marketplace publication adds no service-level
agreement or platform certification. See the repository's `SECURITY.md` for private
vulnerability reporting.
