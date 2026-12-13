# Development

Working from source requires Bun. See the [Bun installation guide](https://bun.com/docs/installation).

```sh
git clone https://github.com/Nick-Lemy/palesnake.git
cd palesnake
bun install
bun main.ts --help
```

Use `bun main.ts` in place of `palesnake` for migration commands. The `sync` command creates a sample session for testing. Continuous sync is planned.

## Tests

```sh
bunx tsc --noEmit
bun test
```

Live tests check whether each tool can resume a migrated session and recall its contents. Run them with both CLIs signed in.

```sh
PALESNAKE_LIVE=1 bun test migration.test.ts
```

## Release builds

```sh
bun run build:release
```

Upload the four `dist/palesnake-*` binaries and `dist/SHA256SUMS` with their original names. The installer uses the latest public release from the [PaleSnake releases page](https://github.com/Nick-Lemy/palesnake/releases).

You can also serve `install.sh` from a custom domain. To use a different release host or test a specific release, set `PALESNAKE_RELEASE_URL` to the HTTPS folder containing the binaries and `SHA256SUMS`.
