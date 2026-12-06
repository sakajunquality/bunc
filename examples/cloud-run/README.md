# Sandbox runner on Cloud Run (experimental)

This example runs the [sandbox runner HTTP server](../../docs/SANDBOX_SERVER.md)
with the [unkernel backend](../../docs/SANDBOX_UNKERNEL.md) as a private Cloud
Run service. A caller with `roles/run.invoker` POSTs a job request to `/run`
and receives the result bundle as a tar archive.

Read the server's and the backend's "What this is not" sections first. In
short: the server authenticates nobody (Cloud Run IAM does), and a job runs
inside the server process, which is not an isolation boundary. The service
therefore runs as a service account with no roles, and should hold no secrets
or credentials of its own.

The image was not built as part of this change. A predecessor of this
server, with the same image layout, ran on Cloud Run once; see
[Observed once](#observed-once-on-a-dev-deployment).

## Build

From the repository root. [`Dockerfile`](Dockerfile) installs bunc's
production dependencies (including the optional `unkernel` package), fetches
the guest files with `scripts/unkernel-assets.ts` at build time (it checks
the published SHA-256 digests), and runs as the image's non-root `bun` user.
The guest Bun is linux-aarch64 whatever the host is: unkernel emulates an
aarch64 guest. [`Dockerfile.dockerignore`](Dockerfile.dockerignore) keeps
`node_modules`, `.bunc-output`, and `.env` files out of the build context.

```sh
PROJECT=your-project REGION=asia-northeast1 REPO=bunc
IMAGE=$REGION-docker.pkg.dev/$PROJECT/$REPO/sandbox-runner:dev

gcloud artifacts repositories create $REPO --project $PROJECT \
  --repository-format docker --location $REGION
docker build --platform linux/amd64 -f examples/cloud-run/Dockerfile -t $IMAGE .
docker push $IMAGE
```

## Deploy

A service account with no roles, a private service, one request per
instance, and the second-generation execution environment:

```sh
gcloud iam service-accounts create bunc-sandbox-runner --project $PROJECT \
  --display-name "bunc sandbox runner (no roles)"

gcloud run deploy bunc-sandbox-runner --project $PROJECT --region $REGION \
  --image $IMAGE \
  --service-account bunc-sandbox-runner@$PROJECT.iam.gserviceaccount.com \
  --no-allow-unauthenticated \
  --execution-environment gen2 \
  --concurrency 1 \
  --cpu 1 --memory 2Gi \
  --timeout 120 \
  --max-instances 3
```

Grant no roles to `bunc-sandbox-runner`. The CPU, memory, and instance values
are a starting point, not measured minimums: the guest's RAM (up to the
policy's 512 MiB) is allocated in the server process in addition to the
process itself. `--timeout 120` covers setup, run, and finalization deadlines
under the default policy (at most 65 s) plus transfer.

Allow the calling identity, and only it, to invoke the service:

```sh
gcloud run services add-iam-policy-binding bunc-sandbox-runner \
  --project $PROJECT --region $REGION \
  --member serviceAccount:CALLER@$PROJECT.iam.gserviceaccount.com \
  --role roles/run.invoker
```

To let jobs use the experimental [network proxy](../../docs/SANDBOX_UNKERNEL.md#network-proxy),
add `--args=--allow-network`. The proxy refuses addresses that are not public
IPv4, so it does not reach the metadata server; the server process itself
still can.

## Call it

```sh
URL=$(gcloud run services describe bunc-sandbox-runner --project $PROJECT \
  --region $REGION --format 'value(status.url)')
curl -sS -o bundle.tar -D - \
  -H "Authorization: Bearer $(gcloud auth print-identity-token)" \
  -H "Content-Type: application/json" \
  --data-binary @examples/execute/request.json "$URL/run"
mkdir bundle && tar -xf bundle.tar -C bundle && cat bundle/result.json
```

Cloud Run's default HTTP/1 path does not pass a client disconnect on to the
container, so a job whose caller gives up keeps running until its own
`timeoutMs` (plus setup and finalization) ends it; choose `timeoutMs` with
that in mind. Do not retry blindly after a timeout or a `5xx`: the job may
have run, and may still be running. Only the `4xx` answers,
`503 SHUTTING_DOWN`, and `503 UNHEALTHY` mean it did not run. `--use-http2` is not an option for this
image: it needs cleartext HTTP/2 in the container, which `Bun.serve` (Bun
1.4.4) does not speak.

The `X-Bunc-Outcome` response header carries the outcome. A `429` means the
instance is busy; Cloud Run with `--concurrency 1` normally routes the request
to another instance or queues it instead. The ID token's audience must be the
service URL; `gcloud auth print-identity-token` for a user account is enough
for a manual test. Paths ending in `z`, such as `/healthz`, may be reserved by
Cloud Run's front end, so do not rely on calling `/healthz` from outside.

## Variant: no egress

Without `--allow-network`, jobs have no network interface, but the server
process can still reach the internet. To deny that too, send all of the
service's egress into a VPC network whose firewall denies it, with Direct VPC
egress:

```sh
gcloud compute networks create bunc-runner --project $PROJECT --subnet-mode custom
gcloud compute networks subnets create bunc-runner --project $PROJECT \
  --network bunc-runner --region $REGION --range 10.8.0.0/26
gcloud compute firewall-rules create bunc-runner-deny-egress --project $PROJECT \
  --network bunc-runner --direction EGRESS --action DENY --rules all \
  --destination-ranges 0.0.0.0/0 --target-tags bunc-sandbox-runner --priority 100

gcloud run deploy bunc-sandbox-runner --project $PROJECT --region $REGION \
  --image $IMAGE \
  --service-account bunc-sandbox-runner@$PROJECT.iam.gserviceaccount.com \
  --no-allow-unauthenticated --execution-environment gen2 --concurrency 1 \
  --cpu 1 --memory 2Gi --timeout 120 --max-instances 3 \
  --network bunc-runner --subnet bunc-runner \
  --network-tags bunc-sandbox-runner --vpc-egress all-traffic
```

Keep Private Google Access off on that subnet. The metadata server is not
subject to VPC firewall rules and stays reachable, which is why the service
account has no roles. The network proxy cannot work in this variant: do not
combine it with `--allow-network`. This variant was not verified as part of
this change.

## Observed once on a dev deployment

These numbers come from one session with a predecessor of this server on
Cloud Run gen2 (x64 host), 16 jobs. They are not guarantees or benchmarks.

- `prepareMs` (boot through program start) was 1.4 to 3.2 s per job, mostly
  1.6 to 2.0 s; a `console.log` job had `executeMs` of about 0.2 s.
- A loop of 5×10⁷ additions took about 2.5 s inside the guest.
- The server process was about 430 MiB resident after several jobs.
- A timeout (`timed_out`/`DEADLINE`), an OOM kill with a 192 MiB guest
  (`resource_exhausted`/`OOM_KILL`), a proxied request to an allowlisted host,
  a refused request to a host outside the allowlist, and a refused request to
  the metadata server (a link-local address) behaved as documented for the
  backend.
