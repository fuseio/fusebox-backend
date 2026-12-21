#!/usr/bin/env bash
# Deploys the fusebox-backend Helm release one component at a time.
#
# Each component gets its own `helm upgrade --wait`, so at most one service
# rolls at any moment instead of all of them restarting together (which
# overloads the small gke-prod node pool). Components not yet rolled keep the
# image tag that is currently live. If any step fails, the whole release is
# rolled back to the revision it was on before this run.
#
# Used by cloudbuild.yaml (Deploy step). Can also be run by hand.
#
# Required env:
#   IMAGE_TAG          image tag to roll out (Cloud Build: $SHORT_SHA)
#   DEPLOY_COMPONENTS  space-separated, in rollout order; each must match a
#                      subchart name and its Deployment name
#   HELM_RELEASE, HELM_NAMESPACE
# Optional env:
#   GKE_CLUSTER, GKE_LOCATION, GKE_PROJECT  if set, fetch cluster credentials
#   HELM_VERSION, HELM_SHA256               if set, install this helm (linux-amd64)
#   CHART_DIR (k8s/helm), VALUES_FILE ($CHART_DIR/production.yaml)
#   HELM_TIMEOUT (10m), HELM_HISTORY_MAX (20)
#   DRY_RUN=1   server-side dry run of every step; nothing changes in the cluster
set -euo pipefail

# Associative arrays need bash >= 4 (macOS /bin/bash is 3.2: use Homebrew bash).
(( BASH_VERSINFO[0] >= 4 )) || { echo "!! bash >= 4 required (running ${BASH_VERSION})" >&2; exit 1; }

: "${IMAGE_TAG:?IMAGE_TAG is required}"
: "${DEPLOY_COMPONENTS:?DEPLOY_COMPONENTS is required}"
: "${HELM_RELEASE:?HELM_RELEASE is required}"
: "${HELM_NAMESPACE:?HELM_NAMESPACE is required}"

CHART_DIR="${CHART_DIR:-k8s/helm}"
VALUES_FILE="${VALUES_FILE:-${CHART_DIR}/production.yaml}"
HELM_TIMEOUT="${HELM_TIMEOUT:-10m}"
HELM_HISTORY_MAX="${HELM_HISTORY_MAX:-20}"
DRY_RUN="${DRY_RUN:-0}"

log() { printf '==> %s\n' "$*"; }
die() { printf '!! %s\n' "$*" >&2; exit 1; }

install_helm() {
  local tmp
  tmp="$(mktemp -d)"
  log "Installing helm ${HELM_VERSION}"
  curl -fsSL -o "${tmp}/helm.tgz" "https://get.helm.sh/helm-${HELM_VERSION}-linux-amd64.tar.gz"
  echo "${HELM_SHA256:?HELM_SHA256 is required with HELM_VERSION}  ${tmp}/helm.tgz" | sha256sum -c -
  tar -xzf "${tmp}/helm.tgz" -C "${tmp}"
  install -m 0755 "${tmp}/linux-amd64/helm" /usr/local/bin/helm
  rm -rf "${tmp}"
}

if [[ -n "${HELM_VERSION:-}" ]]; then
  install_helm
fi
helm version --short

if [[ -n "${GKE_CLUSTER:-}" ]]; then
  : "${GKE_LOCATION:?GKE_LOCATION is required with GKE_CLUSTER}"
  : "${GKE_PROJECT:?GKE_PROJECT is required with GKE_CLUSTER}"
  gcloud container clusters get-credentials "${GKE_CLUSTER}" \
    --location "${GKE_LOCATION}" --project "${GKE_PROJECT}"
fi

# Refuse to start on top of an unfinished or failed release (e.g. a concurrent build).
last="$(helm history "${HELM_RELEASE}" -n "${HELM_NAMESPACE}" --max 1 -o yaml)"
start_rev="$(awk '/^ *revision:/ {print $2}' <<<"${last}")"
start_status="$(awk '/^ *status:/ {print $2}' <<<"${last}")"
[[ "${start_status}" == "deployed" ]] \
  || die "release ${HELM_RELEASE} revision ${start_rev} is '${start_status}', expected 'deployed'"
