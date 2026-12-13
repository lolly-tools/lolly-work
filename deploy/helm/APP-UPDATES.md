# Update applications without redeploying infrastructure

For managed SSO, use [Enterprise identity deployment](https://lolly.tools/info/operate/enterprise-identity.html): provider
registration, admission, optional MFA, SCIM/offboarding, logout and upgrade checks.

Choose the smallest release that matches the code change. Web UI TypeScript,
CSS and layout changes can use a compatible shell update without building an
image. Server and native runtime changes use a qualified application image.
Engine, schema, dependency or tool-contract changes require a matched release.
The database, persistent assets, secrets, ingress, TLS, DNS and cluster stay in
place. These paths work with K3s or RKE2 on UpCloud, evroc or another Kubernetes
provider; they do not provision cloud services.

For the mounted private UI, start with [the shell-only update guide](SHELL-UPDATES.md).
It distinguishes the newer frontend source from the retained engine and Work
sources, builds fresh application assets with the maintained Vite configuration,
reuses verified unchanged content and retains old lazy-loaded chunks. It does
not relabel the running image as a newer backend release.

Start with the shared [frontend update guide](https://github.com/lolly-tools/lolly/blob/main/scripts/README.md#update-the-web-app-without-rebuilding-its-image)
for the source, CI, accepted baseline and private/public path selection.
For public sites using full SHA validator maps, prepare the
[complete static root and map together](PLAN300-PUBLIC-FULL-ROOT.md). Local
assembly does not replace the site's staging, native qualification and guarded
publication. The legacy [public shell preparation](PUBLIC-SHELL-UPDATES.md) and
[isolated staging and promotion](PUBLIC-SHELL-PROMOTION.md) update five read-only
UI paths only when the accepted image has no delivery map; that path refuses
newer map-bearing baselines.

`scripts/app-update.py` plans by default. It uses Python 3.10 or newer and kubectl,
with no Python packages to install. Applying needs the exact reviewed plan and
its hash. It never invokes Helm, Terraform/OpenTofu, database migrations or a
rollout restart. An already deployed image produces `NO_CHANGE` without a patch
or rollout. A changed image replaces Pods using the existing Deployment strategy
and drain settings. A single-owner collaboration deployment using `Recreate`
therefore has a brief reconnect window; this helper does not establish zero
downtime or a multi-replica collaboration topology.

## Set up an explicit target once

Copy [examples/app-update-target.json](examples/app-update-target.json) to a
protected operator directory outside the repository. Give it the real kubeconfig
path, context, cluster UID (the `kube-system` namespace UID), node UID, namespace
UID, Deployment UID and exact application container name. Obtain these from the
reviewed cluster with explicit `--kubeconfig` and `--context`, not from a default
context. No credentials go in the target JSON; the kubeconfig itself is secret
and should have mode 600. Refresh identities only after a separately reviewed
cluster or resource replacement. A stale identity fails closed.

The allowed component names are `work`, `public-web`, `public-mcp`, `public-ca`,
`public-penpot`, `public-demo`, `render-worker`, `live-relay` and `admission-rest`. Map only the
Deployments this operator owns. Each Deployment may appear once; the helper
changes one named regular container with version 1, or a selected set of named
regular/init container images with version 2. Edge and database components and Deployment
names are excluded. Optional `requiredLabels` further bind ownership. Optional
`healthURLs` are credential-free HTTPS endpoints expected to return 200 with
normal certificate verification and no redirects. They are checked after an
actual rollout, in addition to Deployment readiness. Choose an application
health endpoint, not a sign-in URL that redirects.
Kubernetes system namespaces and resources carrying an edge, database or storage
component label are also refused, even if a target mistakenly aliases them as
an application component.

### Version 2: update the server, shell and pack together

Use [examples/app-update-target-v2.json](examples/app-update-target-v2.json) when
the Deployment already uses the chart's `shell-from-image` and `pack-from-image`
init containers to copy immutable content into per-Pod `emptyDir` volumes. The
target replaces version 1's `container` field with `images`: an explicit allowlist
of `{ "kind": "container", "name": "server" }` and
`{ "kind": "initContainer", "name": "shell-from-image" }` selectors. There are
at most 16 unique selectors per component. Names select the actual array slot;
the same name in the regular and init arrays identifies two distinct slots.

Copy [examples/app-update-release-v2.json](examples/app-update-release-v2.json)
and supply the qualified before/after digests. A release may select a subset of
the target's images: a frontend-only release can omit `server`; a compatible
server, shell and pack release can include all three under `work`. Target,
release and generated plan versions must match. The version 1 format and
single-container behavior remain available; switching an existing operator
target or pinned helper needs its own review.

The same planning and apply commands below work for both versions. A version 2
plan contains one record and one JSON Patch per Deployment. It tests UID,
namespace, resource version and every selected slot's name/current image before
replacing any images. All replacements in that Deployment are atomic, with one
rollout and one set of health checks. Every other spec field is protected,
including unselected image pins, commands, engine configuration, Secrets,
resources, security, volumes and PVC references. Multiple Deployments still
require separate patches and are not an atomic transaction.

For selected init containers, the helper accepts only `emptyDir` mounts and
read-only ConfigMap, Secret or projected inputs. It refuses PVC, hostPath, CSI,
block-device, unknown or ambiguous volumes, including read-only durable mounts.
This prevents an image-copy update from running against a durable shared claim.
Version 1 regular-container updates retain their existing storage behavior.
Version 2 changes only image fields; it does not create init containers, convert
a PVC to `emptyDir`, replace an engine-pin ConfigMap or alter configuration.
That initial application layout conversion is a separate reviewed operation.

The optional `admission-rest` component owns only Deployment `admission-adapter`,
container `adapter`, with mandatory Deployment metadata ownership labels
`app.kubernetes.io/name=lolly-admission` and
`app.kubernetes.io/component=adapter` in `requiredLabels`. It updates the HTTPS
application image while preserving its TLS, tokens and Redis configuration.
Redis and Valkey Deployment names and database labels are excluded; this path
cannot upgrade the backing store, replace its volume or import counters. Record
the dedicated namespace/Deployment UIDs only after separately qualifying that
optional service. A new helper version still needs your site's reviewed source
pin update before a protected production shortcut can use the new component.

### Operating through SSH

For a bastion-accessed K3s host, replace the `transport` object with this explicit
route. There are no hardcoded production addresses in the helper:

```json
{
  "type": "ssh",
  "host": "operator@production-host",
  "jump": "operator@bastion",
  "knownHostsFile": "/absolute/path/to/reviewed-known-hosts",
  "sudo": true,
  "kubectl": ["/usr/local/bin/k3s", "kubectl"],
  "kubeconfig": "/root/protected/production.kubeconfig",
  "context": "reviewed-production-context"
}
```

`jump` is optional. SSH uses batch authentication and strict host-key checking;
`sudo` uses `-n`, so no password prompt is hidden inside an update. The configured
kubectl argv, kubeconfig and context are shell quoted on the remote host. The
SSH identity uses the operator's existing SSH configuration. For local kubectl,
`kubeconfig` is a local absolute path; for SSH it is an absolute path on the host.

Follow your site's production preflight and resource ownership rules immediately
before any apply. This generic helper checks the configured Kubernetes identities
and resources; it does not know your provider UUID, DNS authority or retained-host
fences. Agents with document-scoped MCP invitations cannot deploy infrastructure.

## Edit, qualify and publish an image

Use an isolated checkout so an unrelated dirty source tree cannot enter a release.
Run the checks appropriate to the changed code. Work's normal release checks are
the engine pin, tests, typecheck, dependency audit and image packaging; a release
that changes the consumed engine also needs its normal release qualification.
Then build and publish to a registry the existing cluster can read, for example:

```sh
docker buildx build --platform linux/amd64 \
  --file deploy/compose/Dockerfile \
  --tag registry.example/lolly-work:reviewed-release --push .
docker buildx imagetools inspect registry.example/lolly-work:reviewed-release
```

Use the published `sha256` digest, not the mutable tag. Retain the previous
qualified image. For multi-architecture nodes, publish the supported platforms
and choose the qualified index or matching platform digest. Image signing, SBOM
and provenance verification remain part of release qualification. This helper
requires digest references but does not verify registry signatures for you.

For air-gapped or `imagePullPolicy: Never` deployments, import or mirror the new
qualified image into the existing node's container runtime before the update.
The helper preserves pull policy and pull secrets; it will not change them or
silently download new tools. K3s can import a reviewed OCI archive with
`sudo k3s ctr images import /protected/reviewed-image.tar`. Verify the imported
digest against the release record, then delete the recreatable transport archive.

## Prepare private shell and asset updates

An image update alone cannot change a shell or tool pack hidden by persistent
mounts. A compatible web-only change can use [the shell-only path](SHELL-UPDATES.md)
while retaining the runtime, pack and immutable pin. When their contracts change,
`scripts/prepare-private-cohort.py` checks an already built matched release
locally and prepares the four selected changes together:

```sh
python3 scripts/prepare-private-cohort.py \
  --evidence /protected/private-release-evidence.json \
  --reviewed-evidence-sha256 REVIEWED_EVIDENCE_SHA256 \
  --existing-public-pin-sha256 REVIEWED_PUBLIC_JWK_SHA256 \
  --out-dir /protected/new-private-release \
  --node /absolute/path/to/existing-node
```

Use Python 3.10 or newer and an existing Node 24 or newer. The output directory
must be new. The command installs nothing and makes no network or cluster calls.
It checks source and engine content, original CI and image-artifact evidence,
the existing public catalog signature, complete file inventories, prior lazy
application files and the previous accepted Deployment. The v1 evidence contract
and a complete small example are in `tests/test_prepare_private_cohort.py`.
Provider authentication and original build execution remain operator-reviewed
inputs; the helper checks their local byte and source bindings.

Normally each source's `main` reference holds the original provider response
for that exact current main commit. If main advances while a qualified release
is being prepared, use an explicit `HISTORICAL_MAIN_SOURCE_QUALIFIED` proof
instead of changing or inventing a historical branch response. Its closed
fields are `version: 1`, `status`, `repository`, `source`, and checksum references
`currentMain`, `mergedPullRequest`, and `comparison`. These hold original GitHub
responses showing the current main, the merged PR whose merge commit is the
qualified source, and the complete ancestor comparison to current main. The
same exact-source successful push/main CI run, complete jobs, and artifact
checks still apply. Preparation and planning retain all nested originals in
the evidence closure. This does not make the historical source the latest
application or authorize deployment.

The materialized pack inspector identifies its source as `mounted`, including
each tool's source. This is independent of the private content profile, which
the preparer verifies against the source stamp and build receipt. Keep the
original inspector report unchanged; passing a profile as the inspector's
optional source-ID argument does not select that profile.

Signed tool payloads live at `tools/<tool-id>/<file>`. Envelope entries are
relative to `tools/`; only the index and its signature live under
`catalog/tools/`. The preparer verifies the signed bytes in both the compiled
shell and raw pack without moving or rewriting files.

The protected `cohort.prepared.json` is advisory, with status
`PREPARED_NOT_RUNTIME_QUALIFIED_NOT_APPLIED`. It is not an image-only updater
release. Before promotion, qualify new claims and an immutable engine pin,
stage the complete tuple without mounting active production asset claims,
verify imported image bytes, run the site's target preflight and server dry run,
then review the UID, resource-version and full-spec guarded atomic patch.
Runtime, HTTPS, exports, agent access and collaboration reconnection still need
acceptance. Any rollback must preserve new user writes. Automated evidence
production and promotion remain separate work; this command does not deploy.

### Plan a prepared release on new persistent claims

Once the new claims have been independently qualified and their staging Pod has
been retired, `scripts/plan-private-cohort.py` turns the prepared cohort and
reviewed resource captures into one atomic patch for the existing Deployment.
It runs locally with Python 3.10 or newer, without installing dependencies or
contacting the cluster. It creates a new protected directory containing only
`private-cohort.plan.json`:

```sh
python3 scripts/plan-private-cohort.py \
  --evidence /protected/private-plan-evidence.json \
  --reviewed-evidence-sha256 REVIEWED_PLAN_EVIDENCE_SHA256 \
  --out-dir /protected/new-private-plan
```

The plan has status `PLANNED_FROM_CAPTURES_NOT_DRY_RUN_NOT_APPLIED`. Its patch
tests the Deployment UID, resource version and entire previous spec before
replacing the selected server image, shell claim, pack claim, immutable pin
ConfigMap and existing engine/shell source annotations. If the existing
`lolly.tools/shell-release` annotation is present, it must match the accepted
previous release; the planner replaces it with the preparer's actual
`release-` ID. It does not add an absent annotation. Data claims, secret
references, sidecars, security settings, labels and every other spec field are
preserved. The inverse tuple is a reference for a new rollback review, not an
executable rollback.

The portable v1 planning envelope uses these fields. Every file reference is
`{ "path": "captured-file.json", "sha256": "REVIEWED_SHA256" }`, with paths
relative to the envelope directory or absolute canonical paths. Inputs must be
bounded regular files, without symlink paths or group/other write permission.

| Field | Required evidence |
| --- | --- |
| `version` | Integer `1`. Unknown fields or versions refuse. |
| `cohort` | The unchanged `cohort.prepared.json` from the offline preparer. |
| `previous` | The exact previous-cohort input bound by that prepared output. |
| `deployment` | A fresh captured Deployment with the same UID and full before-spec. Its resource version may advance. |
| `enginePin` | The exact engine-pin bytes already bound to the prepared cohort. |
| `resources` | Version `1`, captured `namespace`, a `resources` list, and a complete namespace `pods` PodList without pagination. |
| `stage` | Version `1` matched-stage report described below, with original proof references. |
| `mounts` | Explicit `container`, `shellVolume`, `packVolume`, `pinVolume`, `shellPath`, `packPath`, `pinPath` and single-file `pinKey` selectors. |

Keep the preparer's CLI output unchanged. Its `reviewedEvidenceSha256` binds
the original preparation envelope recorded in `evidence`. The planner rechecks
those bytes and the source, profile, image, pins, manifests and selected tuple.
Unknown output fields refuse; removing this field or restamping the output is
not part of the CLI workflow.

Capture the complete Pod inventory through the namespace API so its kind and
resource version remain intact:

```sh
kubectl get --raw /api/v1/namespaces/YOUR_NAMESPACE/pods > /protected/pods.json
```

Review the response before adding it to the resource facts. It must be a
`PodList` with a nonempty resource version and no pagination; a generic `List`
from another command does not meet this contract. Preserve that original
response rather than supplying a kind or resource version yourself.
If the API omits item type fields, preserve the raw response and create a
separately reviewed projection that adds only `apiVersion: v1` and `kind: Pod`
to those items. Keep every original item field and the outer list metadata.
The planner requires the explicit item types; it does not infer them.

Resource facts include every active and candidate PVC, their backing PVs, and
the old/new pin ConfigMaps with real UID and resource version. Include all
namespace Pods, including completed Pods; the planner does not infer that a
historical Pod released its mounts. Claims must be Bound, single-owner
`ReadWriteOnce` filesystem volumes. Their PV claim references must match the
exact namespace, name and claim UID. Candidate claims and pin must be absent
from the current Deployment and all captured Pods.

This first contract supports CSI PVs with explicit driver/volume handles, or
local/hostPath PVs on one explicit hostname node affinity. It rejects duplicate
backing identities, equal or parent/child local paths, and ambiguous node scope.
The serving and retired staging Pods must match that local node. Active direct
hostPath, inline CSI, ephemeral or other unreviewed storage sources refuse;
they cannot be proved isolated by this PVC contract. PVC access modes, node
affinity and backing-path strings are captured declarations. Storage-controller
trust, filesystem aliases and actual provider isolation remain part of the
operator's review.

The `stage` report has status `ISOLATED_COHORT_ACCEPTED_AND_RETIRED`. It binds
the exact `sources`, `image`, `enginePinSha256`, `engineVersion`, `coreVersion`
and `catalog` from preparation. Its `shell` and `rawPack` repeat the complete
prepared summaries and add `claim`/`claimUID`. Its captured `pod` must have
consumed both full candidate trees and the selected pin. Its explicit `mounts`
contain `shellPath`, `packPath` and `pinPath`; those reviewed staging paths may
differ from the serving paths. The pin uses the same `pinKey` subPath. Staging
uses one non-root container with a read-only root filesystem, no added
capabilities, RuntimeDefault seccomp, no privilege escalation, no token, service
links, external environment, init/ephemeral containers or image pull secrets.
The image must already be imported (`imagePullPolicy: Never`). Volumes are
limited to the two new claims, selected pin and ephemeral `emptyDir` storage.

The stage report's `retirement` records `podUID`, `policyUID`, and true
`podAbsent`, `policyAbsent`, `mountsReleased` facts. `originalEvidence` binds
three to sixteen original content, runtime and retirement proof files by path
and SHA256. Preserve failed attempts and their original reports when producing
this adapter. The planner checks bindings; it does not execute the stage oracle,
authenticate receipt origins, inspect the live cluster, perform a server dry
run or establish production runtime acceptance. A complete synthetic example,
including actual offline-preparer output, is in
`tests/test_plan_private_cohort.py` and runs in ordinary CI under normal and
optimized Python.

Before applying, the site operator must refresh target and resource guards,
verify the complete Pod inventory, fence candidate writers, review admission
with a server dry run, and serialize the atomic patch. Owning runtime, signed
catalog, HTTPS, exports, agents and reconnect checks still follow publication.
New claim provisioning, evidence adapters, applying this plan and unattended
main-following remain separate work. Never mount an active asset PVC in staging;
stream a read-only snapshot through its owning Pod into the new claim instead.

## Container pulls in CI

Ordinary CI and the disposable PostgreSQL backup/restore drill pull their pinned
Postgres 17 service from the [Docker Official Images collection on ECR Public](https://gallery.ecr.aws/docker/library/postgres).
Packaging CI uses a [BuildKit registry mirror](https://docs.docker.com/build/buildkit/toml-configuration/)
for Docker Hub, preserving the reviewed Node digest pins in both Dockerfiles.
The packaging runner starts official BuildKit **v0.33.1** from its checksum-pinned
[GitHub release](https://github.com/moby/buildkit/releases/tag/v0.33.1), using its
bundled `runc` and the [Buildx remote driver over a local Unix socket](https://docs.docker.com/build/builders/drivers/remote/).
This avoids the Docker daemon's separate `moby/buildkit` bootstrap pull, which runs
before a BuildKit mirror can help. `scripts/ci-buildkit.sh` keeps the release,
daemon, socket, logs and build state under `RUNNER_TEMP`; verifies the archive,
source version and a ready OCI worker; and stops only its exact owned daemon in
an always-run cleanup step. It uses the ephemeral Ubuntu packaging runner's
existing `sudo` capability, installs no system tools and exposes no TCP listener.
The helper is for this CI packaging job, not an instance deployment command.

These routes reduce shared-runner Docker Hub dependencies without adding
registry credentials. Container health, the complete tests, real worker export
qualification and artifact verification still run. A mirror is a download route;
it does not establish an image signature or authorize production promotion.

This affects CI downloads only. Production storage, services and deployment image
choices remain configured by each instance. Operators using a private mirror can
adapt the workflow's registry route while keeping the same reviewed digest pins.

## Prepare a release from retained CI artifacts

`scripts/prepare-paired-release.py` prepares the updater's existing version-2
release JSON from local qualification files. Select the Work server, public web
image, or both. Work-only preparation does not invoke the frontend WebGPU gate.
Public-web preparation invokes Lolly's maintained gate with explicit web scope
at the exact clean source. Missing qualified browser rows refuse preparation;
pending native rows keep native releases held. Main source alone is
not a qualified frontend release.

The command makes no Kubernetes, registry or provider requests. It does not build,
download, import, publish or deploy an image. It writes one new mode-600 release
file and prints its canonical hash. The updater still performs fresh identity,
current-image, protected-spec and admission checks when making the actual plan.

```sh
python3 scripts/prepare-paired-release.py \
  --evidence /protected/preparation-evidence.json \
  --reviewed-evidence-sha256 SHA256_OF_REVIEWED_EVIDENCE_FILE \
  --existing-public-pin-sha256 CANONICAL_SHA256_OF_EXISTING_PUBLIC_JWK \
  --release-out /protected/prepared-image-release.json
```

Omit the public-pin argument for Work-only preparation. The evidence object has
`version: 1`, `target` and `expectedImages`. Every file reference is exactly
`{"path": "/protected/local-file", "sha256": "64 lowercase hex digits"}`;
relative paths resolve against the evidence file. `target` references an existing
updater version-2 target. `expectedImages` maps the selected `work` and/or
`public-web` components to their current digest references. Each selected target
must own exactly one regular container; additional owned init images are preserved.

For each selected source, include `work` or `lolly`, with exactly `root`, `source`,
`repository`, `main`, `ciRun` and `ciJobs`. `root` is the clean isolated checkout,
`source` its full commit and `repository` its GitHub `owner/name`. The three file
references retain the actual GitHub main-ref, normal-CI run and complete job API
responses, respectively. Capture jobs from the exact `/attempts/N/jobs` endpoint;
do not combine reruns. The command verifies push/main, own repository, successful
completion, exact source/attempt and complete job inventory. Only the existing
`verified instance shell` skip is accepted in normal CI.

Work additionally needs `expectedEnginePin`, `workArtifact` and
`workArtifactMetadata`. The pin references the separately reviewed existing
private `engine-pin.json`; the candidate must preserve its full core, engine and
schema contract. The other files are the original `qualified-server-COMMIT`
GitHub artifact ZIP and its artifact API response. The command checks the ZIP
against GitHub's recorded digest, the OCI transport checksum, manifest/config and
every blob and uncompressed layer digest, platform, source label, and the actual
image's `/app/engine-pin.json`. It never imports the CI's mutable image alias.

Public web additionally needs `candidateRun`, `candidateJobs`, `webArtifact`,
`webArtifactMetadata`, `normalSourceArtifact` and `normalSourceArtifactMetadata`.
These are the actual `deployment-suse.yml` candidate run/jobs and the original
`public-candidate-web-receipts-attempt-N` and `normal-main-ci-source-attempt-N`
ZIPs and artifact API responses. The source artifact binds the candidate to the
exact successful normal CI run and attempt. Web receipts bind the published digest,
actual signed-catalog verification, boot result and existing public JWK. The public
and private engines may differ: updating the public shell does not replace the
private instance's mounted shell, pack or engine pin.

**Offline custody is the trust boundary.** Obtain the API responses and original
ZIPs through authenticated GitHub reads, retain the original artifact digests,
and review their hashes and source identities before pinning the evidence file.
This command verifies that retained custody; it does not authenticate a local JSON
file as GitHub, independently rerun the catalog cryptography, verify an OCI image
signature, or establish that an old main-ref snapshot is still current. A
self-created receipt or `signatureVerified` flag is not substitute evidence.
Refresh main and qualification snapshots immediately before preparing a candidate,
and retain its normal registry/signature/SBOM qualification before promotion.
There are no production credentials or private signing keys in these inputs.

Private shell/pack image promotion is explicitly unsupported by this command.
The current maintained CI formats do not produce a qualified paired private
shell/pack artifact. Existing PVC content requires a separately reviewed one-time
conversion to the chart's per-Pod `emptyDir` copy topology before routine init-image
updates can replace it. Never run a copy init container against the active PVC.
Until that conversion and paired CI binding are qualified, use the reviewed PVC
workflow below. A Work server update leaves all mounted content unchanged.

## Produce and review an application-only plan

Create a release file with one or more explicitly owned components:

```json
{
  "version": 1,
  "updates": [
    {
      "component": "work",
      "expectedImage": "registry.example/lolly-work@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "image": "registry.example/lolly-work@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    }
  ]
}
```

Both images must be digest pinned. `expectedImage` is the existing qualified
image, so a concurrent release cannot be silently overwritten. If the desired
image is already running, the component is recorded as unchanged. Planning
performs Kubernetes reads and a server-side dry run; it makes no cluster writes:

```sh
python3 scripts/app-update.py \
  --target /protected/production-target.json \
  --release /protected/reviewed-release.json \
  --plan-out /protected/app-update-plan.json
```

Review the component, namespace, Deployment UID, selected kind/name, before/after digest,
resource version and the displayed JSON Patch. Only the selected named images
may be replaced. The helper binds the rest of the Deployment spec to a protected
hash, including secrets, volumes, PVC references, other containers, resources,
security, selectors, replicas and strategy. It rejects a server-side admission
change to those fields. Raw Kubernetes resources, Secret contents and stderr
responses are not printed or written into the plan.

The displayed `reviewedPlanSha256` hashes canonical JSON, rather than the file's
whitespace. Copy that value after reviewing the plan. The helper refuses to
overwrite an existing plan or receipt file. Applying requires an explicit flag:

```sh
python3 scripts/app-update.py \
  --target /protected/production-target.json \
  --apply /protected/app-update-plan.json \
  --reviewed-plan-sha256 COPY_REVIEWED_PLAN_SHA256 \
  --receipt-out /protected/app-update-receipt.json
```

Apply validates all selected resources and server-side dry runs before the first
write, then rechecks identity immediately before each patch. Each patch includes
Kubernetes JSON `test` operations for Deployment UID, resource version, container
name and current image. If a controller or another operator changes the resource
version after review, make and review a new plan. The helper waits for every
changed Deployment, verifies its image and full replica readiness, then checks
its configured HTTPS health URLs. Extend `--rollout-timeout` from the default
180 seconds up to 1800 seconds for an intentionally slower deployment.
Python uses its standard trusted CA configuration. If an operator machine's
Python installation lacks system trust, point `SSL_CERT_FILE` or `SSL_CERT_DIR`
at the existing trusted system CA bundle, for example
`SSL_CERT_FILE=/etc/ssl/cert.pem` on macOS. Certificate and hostname verification
remain enabled; there is no insecure TLS option.

## Release ownership, rollback and limits

Coordinate concurrent operators. A set of multiple application patches is not an
atomic transaction. If a later patch, rollout or health check fails, earlier
successful patches remain applied; the helper reports failure and performs no
automatic rollback. Its phase output identifies each successfully patched
component. Structured failure output includes confirmed updates, every patch
attempt and the failed phase. A transport failure can happen after the API
committed its last patch, so inspect all patch attempts, not only confirmed
responses. Inspect those named resources, preserve any new data and decide the
next reviewed release. Do not respond by replaying a full infrastructure install.

For an application-only rollback, create a new release with `expectedImage` set
to the current digest and `image` set to the retained previous digest, then
produce and review a new plan. Do not use `rollout undo` against unknown revision
history, and do not roll back a database automatically. Database migrations,
engine/shell/catalog compatibility changes and data-bearing changes need their
own backup, migration and rollback review before releasing the application.
`node scripts/classify-migrations.ts --only <pending files>` reports whether
each pending migration is additive or needs maintenance review (see
`CONTRIBUTING.md`, "Database migrations"). Setting `LW_MIGRATE_EXPECT` on the
migration Job to the reviewed `sha256:` manifest makes it refuse any other pending
set or changed file contents. Use the manifest form for deploys: a list of names is
not bound to file contents. An empty value refuses every boot, so never set it to
`""` on a long-lived Pod.

This narrow helper does not update Helm's stored release values or a GitOps
controller's desired image. Record the same reviewed digest in your maintained
environment values/release record, and coordinate any reconciler before applying
an image patch. Otherwise a later Helm upgrade or reconciliation could restore
the old image. Keep infrastructure upgrades as a separate reviewed operation.

## Publish mounted shell and tool content separately

An image update changes files baked into that image. A volume mounted over those
files keeps its existing contents. Inspect the Deployment's `volumeMounts`,
`volumes` and configured `instance.shellDir` / `instance.pack` before choosing the
release path. Work's `/admin` console is baked into its server image. A mounted
Lolly web shell or private tool pack is a separate release input. The public
Lolly `deploy/docker/web.Dockerfile` bakes the signed shell/tools/catalog into its
image, but model data mounted over `/models` remains separate.

Use Lolly's signed `pnpm run build:web:release` / `deploy/docker/web.Dockerfile`
workflow from an isolated checkout with the intended profile and existing
catalog signing-key/public-pin pair. The signing key is a BuildKit secret, never
an image argument or copied file. Follow
[Lolly's signed web-image guide](https://github.com/lolly-tools/lolly/blob/main/deploy/docker/README.md).
For a Work instance pack, materialize and inspect its matching profile:

```sh
node scripts/build-instance-pack.ts \
  --lolly /isolated/qualified-lolly-checkout --profile suse \
  --out /protected/new-instance-pack
node scripts/inspect-pack.ts /protected/new-instance-pack
```

`build-instance-pack.ts` records the source commit and initialized submodule
commits, refuses dirty source by default and validates the resulting real files
against the vendored engine. Server per-caller signing remains responsible for
the served tool index. Preserve the configured signing key, verification pin,
engine contract, brand state and source-reference compatibility. A changed
engine pin or Work configuration needs its own reviewed release.

For new installations, the existing chart supports immutable `shell.image`
and `pack.image` references with per-Pod `emptyDir` copies. Build the shell image
with `/shell/index.html` and the pack image with the tree under `/pack`; set
`shell.enabled: true`, `shell.type: emptyDir`, `shell.image`, `pack.type: emptyDir`
and `pack.image`, matching the configured mount paths. Pin both images by digest.
See [SMALL-SUSE.md](SMALL-SUSE.md) and the copy-init-container contracts in
`values.yaml`. Updating those init images is a separately reviewed application
Deployment change. Version 2 of the image-only helper can update their existing
image pins together; it never changes volume configuration. Never use a copy
init container to overwrite an active shared PVC.

Qualify the server, shell and pack as a compatible release before using this
path. Run `inspect-pack.ts` against Work's actual vendored engine: a changed
engine floor can require a new Work image, not just a new frontend. Changing a
reported engine-pin ConfigMap does not replace the engine that Work executes.
Preserve catalog signatures, source provenance and the normal browser/native
release qualification. Following a reviewed main commit does not waive these
checks or automatically deploy it.

Keep previously published hashed shell assets and their dependency closure in
the new content image for your retention window. Work serves the current shell
directory; it does not fall back to the old Pod, image or PVC when an existing
tab requests a lazy chunk. Verify previous asset hashes, refuse same-path/different-byte
collisions, and retain the new index/catalog/signature as the active release.
Check an existing tab's lazy imports and collaboration reconnect after rollout.
Retain previous digest references for a new reviewed image-only rollback.

Prepare this retention locally with `scripts/retain-shell-assets.ts`. Start from
a separately verified previous-shell snapshot and a qualified new signed shell;
use their independently reviewed full-shell IDs from `scripts/shell-release-id.ts`.
Keep both input trees and output parents exclusively owned and unchanged while the command runs.
The output directory and separate receipt path must not exist, and their parent
directories must already exist without symbolic links:

```sh
node scripts/retain-shell-assets.ts \
  --candidate /protected/qualified-new-shell \
  --expected-candidate-id "$REVIEWED_CANDIDATE_SHELL_ID" \
  --previous /protected/verified-previous-shell-snapshot \
  --expected-previous-id "$REVIEWED_PREVIOUS_SHELL_ID" \
  --out /protected/prepared-new-shell \
  --receipt-out /protected/prepared-new-shell.receipt.json
```

The command copies the new shell into a new local directory, then retains every
regular file under the previous `_app/`. Identical paths deduplicate; conflicting
bytes, overlapping trees, symbolic links and changed inputs refuse preparation.
The new index, catalog, signature, tools, service worker and precache stay unchanged.
The mode-600 receipt binds both input inventories, retained/copied files and the
resulting shell ID; keep it outside the shell tree. A refusal removes only output
whose ownership still matches. `partialOutput: true` means output remains or its
location/ownership is uncertain: quarantine it for review rather than publishing or overwriting it.

This covers bundled `_app` dependencies only. ORT, models, fonts, catalog resources,
actual prior-tab lazy imports and collaboration reconnect still need separate
checks. The receipt reports no runtime qualification or promotion. It does not
build or sign a release, waive Lolly's frontend release gate, change production
pins, create claims or replace the compatible engine/shell/pack release review.

### Existing PVC installations: a reviewed single-volume promotion

This maintained manual workflow changes only the owned application's shell or
pack claim. It does not provision cloud infrastructure. There is currently no
generic automated PVC-content promoter. Site-specific historical migration
scripts are not a reusable release command.

1. Build and qualify the signed shell/pack outside production. Create a distinct
   candidate PVC in the application's namespace and populate it with a bounded
   candidate-only staging Pod. Never mount the active PVC in that Pod: SELinux
   may relabel it even read-only. If previous content is needed, stream a read-only
   snapshot through the existing owning application Pod into the separate claim.
2. Verify the candidate's exact source/content hashes, signatures, pin and engine
   compatibility. For a shell release, retain and verify previously published
   hashed JavaScript chunks so existing tabs can still fetch them. Record the
   candidate PVC UID and release evidence. Stop the staging Pod before promotion;
   leave the qualified candidate Bound and the previous claim retained.
3. Run the site's production preflight. Using the same explicit kubeconfig and
   context as the application target, verify cluster/node/namespace and Deployment
   UIDs. Capture the current Deployment resource version, owned volume index and
   current claim name/UID. Verify the owned application container mounts this
   volume read-only. Keep any resource snapshots in a mode-600 operator directory;
   they can contain configuration and must not be printed or committed.
4. Verify that the new PVC still has the reviewed UID, is Bound, is a filesystem
   volume and is in that namespace. Query active Pods server-side with
   `--field-selector=status.phase!=Succeeded,status.phase!=Failed`; refuse if any
   references the candidate claim. Include deleting Pods until they terminate.
   Review controllers/jobs for future candidate mounts, and coordinate exclusive
   ownership. Do not force-detach a claim or relax SELinux/security settings.
5. Prepare the exact JSON Patch below with the reviewed values. Server-side dry
   run it, then compare the before/after Deployment specs with only this claim
   name normalized. Every other field must match, including other claims, images,
   secrets, security, replicas, resources, selectors and strategy. Reject admission
   changes outside that one claim. Review the patch and content evidence together.
6. Immediately before apply, repeat the identities, candidate UID/Bound status and
   active-mount checks. Apply this same reviewed JSON Patch, then wait for the
   existing Deployment's rollout and verify the new claim and Ready replica.
   Do not run a full-chart apply or restart unrelated components. Kubernetes can
   guard the Deployment atomically, but a PVC check and Deployment patch are not
   one transaction; keep candidate-PVC writers and deletion controllers fenced.
7. Validate normal HTTPS UI, signature loading, exports and a previously open tab's
   lazy chunks. Test collaboration/reconnect and durable project/asset visibility.
   Retain the previous claim and release evidence. A failure leaves any successful
   patch applied; choose a fresh reviewed forward fix or rollback.

The patch is deliberately one `replace`; all preceding operations are tests:

```json
[
  {"op":"test","path":"/metadata/uid","value":"REVIEWED_DEPLOYMENT_UID"},
  {"op":"test","path":"/metadata/namespace","value":"REVIEWED_NAMESPACE"},
  {"op":"test","path":"/metadata/resourceVersion","value":"FRESH_RESOURCE_VERSION"},
  {"op":"test","path":"/spec/template/spec/volumes/2/name","value":"pack"},
  {"op":"test","path":"/spec/template/spec/volumes/2/persistentVolumeClaim/claimName","value":"previous-qualified-pack"},
  {"op":"replace","path":"/spec/template/spec/volumes/2/persistentVolumeClaim/claimName","value":"new-qualified-pack"}
]
```

The example index `2` and volume name `pack` are placeholders, not discovery rules.
Use the actual unique named volume; shell promotion uses its own index/name. A
stale resource version refuses; regenerate and review the patch. Through the
authorized kubectl route, the bounded mutation is:

```sh
kubectl --kubeconfig /protected/production.kubeconfig \
  --context reviewed-production-context --namespace reviewed-namespace \
  patch deployment reviewed-application --type=json \
  --patch-file /protected/reviewed-asset-patch.json --dry-run=server
# After the checks and review above, repeat with only --dry-run=server removed.
```

For rollback, verify the retained previous PVC's UID and contents, recapture the
Deployment resource version and prepare a new one-claim patch whose tested current
claim is the promoted claim. Preserve new project/database writes. Never copy
old files over the current live claim or undo a database to roll back a shell.

Test the updater locally without a cluster:

```sh
python3 tests/test_app_update.py
python3 -O tests/test_app_update.py
python3 tests/test_app_update_v2.py
python3 -O tests/test_app_update_v2.py
node --test tests/app-update.test.ts
```

The Node test is part of the normal `pnpm test` suite. It requires `python3` on
the test runner. The negative cases cover wrong identities, unowned components,
unpinned images, protected changes, server admission changes, stale versions and
applying without an exact reviewed plan. Version 2 adds mixed regular/init slots,
atomic patches, selected-init storage refusals and partial multi-Deployment
failure receipts. Tests use synthetic Kubernetes responses and deploy no resources.
