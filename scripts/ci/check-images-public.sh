#!/usr/bin/env bash
# Fails when an image of @ctxpipe/aws-cdk cannot be pulled from GHCR without
# credentials at the given tag.
# Usage: check-images-public.sh <tag>
# The images are the GHCR images that the construct names. A new GHCR package
# is private by default. A self-hosted stack pulls each image anonymously, so a
# private package breaks it after an upgrade.
set -euo pipefail

tag="${1:?usage: check-images-public.sh <tag>}"
construct="$(dirname "$0")/../../packages/aws-cdk/src"
# With pipefail, a construct with no GHCR image stops the script here.
images="$(grep -rhoE --include='*.ts' --exclude='*.test.ts' 'ghcr\.io/ctxpipe-ai/[a-z-]+' "$construct" | sed 's|^ghcr\.io/||' | sort -u)"

failed=0
for image in $images; do
  # A private package refuses the token request too. Then the token stays
  # empty and the manifest request below reports the refusal.
  token="$(curl -sS --max-time 30 \
    "https://ghcr.io/token?service=ghcr.io&scope=repository:${image}:pull" |
    sed -n 's/.*"token" *: *"\([^"]*\)".*/\1/p' || true)"

  status="$(curl -sS --max-time 30 -o /dev/null -w '%{http_code}' \
    -H "Authorization: Bearer ${token}" \
    -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' \
    "https://ghcr.io/v2/${image}/manifests/${tag}")"

  if [ "$status" = "200" ]; then
    echo "ghcr.io/${image}:${tag} pulls without credentials"
  else
    echo "::error::ghcr.io/${image}:${tag} cannot be pulled without credentials (HTTP ${status}). Make the package public in the organization package settings, then run the release again."
    failed=1
  fi
done
exit "$failed"
