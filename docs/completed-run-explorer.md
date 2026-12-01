# Completed-run explorer

Status: local completed-run explorer with verified, in-page battle replays.

The completed-run explorer provides a browser interface over canonical tournament artifacts. Its API does not start, resume, cancel, or modify tournaments, and it does not query Kubernetes. Replay requests regenerate battles through the internal simulator and verify them against completed tournament evidence before displaying the local Showdown player.

An optional operator page at `/operate` uses a separate Kubernetes control API.
It is disabled by default. See [tournament controls and platform handoff](tournament-controls.md)
for enabling it, runtime configuration, permissions, recovery, and archive publication.

## Architecture and trust boundaries

```text
Browser
  ├─ HTTP assets → read-only workstation server now; Azure Blob later
  │
  │ HTTP application/API (local port-forward now; Gateway API later)
  ▼
metronome-explorer-web Deployment + ClusterIP Service
  ├─ Nginx serves the compiled React application
  ├─ /api/* is proxied to metronome-explorer-api:3001
  ├─ no PVC, ServiceAccount token, Kubernetes API permission, or cloud credential
  ▼
metronome-explorer-api Deployment + ClusterIP Service
  ├─ read-only endpoints only
  ├─ FilesystemArtifactStore boundary
  ├─ existing strict loadTournamentArtifacts validation
  └─ tournament-state PVC mounted read-only
       └─ runs/<runId>/{canonical artifacts, report.html}
```

The filesystem store is the only component that knows how artifacts are stored. A future Blob-backed store can implement the same API-facing operations without changing the browser contract. `report.html` is served only as an existing download; it is never parsed as data. Run discovery excludes missing, incomplete, malformed, identity-conflicting, or otherwise invalid runs by applying the same strict validation used by the offline report.

The filesystem catalog builds a metadata-only ordering snapshot for up to five seconds and loads canonical evidence for candidates on the requested page. The API keeps at most one full validated run in memory and checks its filesystem signature before reuse. The separate catalog summary cache holds at most 256 entries for up to 30 seconds. Filesystem summaries also require an unchanged artifact signature.

## Repository layout

| Path | Purpose |
| --- | --- |
| `explorer-api/src/artifact-store.js` | Filesystem store, path safety, strict completed-run loading, bounded filters/pagination, and report download |
| `explorer-api/src/report-projection.js` | Renderer-aligned integrity, operational-statistics, and Pod-attribution projection |
| `explorer-api/src/app.js` | Read-only HTTP routing and structured public errors |
| `explorer-api/test/` | Temporary-directory fixture tests using a copied committed completed run |
| `explorer-web/src/` | React/TypeScript dashboard and offline-report-parity tournament view |
| `explorer-web/nginx.conf` | Static serving and same-origin `/api` proxy |
| `scripts/serve-replay-assets.mjs` | Loopback-only, read-only delivery of the ignored pinned replay snapshot |
| `k8s/explorer/` | Additive Deployments and ClusterIP Services only |

## API

The optional AWS-first backend now preserves this API through
`TOURNAMENT_STORAGE_BACKEND=dynamodb`, with `DYNAMODB_TABLE_NAME`, `AWS_REGION`
and `TOURNAMENT_REPORT_BUCKET`. Filesystem mode remains the default. In database
mode, `/api/runs` requests the next bounded publication page and verifies each
new catalog manifest against its per-run publication, completion seal, and
derived documents. An unchanged manifest can reuse its cached summary for up
to 30 seconds without per-run reads. Full archive loads validate canonical results with the shared
strict validator and reuse the existing filters, sorts, query-bound cursors,
exact totals, replay inputs and cache admission. Full loads consume all their
internal database pages. Invalid catalog candidates stay private and storage outages
surface as errors. Report bytes are hash/size checked against their publication
reference.

Local imports/exports and a repeatable no-cloud verification command are in the
[AWS persistence README](aws-metronome-local-verification.md). Partial imports have
an immutable source marker and cannot be resumed by an ordinary runner. The
importer currently rejects duplicate raw result rows explicitly before writing;
source archives remain intact. Full-size database performance and actual AWS
permissions/durability remain unverified. This does not change replay asset URLs
or introduce a browser dependency on public Showdown hosts.

The initial surface is:

- `GET /api/runs?cursor=&limit=`
- `GET /api/runs/:runId`
- `GET /api/runs/:runId/standings?group=&q=&cursor=&limit=`
- `GET /api/runs/:runId/bracket`
- `GET /api/runs/:runId/matches?cursor=&limit=&q=&stage=&result=&hostname=&sort=&direction=`
- `GET /api/runs/:runId/matches/:matchId`
- `GET /api/runs/:runId/matches/:matchId/replay`
- `GET /api/runs/:runId/report`

The catalog response retains the `runs` array and adds `nextCursor`, which is
`null` at the end. Return its value as `cursor` to traverse newer-to-older pages.
Invalid candidates can leave a page short or empty while a next cursor remains.
The cursor is opaque and tied to the active storage backend. Use a run's detail
endpoint to access a known ID directly.

Standing and match cursors are opaque and bound to every active query option. The default page size is 25 and the maximum is 100. Match filters accept the bounded stage values `Group stage` and `Knockout`, result values `win` and `tie`, exact hostnames exposed by the run projection, sortable report columns, and `asc` or `desc` direction. Unknown parameters and invalid enum values are rejected. Errors use this shape and never include filesystem paths:

