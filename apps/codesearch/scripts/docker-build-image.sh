# shellcheck shell=bash
# Source this file, then call `docker_build_image <docker build arguments>`.
#
# A plain `docker build` (the builder of the Docker daemon) can hang on a
# host after it writes the image. So the build uses a buildx builder in its
# own container and loads the image into the daemon:
#
# - `BUILDX_BUILDER` when it is set (factory sets its own builder);
# - in GitHub Actions, the default builder, which keeps the cache of the
#   runner;
# - else a docker-container builder that this function creates once.
docker_build_image() {
  local builder="${BUILDX_BUILDER:-}"
  if [ -z "${builder}" ] && [ -z "${GITHUB_ACTIONS:-}" ]; then
    builder=ctxpipe-codesearch
    docker buildx inspect "${builder}" >/dev/null 2>&1 ||
      docker buildx create --name "${builder}" --driver docker-container >/dev/null
  fi
  docker buildx build ${builder:+--builder "${builder}"} --load "$@"
}