log "Release ${HELM_RELEASE} at revision ${start_rev}; rolling out tag ${IMAGE_TAG}"

# Tags currently running, so components not yet rolled stay where they are.
declare -A TAGS
declare -A CALLBACK_AUTH_PENDING
for c in ${DEPLOY_COMPONENTS}; do
  image="$(kubectl -n "${HELM_NAMESPACE}" get deployment "${c}" \
    -o jsonpath='{.spec.template.spec.containers[0].image}' 2>/dev/null || true)"
  TAGS[$c]="${image##*:}"
  [[ -n "${image}" ]] || TAGS[$c]="${IMAGE_TAG}"  # not deployed yet
  # On the first signed-callback rollout, avoid changing the receiver pod
  # template until its new image is selected. Existing deployments already
  # using signatures must keep them enabled on subsequent rollouts.
  case "$c" in
    notifications|accounts|api)
      env_names="$(kubectl -n "${HELM_NAMESPACE}" get deployment "$c" \
        -o jsonpath='{.spec.template.spec.containers[0].env[*].name}')" \
        || die "Unable to inspect callback authentication on ${c}"
      if [[ " ${env_names} " != *" WEBHOOK_CALLBACK_SIGNING_SECRET "* ]]; then
        CALLBACK_AUTH_PENDING[$c]=1
      fi
      ;;
  esac
  log "  ${c}: ${TAGS[$c]}"
done

common_args=(-n "${HELM_NAMESPACE}" --timeout "${HELM_TIMEOUT}" --history-max "${HELM_HISTORY_MAX}")
if [[ "${DRY_RUN}" == "1" ]]; then
  common_args+=(--dry-run=server)
else
  common_args+=(--wait=legacy)
fi

read -r -a components <<<"${DEPLOY_COMPONENTS}"
total="${#components[@]}"
step=0
for c in "${components[@]}"; do
  step=$((step + 1))
  TAGS[$c]="${IMAGE_TAG}"
  unset 'CALLBACK_AUTH_PENDING[$c]'

  # --set-string: a short SHA such as 1234567 or 12e4567 must stay a string.
  set_args=()
  for x in "${components[@]}"; do
    set_args+=(--set-string "${x}.image.tag=${TAGS[$x]}")
    if [[ "${CALLBACK_AUTH_PENDING[$x]:-}" == 1 ]]; then
      set_args+=(--set "${x}.callbackAuth.enabled=false")
    fi
  done

  log "[${step}/${total}] ${c} -> ${IMAGE_TAG}"
  if [[ "${DRY_RUN}" == "1" ]]; then
    helm upgrade "${HELM_RELEASE}" "${CHART_DIR}" -f "${VALUES_FILE}" --reset-values \
      "${set_args[@]}" "${common_args[@]}" >/dev/null
    log "[${step}/${total}] dry run OK"
    continue
  fi

  if ! helm upgrade "${HELM_RELEASE}" "${CHART_DIR}" -f "${VALUES_FILE}" --reset-values \
      "${set_args[@]}" "${common_args[@]}" \
      --description "deploy ${IMAGE_TAG} (${BUILD_ID:-manual}): ${c}"; then
    printf '!! %s failed; rolling %s back to revision %s\n' "${c}" "${HELM_RELEASE}" "${start_rev}" >&2
    kubectl -n "${HELM_NAMESPACE}" get pods -o wide >&2 || true
    helm rollback "${HELM_RELEASE}" "${start_rev}" "${common_args[@]}" \
      || die "rollback to revision ${start_rev} failed; manual intervention required"
    die "deploy failed on ${c}; release rolled back to revision ${start_rev}"
  fi
done

log "Done: ${DEPLOY_COMPONENTS} on ${IMAGE_TAG}"
