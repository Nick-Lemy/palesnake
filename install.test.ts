import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const installer = join(import.meta.dir, "install.sh");
const asset = "palesnake-linux-x64";

async function withRelease(testInstall: (fixture: {
  install: () => ReturnType<typeof Bun.spawnSync>;
  publish: (contents: string) => Promise<void>;
  binary: string;
  installDir: string;
  releaseDir: string;
}) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "palesnake-install-test-"));
  try {
    const mocks = join(root, "mocks");
    const releaseDir = join(root, "release");
    const installDir = join(root, "install directory");
    await Promise.all([mkdir(mocks), mkdir(releaseDir)]);

    await Bun.write(join(mocks, "uname"), `#!/bin/sh
case "$1" in
  -s) echo Linux ;;
  -m) echo x86_64 ;;
  *) exit 1 ;;
esac
`);
    await Bun.write(join(mocks, "curl"), `#!/bin/sh
set -eu
while [ "$#" -gt 0 ]; do
  case "$1" in
    --output) output=$2; shift ;;
    https://*) asset=$(basename "$1") ;;
  esac
  shift
done
cp "$PALESNAKE_TEST_RELEASE/$asset" "$output"
`);
    await Promise.all([chmod(join(mocks, "curl"), 0o755), chmod(join(mocks, "uname"), 0o755)]);

    await testInstall({
      install: () => Bun.spawnSync({
        cmd: ["sh"],
        stdin: Bun.file(installer),
        env: {
          ...process.env,
          PATH: `${mocks}:${process.env.PATH ?? ""}`,
          PALESNAKE_INSTALL_DIR: installDir,
          PALESNAKE_RELEASE_URL: "https://example.invalid/releases/latest/download",
          PALESNAKE_TEST_RELEASE: releaseDir,
        },
      }),
      async publish(contents) {
        const digest = createHash("sha256").update(contents).digest("hex");
        await Bun.write(join(releaseDir, asset), contents);
        await Bun.write(join(releaseDir, "SHA256SUMS"), `${digest}  ${asset}\n`);
      },
      binary: join(installDir, "palesnake"),
      installDir,
      releaseDir,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("piped installer installs a release, updates it, and recognizes the same build", async () => {
  await withRelease(async ({ install, publish, binary, installDir }) => {
    await publish("#!/bin/sh\necho first release\n");
    expect(install().exitCode).toBe(0);
    expect(Bun.spawnSync([binary]).stdout.toString().trim()).toBe("first release");

    await publish("#!/bin/sh\necho next release\n");
    expect(install().exitCode).toBe(0);
    expect(Bun.spawnSync([binary]).stdout.toString().trim()).toBe("next release");

    const repeated = install();
    expect(repeated.exitCode).toBe(0);
    expect(repeated.stdout?.toString()).toContain("already up to date");
    expect(await readdir(installDir)).toEqual(["palesnake"]);
  });
});

test("a corrupt or missing release asset leaves the existing executable in place", async () => {
  await withRelease(async ({ install, publish, binary, releaseDir, installDir }) => {
    const original = "#!/bin/sh\necho first release\n";
    await publish(original);
    expect(install().exitCode).toBe(0);

    const download = join(releaseDir, asset);
    await Bun.write(download, "corrupt download");
    const corrupt = install();
    expect(corrupt.exitCode).toBe(1);
    expect(corrupt.stderr?.toString()).toContain("Checksum mismatch");
    expect(await Bun.file(binary).text()).toBe(original);

    await rm(download);
    const missing = install();
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr?.toString()).toContain("Could not download");
    expect(await Bun.file(binary).text()).toBe(original);
    expect(await readdir(installDir)).toEqual(["palesnake"]);
  });
});
