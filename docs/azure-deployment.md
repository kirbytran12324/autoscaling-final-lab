# Azure deployment reference

Use this manual AKS and ACR reference after the corresponding checkpoint in
the [learning plan](azure-learning-plan.md). Use PowerShell from the repository
root with Azure CLI, kubectl, Git, and Python. Run the existing evidence scripts
in Bash. AWS Terraform remains the repository's primary infrastructure path.

## What changes when leaving the local cluster

| Local assumption | Azure replacement | Reference |
| --- | --- | --- |
| Docker Desktop supplies images to workers | ACR images accessible through the kubelet managed identity | Image entries in each Azure overlay |
| Default local filesystem StorageClass | Explicit Azure Disk for live state; Azure Files for completed exports | `azure/runner/state.yaml`, `azure/app/archive.yaml` |
| RWO plus operational singleton discipline | RWOP disk plus one Job and replacement only after failure | `azure/runner` |
| Locust targets `autoscaling-lab` DNS | Locust and simulator share `metronome-azure` namespace | `azure/load-test` |
| Local Metrics Server TLS workaround | AKS-managed metrics service | No addon installation in Azure overlays |
| Local node capacity is fixed | VM pool capacity, optionally cluster autoscaler | Configure AKS separately |
| Workstation access by port-forward | Keep port-forward initially; optional Gateway API later | `azure/gateway` |
| Loopback replay asset server | Versioned, read-only Azure Blob snapshot URL in runtime ConfigMap | `azure/app/explorer.yaml` |
| Argo CD owns local dev/prod environments | Manual Azure promotion first; choose one owner later | Existing local GitOps files remain separate |

`k8s/azure/app` deploys simulator + HPA + explorer API/web + archive PVC.
It creates no runner, load test, or external endpoint. `runner`, `load-test`,
`import`, `export`, and `gateway` are independent, opt-in overlays that assume
the app namespace exists.

## Account and resource group

Install the Azure CLI yourself, sign in, select your subscription, and inspect
the selected account. Choose a region and globally unique lowercase ACR name.
Create a budget alert before paid resources. A budget alert does not cap spend.

```powershell
az login
az account list -o table
az account set --subscription '<your-subscription-id>'
az account show -o table

$labRegion = 'southeastasia'
$labGroup = 'rg-metronome-learning'
$labCluster = 'aks-metronome-learning'
$labRegistry = '<your-unique-acr-name>'
az aks get-versions --location $labRegion -o table
az group create --name $labGroup --location $labRegion
az acr create --resource-group $labGroup --name $labRegistry --sku Basic --admin-enabled false
$labLoginServer = az acr show --name $labRegistry --query loginServer -o tsv
```

The starting instructions use a registry with ordinary RBAC permissions.
If choosing ACR's ABAC repository-permission mode, follow its supported role
assignment workflow rather than assuming `--attach-acr` is sufficient.

## Promote a verified release by digest

Select the commit, run ID, and attempt of a successful main-branch **Publish
Verified Images** workflow. Download its `verified-release-*` artifact to
`.validation/release.json`. Prepare the overlay from that release record before
copying any images. Use a new directory for each reviewed release plan.

```powershell
$labRevision = '<reviewed-release-commit>'
$labReleaseRun = '<reviewed-workflow-run-id>'
$labReleaseAttempt = '<reviewed-workflow-attempt>'
$labReleaseRecord = '.validation/release.json'
$labReleaseDirectory = ".validation/azure-$labRevision"
$labReplayAssetBaseUrl = 'https://<storage-account>.blob.core.windows.net/replay-assets/c0f6bfc-2026-10-05/'
python scripts/prepare-azure.py --registry $labLoginServer --release-record $labReleaseRecord `
  --commit $labRevision --run $labReleaseRun --attempt $labReleaseAttempt `
  --asset-base-url $labReplayAssetBaseUrl --output $labReleaseDirectory
if ($LASTEXITCODE -ne 0) { throw 'Invalid release or overlay inputs' }
$labAzureDirectory = "$labReleaseDirectory/k8s/azure"

$labRelease = Get-Content -Raw $labReleaseRecord | ConvertFrom-Json
foreach ($component in @('simulator','explorer-api','explorer-web','load-test')) {
  $source = $labRelease.images.$component
  $tag = "metronome-${component}:${labRevision}"
  $expectedDigest = $source.Split('@')[1]
  az acr import --name $labRegistry --source $source --image $tag
  $actualDigest = az acr manifest show-metadata --registry $labRegistry --name $tag --query digest -o tsv
  if ($LASTEXITCODE -ne 0 -or $actualDigest -ne $expectedDigest) { throw "Unverified ACR digest: $component" }
}
```

