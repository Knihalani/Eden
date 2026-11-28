# Contributing

Thanks for your interest in Eden. [docs/TESTING.md](docs/TESTING.md) lists the
test commands, and [docs/DECISIONS.md](docs/DECISIONS.md) records the
engineering decisions that shape the code — read it before changing the engine.

## Getting set up

Needs [Bun](https://bun.sh) 1.4+.

```bash
bun install
bun run example:local   # canonical embedded local-first loop, no API key, $0
bun run test:changed
```

Eden's active product shape is the on-device embedded runtime: `eden-local`, the TypeScript/Python SDKs, the engine,
local-file/MCP sources, and `examples/personal-agent`. Keep changes focused there. The hosted server, Docker path and
compatibility agents under `examples/` are maintained secondary surfaces; do not expand them without a concrete user
or integrator need.

The everyday loop is deliberately small:

```bash
bun run example:local
bun run build:local
bun run verify:local
bun run test:changed
```

Use `bun run release:local` before changing release behavior or validating what an integrator receives.

## Before opening a pull request

- One change per PR, branched from up-to-date `main`; prefer consolidating a workflow over adding a parallel one.
- Tests first for behaviour changes; eval scenarios for engine behaviour. A local-first integration or release
  change should also prove the embedded path (`example:local`, `verify:local`, or the extracted release artifact).
- The gate before merge, on the final tree (CI is local; GitHub Actions is
  off):

  ```bash
  CHECK_COLD=1 bun run check   # format, typecheck and tests, no caches
  bun run eval                 # paste the JSON in the PR if engine behaviour changed
  ```

- Update `docs/` in the same PR when behaviour, a decision or the roadmap
  changes. Decisions live in [docs/DECISIONS.md](docs/DECISIONS.md); regenerate
  the index with `bun run decisions:index` after touching it (never hand-edit
  `docs/DECISION-INDEX.md` or `docs/DEAD-ENDS.md`).
- Keep changes minimal and follow the surrounding style: 120-column limit,
  comments explain why.
- Never commit `.env`, credentials or real user data. Text that is stored,
  indexed, logged or sent to a model must pass `sanitizeForStore` first.
  Sources stay read-only, state is isolated per user, and every number in a
  doc or PR comes from a command you ran.

## Where things are

The README's repository table maps the tree, and each package's directory
has a README or docs entry describing it.

## License

By contributing you agree that your contributions are licensed under the
project's [Apache License 2.0](LICENSE).
