## Why

Runner's FIPS builds still use the `golang-fips` toolchain (OpenSSL via cgo). GitLab moved its other Go components to Go's native FIPS 140-3 module under an epic. Runner was outside that (Distribution-led) effort and is now the straggler.

The golang-fips OpenSSL backend is deprecated and removed upstream. Its last OpenSSL release line tracks Go 1.26, which reaches end of life around February 2027. After that, staying on it pins the FIPS builds to Go 1.26 with no further Go security fixes, so the ubi-fips images start accumulating unpatched Go CVEs. The native module holds CMVP certificate 5247 (FedRAMP-valid), is pure Go (no cgo/OpenSSL), and CNG, GitLab's own container images, switched its FIPS builds to the native module in September 2026 (CNG MR).

## What changes

1. **base-images**: remove the `golang-fips/go` clone, the HKDF patch removal, and the `make.bash` toolchain rebuild; ship the upstream Go toolchain with the native module enabled (`go env -w GOFIPS140=v1.0.0`). The ubi-go image consumes this toolchain unchanged (`COPY --from=go`).
2. **gitlab-runner**: in the FIPS build lines, drop `GOEXPERIMENT=boringcrypto` and `GOFIPS140=off` and set `CGO_ENABLED=0` (the native module needs no cgo; the toolchain supplies `GOFIPS140=v1.0.0`).

## Done when

- No `golang-fips/go` clone remains in the FIPS build path, and FIPS builds run with `CGO_ENABLED=0`.
- Runner and helper FIPS binaries:
    - report `GOFIPS140=v1.0.0` and `crypto/fips140.Enabled() == true`,
    - carry no `boringcrypto`/OpenSSL symbols,
    - pass a TLS 1.3 handshake on a FIPS host.
- Compliance signs off that the native 140-3 module meets the FedRAMP and customer requirement before the default FIPS build switches to native, and the published claim is updated from 140-2 to 140-3 in the install docs.

## Benefits

- Removes the golang-fips bug class, e.g. the HKDF TLS 1.3 panic that shipped in four releases.
- FIPS is compiled into the binary, so it no longer depends on the host FIPS configuration (kernel flag and OpenSSL provider) that golang-fips needs.
- Unblocks Go upgrades (no waiting on a golang-fips tag per Go release) and downstream `ubi-go` consumers (the security analyzers).
- Makes it simpler to build git-lfs ourselves with current dependencies, if we decide to. That would clear the Go CVEs embedded in the ubi-fips git-lfs binary, which the vendor-status fix doesn't.

## Risks

- Native and golang-fips differ slightly in TLS behaviour (e.g. Ed25519 certs) and runtime posture (`GODEBUG=fips140=off` silently disables), so the Done when checks validate this before switching the default.

What was decided in the earlier native-module effort for the other Go components, and what build breakages had to be fixed there before the switch worked?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