For a private GHCR source, use the registry's supported ACR import
authentication. A retry can reuse a pre-existing ACR tag once its digest is
verified. Stop on a mismatch and review the repository before deployment. The
runner overlay derives `SIMULATOR_IMAGE` from its rendered digest reference.
[ACR import by digest](https://learn.microsoft.com/en-us/azure/container-registry/container-registry-import-images).

## Create the small AKS cluster

Use a supported regional Kubernetes version and Linux workers. The example
uses two four-vCPU workers so shared system workloads, explorer memory, and
simulator replicas have room; it is a learning baseline, not a cost-optimized
production recommendation. Check quota and pricing for the selected region
and SKU before running it.

```powershell
az aks create --resource-group $labGroup --name $labCluster --tier free --node-count 2 --node-vm-size Standard_D4s_v5 --os-sku AzureLinux3 --enable-managed-identity --attach-acr $labRegistry --network-plugin azure --network-plugin-mode overlay --generate-ssh-keys
az aks get-credentials --resource-group $labGroup --name $labCluster
kubectl config current-context
kubectl get nodes -o wide
kubectl get storageclass
kubectl top nodes
```

Creating AKS with ACR integration requires permission to assign its pull role.
Inspect the managed node resource group and identities in the portal. The
overlay expects `managed-csi-premium` and `azurefile-csi`. AKS already provides
Metrics Server and CSI drivers; do not apply the local insecure Metrics Server
addon. VPA is not required for the first cloud deployment.

## Prepare, render, then deploy

Use the prepared overlay and confirm its images match the verified ACR digests
before the server-side dry run. Keep the previous verified overlay for rollback.

```powershell
kubectl kustomize "$labAzureDirectory/app"
kubectl apply --dry-run=server -k "$labAzureDirectory/app"
kubectl diff -k "$labAzureDirectory/app"
# kubectl diff returns 1 when it finds expected differences.
kubectl apply -k "$labAzureDirectory/app"
kubectl -n metronome-azure rollout status deployment/metronome-simulator --timeout=300s
kubectl -n metronome-azure rollout status deployment/metronome-explorer-api --timeout=300s
kubectl -n metronome-azure rollout status deployment/metronome-explorer-web --timeout=300s
kubectl -n metronome-azure get pods,svc,hpa,pvc
kubectl -n metronome-azure port-forward service/metronome-explorer-web 8080:80
```

Namespace creation may need to precede an initial server-side dry run because
the namespace does not yet exist. Render/review the Namespace, apply it alone,
then repeat the dry run. Visit `http://127.0.0.1:8080`. An empty archive is a
valid first result. The web proxy sends `/api/` to the API inside the same
namespace; API and simulator Services remain ClusterIP.

The API runs with a 2Gi memory ceiling because full-run validation loads large
canonical artifacts. Measure cold and warm requests before lowering it. One
replica is the initial baseline; the RWX archive permits readers on different
nodes when you later scale it. The runner remains a singleton.

The Blob snapshot and its public-read/CORS policy must already be prepared and
validated before deployment; this helper does not create or upload it. Preserve
the versioned `sprites/`, `fx/`, and `audio/` paths, MIME types, immutable cache
headers, and byte-range behavior. The asset URL is runtime configuration, so the
tested web image digest is unchanged between local and Azure environments.

## Import a committed sample export

Use the small sample first. The temporary import Pod is the only tool with
write access to the completed archive. Stage outside `runs`, validate canonical
artifacts, and rename within the share so discovery does not see a partial copy.
The API's strict validation remains authoritative.

```powershell
kubectl apply -k "$labAzureDirectory/import"
kubectl -n metronome-azure wait --for=condition=Ready pod/archive-import --timeout=300s
kubectl -n metronome-azure exec archive-import -- mkdir -p /archive/staging/runs /archive/runs
kubectl -n metronome-azure cp evidence/tournaments/runs/sample-32-002 archive-import:/archive/staging/runs/sample-32-002
kubectl -n metronome-azure exec archive-import -- env TOURNAMENT_STATE_ROOT=/archive/staging TOURNAMENT_RUN_ID=sample-32-002 node src/report-cli.js
kubectl -n metronome-azure exec archive-import -- node -e 'const fs=require("node:fs"); const source="/archive/staging/runs/sample-32-002"; const destination="/archive/runs/sample-32-002"; if(fs.existsSync(destination)) throw new Error("Export already exists"); fs.renameSync(source,destination);'
kubectl -n metronome-azure delete pod archive-import
```

Use a new run ID for future exports; never overwrite canonical completed runs.
Inspect archive events and permissions if import fails. The Azure Files CSI
driver provisions its share and platform storage authentication; this is
separate from any application credential. The application has no reason to
invent a Key Vault secret for this lesson.

## Run, export, and validate a cloud tournament

The reference runner starts a new `azure-sample-001` identity at concurrency 2.
Do not start a second writer. Resume requires the exact same run identity,
seed, image, and concurrency. Choose a new ID/seed deliberately for a new run.

```powershell
kubectl kustomize "$labAzureDirectory/runner"
kubectl apply --dry-run=server -k "$labAzureDirectory/runner"
kubectl apply -k "$labAzureDirectory/runner"
kubectl -n metronome-azure logs -f job/tournament-runner
kubectl -n metronome-azure wait --for=condition=Complete job/tournament-runner --timeout=1800s
```

After confirming completion, save logs and inspect `run-metadata.json` in the
subsequent export. Delete only the completed Job so its Pods release the RWOP
mount, then attach the read-only export Pod. Keep the PVC.

```powershell
kubectl -n metronome-azure delete job tournament-runner --cascade=foreground --wait=true
kubectl apply -k "$labAzureDirectory/export"
kubectl -n metronome-azure wait --for=condition=Ready pod/state-export --timeout=300s
New-Item -ItemType Directory -Path .validation/cloud-export/runs -Force
kubectl -n metronome-azure cp state-export:/state/runs/azure-sample-001 .validation/cloud-export/runs/azure-sample-001
kubectl -n metronome-azure delete pod state-export
$env:TOURNAMENT_STATE_ROOT = (Resolve-Path .validation/cloud-export).Path
$env:TOURNAMENT_RUN_ID = 'azure-sample-001'
node simulator/src/report-cli.js
```

The report command validates canonical completion before producing derived
HTML. Import the validated directory using the same staging/rename sequence
above, substituting `azure-sample-001`. Keep provenance and checksum records
with any evidence you retain. Do not run the Linux evidence scripts directly
in PowerShell; use their documented Bash/WSL environment and explicitly target
`metronome-azure` when adapting their namespace configuration.

## Autoscaling lesson

Deploy the opt-in load generator, port-forward its internal Service, and run
a small finite test. Observe `kubectl get hpa -w`, `kubectl top pods`, and Pod
events while Locust starts and stops. Do not expose Locust on a public gateway.

```powershell
kubectl apply -k "$labAzureDirectory/load-test"
kubectl -n metronome-azure port-forward service/metronome-load-test 8089:8089
```

When ready to study node scaling, separately enable a bounded cluster autoscaler:

```powershell
az aks update --resource-group $labGroup --name $labCluster --enable-cluster-autoscaler --min-count 2 --max-count 3
```

Node scaling is triggered by scheduling needs. Recalculate the capacity-demo
requests for these workers rather than applying the local demo unchanged.
Retain identical seeds/images/resources for controlled throughput comparisons.

## Optional gateway lesson

Use this only after the port-forwarded deployment works. The reference is an
HTTP learning example with `explorer.example.com`; edit the hostname before
rendering. Complete DNS/TLS configuration using the current Azure guide before
publishing it as a public service. This adds managed gateway replicas and a
load balancer; it is not part of the initial lab deployment.

```powershell
az aks update --resource-group $labGroup --name $labCluster --enable-gateway-api --enable-app-routing-istio
kubectl get gatewayclass
kubectl apply --dry-run=server -k "$labAzureDirectory/gateway"
kubectl apply -k "$labAzureDirectory/gateway"
kubectl -n metronome-azure get gateway,httproute
```

The reference uses the [AKS Gateway API application routing implementation](https://learn.microsoft.com/en-us/azure/aks/app-routing-gateway-api), whose current setup requires Azure CLI 2.86 or newer. Verify prerequisites and regional availability when you reach this lesson.

## Release and cleanup checks

Deploy a previous prepared revision to practice rollback. Render/diff it first;
the HPA owns simulator replicas, while runner Jobs require deliberate immutable
run identity management. Verify image references, events, readiness, `/api/runs`,
sample details, and the offline download after each deployment.

Between sessions, inspect costs and use [AKS stop/start](https://learn.microsoft.com/en-us/azure/aks/start-stop-cluster) if appropriate. Registry and storage resources remain. Preserve needed exports and inspect the dedicated lab resource group before deleting it at the end of the project.

Prepared does not mean deployed: Docker builds, AKS API validation, storage
durability checks, TLS, actual cloud resource sizing, and measured load behavior
must be verified in your chosen subscription.
