/**
 * GHCR image tag shared by backend, worker, UI, codesearch, and migrate tasks.
 * Intentionally not configurable via {@link CtxPipeProps} so CDK-defined infra
 * cannot drift from the container images this construct expects.
 *
 * The source keeps `latest`, so that tests and checks read a fixed file. The
 * package build writes the release tag into the emitted
 * `lib/pinned-service-image-tag.js` (`scripts/stamp-image-tag.mjs`).
 */
export const PINNED_SERVICE_IMAGE_TAG: string = "latest"
