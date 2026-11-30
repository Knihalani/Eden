# Release

Eden releases are local-first: the primary artifact is a versioned `eden-local` archive a user or integrator can
unpack on their own device. Publishing is still a deliberate act by the owner (names, versions, licence, support —
D853). Everything below runs from a clean checkout on `main` after `CHECK_COLD=1 bun run check` passes.

## Versions

The SDK versions in the repo are the next release version and must move together:

- `packages/client/package.json` → `version` for the TypeScript client (npm)
- `packages/client-python/pyproject.toml` → `version` for `eden-client` (PyPI)

Run `bun install` after moving them so `bun.lock` carries the workspace version. `scripts/release-local.ts` refuses to build a release while either is `0.0.0` or they disagree. The npm package publishes as `@knihalani/eden-client`; the monorepo workspace name remains `@eden/client` (D2115).

## Build the local release

```
bun run release:local           # native target: quick iteration and verification
bun run release:local -- --all  # Linux/macOS/Windows matrix for a tagged release
```

Outputs land in `dist/release/local/`:

- `eden-local-<version>-<target>.tar.gz` for each target — `bin/eden-local`, the TypeScript SDK tarball, the Python
  SDK source, the embedded example, its `package.json` and `GETTING-STARTED.md`
- `SHA256SUMS`
- `install-eden-local.sh` / `install-eden-local.ps1` — checksum-verifying macOS/Linux and Windows installers
- `manifest.json`

The native binary is smoke-tested as part of the command, and `verify:release` then extracts the native archive,
installs its packed TypeScript SDK into the extracted scratch release, and runs the embedded example so the example
must discover the bundled binary itself. Before publishing a release archive, run the same extraction smoke on each
target OS you support.

## SDK registry dry run

`bun run publish:check` builds every registry artifact and runs each registry's dry run (npm pack/publish `--dry-run`,
sdist+wheel + `twine check`, docker build + healthz) without uploading anything. The Docker step is hosted-server
compatibility verification, not the local release path.

## Publish SDKs

```
bun run publish -- --yes            # npm + PyPI
bun run publish -- --yes --npm      # npm only
bun run publish -- --yes --pypi     # PyPI only
```

- **npm**: needs `NPM_TOKEN` in the environment (org secrets). `packClient` writes the standalone package to
  `dist/publish/eden-client`; a `.npmrc` with `//registry.npmjs.org/:_authToken=${NPM_TOKEN}` is staged inside it,
  `npm publish --access public` runs, and the file is deleted — the token is never echoed or committed.
- **PyPI**: needs `PYPI_TOKEN` and `pip install build twine` (or `PYTHON=/path/to/venv/bin/python`). `twine upload`
  runs with `TWINE_USERNAME=__token__`/`TWINE_PASSWORD=$PYPI_TOKEN`.

Without `--yes` the script prints what it would publish and exits.

## Tag and upload

`git tag v<version> && git push --tags` after the SDK publish lands, then upload the files from
`dist/release/local/` to the GitHub release. The local archives are the user-facing installer/runtime artifacts; the
npm/PyPI packages are for applications that install Eden as a dependency.

## Hosted server image

The Docker image and deployment kit remain supported for explicit hosted deployments. They are secondary artifacts:
build and verify them when changing the hosted server, proxy, auth, persistence or deployment path, not for ordinary
local-runtime work.