```json
{
  "error": {
    "code": "RUN_NOT_FOUND",
    "message": "Tournament run was not found."
  }
}
```

The API rejects non-DNS-style run IDs, malformed match IDs, unsafe symlinked run directories or artifact files, invalid cursors, oversized pages, and every non-GET API request.

## Run locally with a completed fixture

Node.js 24 is required. The committed tournament evidence is already arranged as a state root containing `runs/`, so it can be used as a read-only local fixture.

Install the existing shared validator dependency once:

```sh
cd simulator
npm ci --omit=dev --omit=optional --ignore-scripts
cd ..
```

Terminal 1 (pinned replay assets, from the repository root):

```powershell
node scripts/serve-replay-assets.mjs
```

Terminal 2 (simulator):

```sh
cd simulator
npm start
```

Terminal 3 (API):

```sh
cd explorer-api
TOURNAMENT_STATE_ROOT="$PWD/../evidence/tournaments" SIMULATOR_BASE_URL=http://127.0.0.1:3000 npm start
```

Terminal 4 (frontend):

```sh
cd explorer-web
npm ci --ignore-scripts
npm run dev
```

Open `http://127.0.0.1:5173`. Vite proxies `/api` to `http://127.0.0.1:3001`. To use another API address, set `VITE_API_TARGET` before starting Vite.

Useful checks:

```sh
curl http://127.0.0.1:3001/api/runs
curl 'http://127.0.0.1:3001/api/runs/sample-32-002/matches?limit=5&q=kyogre&stage=Knockout&sort=turns&direction=desc'
```

## Test and build

```powershell
cd explorer-api
npm test

cd ../explorer-web
npm ci --ignore-scripts
npm test
npm run build

cd ..
docker build -f explorer-api/Dockerfile -t metronome-explorer-api:0.1.0 .
$localWebTag = "local-$(Get-Date -Format yyyyMMddHHmmss)"
docker build -t "metronome-explorer-web:$localWebTag" explorer-web
```

The API image uses the repository root as its build context because it reuses the simulator's strict artifact validator. The web image uses only `explorer-web/` as its context.

The detailed offline-to-online section, interaction, and evidence mapping is recorded in the [completed-run parity checklist](completed-run-explorer-parity.md).

## Deploy only the additive local resources

Prerequisites:

- the `autoscaling-lab` namespace already exists;
- the existing `tournament-state` PVC already exists in that namespace; and
- `.local-assets/showdown/c0f6bfc-2026-10-05` contains the validated pinned
  replay snapshot; and
- the images above are available to the local cluster.

Render and apply only this milestone:

```powershell
node scripts/serve-replay-assets.mjs

# In another terminal:
kubectl kustomize k8s/explorer
kubectl apply -k k8s/explorer
kubectl -n autoscaling-lab set image deployment/metronome-explorer-web "web=metronome-explorer-web:$localWebTag"
kubectl -n autoscaling-lab rollout status deployment/metronome-explorer-api
kubectl -n autoscaling-lab rollout status deployment/metronome-explorer-web
kubectl -n autoscaling-lab port-forward service/metronome-explorer-web 8080:80
```

Open `http://127.0.0.1:8080`. No accepted baseline kustomization references
`k8s/explorer`; applying it is an explicit, independent operation. Both Services
are `ClusterIP`. The frontend mounts only an ephemeral `/tmp` and a small runtime
configuration file; the API mounts `tournament-state` read-only. Both Pods disable
ServiceAccount token automounting. The browser fetches the ignored asset snapshot
directly from the loopback server, while `/api/*` continues through Nginx to the
ClusterIP API and simulator. The snapshot is never copied into the cluster, an
image, frontend build output, or Git.

Delete only the additive workloads while preserving the imported asset PVC with:

```sh
kubectl -n autoscaling-lab delete deployment/metronome-explorer-api deployment/metronome-explorer-web
kubectl -n autoscaling-lab delete service/metronome-explorer-api service/metronome-explorer-web
```

This does not delete the namespace, persistent data, simulator, runner Jobs, HPA,
VPA, or Locust resources. A `replay-assets` PVC created by the earlier local design
is not referenced by these manifests and is intentionally left untouched.

## Verified replays

Select a recorded match and choose **Watch replay**. The in-page dialog regenerates and verifies the battle, then opens the player paused and muted. See the [verified replay guide](battle-replays.md) for controls, limits, browser checks, and deployment configuration. The API uses `SIMULATOR_BASE_URL=http://metronome-simulator` in the local Kubernetes explorer. The simulator must already be running in the namespace.

## Deferred concerns

- **Live progress:** requires an explicit incomplete-run projection and must not weaken the strict completed-run validator.
- **Run control:** start, resume, cancel, and authorization are separate control-plane work; no related endpoint exists here.
- **Azure Blob Storage:** implement a Blob artifact store behind the current boundary, including consistency, pagination, cache invalidation, and managed identity. No Azure manifest or credential is introduced here.
- **Gateway and authentication:** routing and identity policy belong to a later deployment milestone; this local milestone uses port-forwarding and ClusterIP Services only.
