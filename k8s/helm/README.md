# Helm Chart

 Here provided the sample commands how to install this Helm chart.


## Installing the Chart

 To install the chart with the release name `my-release`:

 ```bash
 helm install --namespace [namespace] --values [values_file] my-release .
 ```

## Uninstalling the Chart

 To uninstall/delete the `my-release` deployment:

 ```bash
 helm delete my-release
 ```


## Configuration

 Configuration for each Helm sub - chart provided in `charts/{component_name}` folder.

## CI/CD (Cloud Build, gke-prod)

 Pipeline config: [`cloudbuild.yaml`](../../cloudbuild.yaml) (trigger `fusebox-backend`, europe-west1, push to `master`).

 1. **Build / Push** – images `europe-west1-docker.pkg.dev/fusebox-400604/fusebox/<component>` tagged `latest` and `$SHORT_SHA`.
 2. **Deploy** – [`k8s/helm-deploy.sh`](../helm-deploy.sh) upgrades release `fusebox-backend` (namespace `fusebox`) with this chart and `production.yaml`,
    **one component per `helm upgrade --wait`** (order: `_DEPLOY_COMPONENTS`), so services never restart all at once.
    Components not rolled yet keep their live tag. On any failure the release is rolled back to the revision it started from.
    The notifications sender must roll before the accounts and API callback receivers when introducing HMAC authentication.
    Provision `<namespace>-webhook-callback-signing-secret` in Google Secret Manager before the deployment.

 Per-component image tag: `<component>.image.tag` (falls back to `global.image.tag`).

 Server-side dry run of the deploy (no changes in the cluster; needs bash >= 4, on macOS use Homebrew bash):

 ```bash
 DRY_RUN=1 IMAGE_TAG=<short-sha> DEPLOY_COMPONENTS="notifications accounts network smart-wallets api" \
   HELM_RELEASE=fusebox-backend HELM_NAMESPACE=fusebox /opt/homebrew/bin/bash k8s/helm-deploy.sh
 ```

 Manual `helm upgrade -f production.yaml` without `--set-string <component>.image.tag=...` switches every service back to `:latest`
 (restarting all of them at once); prefer the script.
