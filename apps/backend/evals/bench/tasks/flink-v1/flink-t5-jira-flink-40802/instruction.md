Since 2026-09-24 quay.io/minio/minio can no longer be pulled anonymously, so every test that starts the MinIO container fails again on release-1.20, release-2.2 and release-2.3. An earlier fix moved these tests to quay.io after minio/minio was removed from Docker Hub. master is not affected, it uses SeaweedFS since an earlier change.

{code}
Unable to find image 'quay.io/minio/minio:RELEASE.2025-09-07T16-13-09Z' locally
docker: Error response from daemon: unauthorized: access to the requested resource is not authorized
{code}

{code}
[ERROR] org.apache.flink.fs.s3.common.MinioTestContainerTest.testPutObject -- Time elapsed: 433.8 s <<< ERROR!
org.testcontainers.containers.ContainerFetchException: Can't get Docker image: RemoteDockerImage(imageName=quay.io/minio/minio:RELEASE.2022-02-07T08-17-33Z, ...)
{code}

minio/minio and minio/mc are no longer in the public repository list of the minio organization on quay.io, and an anonymous pull of minio/minio gets the same answer as a repository that does not exist. The first failing run is from 2026-09-24 21:41 UTC, the last successful pull was at 12:07 UTC that day.

Why do the release branches still depend on MinIO while master uses SeaweedFS, and which earlier changes led to this repeated failure?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
