import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const installer = join(import.meta.dir, "install.sh");
const asset = "palesnake-linux-x64";
const installAndActivate = `(
  set -o pipefail
  curl -fsSL https://example.invalid/install.sh | sh
) && source "\${XDG_DATA_HOME:-$HOME/.local/share}/palesnake/completion.\${SHELL##*/}"`;

async function withRelease(testInstall: (fixture: {
  install: (overrides?: Record<string, string>) => ReturnType<typeof Bun.spawnSync>;
  publish: (contents: string) => Promise<void>;
  binary: string;
  installDir: string;
  releaseDir: string;
  home: string;
  env: Record<string, string | undefined>;
}) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "palesnake-install-test-")));
  try {
    const mocks = join(root, "mocks");
    const releaseDir = join(root, "release");
    const installDir = join(root, "install directory");
    const home = join(root, "home");
    await Promise.all([mkdir(mocks), mkdir(releaseDir), mkdir(home)]);

    await Bun.write(join(mocks, "uname"), `#!/bin/sh
case "$1" in
  -s) echo "\${PALESNAKE_TEST_SYSTEM:-Linux}" ;;
  -m) echo "\${PALESNAKE_TEST_MACHINE:-x86_64}" ;;
  *) exit 1 ;;
esac
`);
    await Bun.write(join(mocks, "curl"), `#!/bin/sh
set -eu
output=-
format=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --output) output=$2; shift ;;
    --write-out) format=$2; shift ;;
    https://*) url=$1 ;;
  esac
  shift
done
if [ "$format" = '%{redirect_url}' ]; then
  [ "$url" = https://github.com/Nick-Lemy/palesnake/releases/latest ] || exit 1
  printf '%s' "$PALESNAKE_TEST_LATEST_REDIRECT"
  exit
fi
if [ -n "\${PALESNAKE_TEST_PINNED_BASE:-}" ]; then
  case "$url" in
    "$PALESNAKE_TEST_PINNED_BASE"/*) ;;
    *) printf 'Unpinned request: %s\\n' "$url" >&2; exit 1 ;;
  esac
fi
asset=$(basename "$url")
if [ "$output" = - ]; then
  cat "$PALESNAKE_TEST_RELEASE/$asset"
else
  cp "$PALESNAKE_TEST_RELEASE/$asset" "$output"
fi
`);
    await Bun.write(join(releaseDir, "install.sh"), Bun.file(installer));
    await Promise.all([chmod(join(mocks, "curl"), 0o755), chmod(join(mocks, "uname"), 0o755)]);

    const env = {
      ...process.env,
      HOME: home,
      SHELL: "/bin/sh",
      ZDOTDIR: home,
      XDG_DATA_HOME: join(home, ".local", "share"),
      ENV: undefined,
      BASH_ENV: undefined,
      PATH: `${mocks}:${installDir}:${process.env.PATH ?? ""}`,
      PALESNAKE_INSTALL_DIR: installDir,
      PALESNAKE_RELEASE_URL: "https://example.invalid/releases/latest/download",
      PALESNAKE_TEST_RELEASE: releaseDir,
      PALESNAKE_SKIP_COMPLETIONS: "0",
    };
    await testInstall({
      install: (overrides = {}) => Bun.spawnSync({
        cmd: ["sh"],
        stdin: Bun.file(installer),
        env: { ...env, ...overrides },
      }),
      async publish(contents) {
        const digest = createHash("sha256").update(contents).digest("hex");
        await Bun.write(join(releaseDir, asset), contents);
        await Bun.write(join(releaseDir, "SHA256SUMS"), `${digest}  ${asset}\n`);
      },
      binary: join(installDir, "palesnake"),
      installDir,
      releaseDir,
      home,
      env,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("piped installer installs a release, updates it, and skips downloading the same build", async () => {
  await withRelease(async ({ install, publish, binary, installDir, releaseDir }) => {
    await publish("#!/bin/sh\necho first release\n");
    const first = install();
    expect(first.exitCode).toBe(0);
    expect(first.stderr?.toString()).toContain("Selected Linux (x64)");
    expect(first.stderr?.toString()).toContain("Downloading palesnake-linux-x64");
    expect(first.stderr?.toString()).toContain("Verifying SHA-256 checksum");
    expect(first.stdout?.toString()).toContain("Installed PaleSnake");
    expect(Bun.spawnSync([binary]).stdout.toString().trim()).toBe("first release");

    await publish("#!/bin/sh\necho next release\n");
    const update = install();
    expect(update.exitCode).toBe(0);
    expect(update.stdout?.toString()).toContain("Updated PaleSnake");
    expect(Bun.spawnSync([binary]).stdout.toString().trim()).toBe("next release");

    await rm(join(releaseDir, asset));
    const repeated = install();
    expect(repeated.exitCode).toBe(0);
    expect(repeated.stdout?.toString()).toContain("already up to date");
    expect(await readdir(installDir)).toEqual(["palesnake"]);
  });
});

test("the default installer fetches the checksum and binary from the same release tag", async () => {
  await withRelease(async ({ install, publish, binary }) => {
    const original = "#!/bin/sh\necho pinned release\n";
    const repository = "https://github.com/Nick-Lemy/palesnake/releases";
    const defaults = { PALESNAKE_RELEASE_URL: "" };
    await publish(original);

    const installed = install({
      ...defaults,
      PALESNAKE_TEST_LATEST_REDIRECT: `${repository}/tag/v0.1.2`,
      PALESNAKE_TEST_PINNED_BASE: `${repository}/download/v0.1.2`,
    });
    expect(installed.exitCode).toBe(0);
    expect(await Bun.file(binary).text()).toBe(original);

    const wrongRepository = install({
      ...defaults,
      PALESNAKE_TEST_LATEST_REDIRECT: "https://github.com/elsewhere/palesnake/releases/tag/v0.1.2",
    });
    expect(wrongRepository.exitCode).toBe(1);
    expect(wrongRepository.stderr?.toString()).toContain("did not return a valid PaleSnake release tag");
    expect(await Bun.file(binary).text()).toBe(original);
  });
});

test("unsupported operating systems and processors stop before installation", async () => {
  await withRelease(async ({ install, binary, home }) => {
    for (const [overrides, error] of [
      [{ PALESNAKE_TEST_SYSTEM: "FreeBSD" }, "Unsupported operating system"],
      [{ PALESNAKE_TEST_MACHINE: "i386" }, "Unsupported processor"],
    ] as const) {
      const result = install({ ...overrides, SHELL: "/bin/zsh" });
      expect(result.exitCode).toBe(1);
      expect(result.stderr?.toString()).toContain(error);
    }
    expect(await Bun.file(binary).exists()).toBe(false);
    expect(await Bun.file(join(home, ".zshrc")).exists()).toBe(false);
  });
});

test.skipIf(!Bun.which("zsh"))("zsh loads completion on startup and updates keep one startup hook", async () => {
  await withRelease(async ({ install, publish, home, env }) => {
    await publish("#!/bin/sh\necho test release\n");
    const dotDir = join(home, "zsh config");
    await mkdir(dotDir);
    const rc = join(dotDir, ".zshrc");
    const original = "# My zsh settings\n";
    await Bun.write(rc, original);
    const shellEnv = { ...env, SHELL: "/bin/zsh", ZDOTDIR: dotDir };

    expect(install({ SHELL: "/bin/zsh", ZDOTDIR: dotDir, PALESNAKE_SKIP_COMPLETIONS: "1" }).exitCode).toBe(0);
    expect(await Bun.file(rc).text()).toBe(original);

    for (let attempt = 0; attempt < 2; attempt++) {
      const result = install({ SHELL: "/bin/zsh", ZDOTDIR: dotDir });
      expect(result.exitCode).toBe(0);
      expect(result.stderr?.toString()).toContain(
        'source "${XDG_DATA_HOME:-$HOME/.local/share}/palesnake/completion.zsh"',
      );
    }
    const settings = await Bun.file(rc).text();
    expect(settings.startsWith(original)).toBe(true);
    expect(settings.match(/# PaleSnake zsh completion/g)).toHaveLength(1);

    const zsh = Bun.spawnSync({
      cmd: ["zsh", "-ic", 'print -r -- "$_comps[palesnake]"'],
      env: shellEnv,
    });
    expect(zsh.exitCode).toBe(0);
    expect(zsh.stdout.toString().trim()).toBe("_palesnake");

    const currentTab = Bun.spawnSync({
      cmd: ["zsh", "-fic", `${installAndActivate}\nprint -r -- "Current tab: \$_comps[palesnake]"`],
      env: shellEnv,
    });
    expect(currentTab.exitCode).toBe(0);
    expect(currentTab.stdout.toString()).toContain("Current tab: _palesnake");
  });
});

test.skipIf(!Bun.which("bash"))("Bash completion offers commands, flags, valid providers and session paths", async () => {
  await withRelease(async ({ install, publish, home, env }) => {
    await publish("#!/bin/sh\nprintf '  palesnake sync <codex|claude>\\n'\n");
    await Bun.write(join(home, "a session.jsonl"), "");
    await Bun.write(join(home, "a note.txt"), "");
    const result = install({ SHELL: "/bin/bash" });
    expect(result.exitCode).toBe(0);
    expect(result.stderr?.toString()).toContain(
      'source "${XDG_DATA_HOME:-$HOME/.local/share}/palesnake/completion.bash"',
    );
    expect(await Bun.file(join(home, ".profile")).text()).toContain("# PaleSnake bash completion");

    const bash = Bun.spawnSync({
      cmd: ["bash", "-ic", `
        complete -p palesnake >/dev/null || exit 1
        COMP_WORDS=(palesnake ''); COMP_CWORD=1; _palesnake
        printf '%s\\n' "\${COMPREPLY[*]}"
        COMP_WORDS=(palesnake migrate ''); COMP_CWORD=2; _palesnake
        printf '%s\\n' "\${COMPREPLY[*]}"
        COMP_WORDS=(palesnake migrate codex ''); COMP_CWORD=3; _palesnake
        printf '%s\\n' "\${COMPREPLY[*]}"
        COMP_WORDS=(palesnake migrate codex claude 'a'); COMP_CWORD=4; _palesnake
        printf '%s\\n' "\${COMPREPLY[*]}"
      `],
      cwd: home,
      env: { ...env, SHELL: "/bin/bash" },
    });
    expect(bash.exitCode).toBe(0);
    expect(bash.stdout.toString().trim().split("\n")).toEqual([
      "migrate -h --help sync", "codex claude", "claude", "a session.jsonl",
    ]);

    await publish("#!/bin/sh\nprintf '  palesnake switch\\n  palesnake list\\n  palesnake update\\n  palesnake sample <codex|claude>\\n'\n");
    expect(install({ SHELL: "/bin/bash" }).exitCode).toBe(0);
    const newOptions = Bun.spawnSync({
      cmd: ["bash", "-ic", `
        COMP_WORDS=(palesnake ''); COMP_CWORD=1; _palesnake
        printf '%s\\n' "\${COMPREPLY[*]}"
        COMP_WORDS=(palesnake sample ''); COMP_CWORD=2; _palesnake
        printf '%s\\n' "\${COMPREPLY[*]}"
      `],
      env: { ...env, SHELL: "/bin/bash" },
    });
    expect(newOptions.exitCode).toBe(0);
    expect(newOptions.stdout.toString().trim().split("\n")).toEqual([
      "migrate -h --help switch list update sample", "codex claude",
    ]);
    const currentTab = Bun.spawnSync({
      cmd: ["bash", "--noprofile", "--norc", "-ic", `${installAndActivate}\ncomplete -p palesnake`],
      env: { ...env, SHELL: "/bin/bash" },
    });
    expect(currentTab.exitCode).toBe(0);
    expect(currentTab.stdout.toString()).toContain("-F _palesnake palesnake");
  });
});

test("a corrupt or missing release asset leaves the existing executable in place", async () => {
  await withRelease(async ({ install, publish, binary, releaseDir, installDir }) => {
    const original = "#!/bin/sh\necho first release\n";
    await publish(original);
    expect(install().exitCode).toBe(0);

    await publish("#!/bin/sh\necho second release\n");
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

test("the compiled update command runs its embedded installer and replaces itself", async () => {
  await withRelease(async ({ publish, binary, installDir, home, env, releaseDir }) => {
    await mkdir(installDir);
    const build = Bun.spawnSync({
      cmd: [
        process.execPath, "build", "./main.ts", "--compile", "--asset", "./install.sh",
        "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig", "--outfile", binary,
      ],
      cwd: import.meta.dir,
    });
    if (build.exitCode !== 0) throw new Error(build.stderr.toString());

    const unexpectedPath = join(home, "another install");
    const update = () => Bun.spawnSync({
      cmd: [binary, "update"],
      cwd: home,
      env: { ...env, PALESNAKE_INSTALL_DIR: unexpectedPath },
    });

    const release = "#!/bin/sh\necho updated release\n";
    await publish(release);
    await Bun.write(join(releaseDir, asset), "corrupt version");
    const corrupt = update();
    expect(corrupt.exitCode).toBe(1);
    expect(corrupt.stderr.toString()).toContain("Checksum mismatch");
    expect(Bun.spawnSync([binary, "--help"]).stdout.toString()).toContain("palesnake update");

    await Bun.write(join(releaseDir, asset), release);
    const result = update();
    expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toEqual({
      exitCode: 0,
      stderr: expect.stringContaining("Verifying SHA-256 checksum"),
    });
    expect(result.stdout.toString()).toContain(`Updated PaleSnake at ${binary}.`);
    expect(Bun.spawnSync([binary]).stdout.toString().trim()).toBe("updated release");
    expect(await Bun.file(join(unexpectedPath, "palesnake")).exists()).toBe(false);
  });
}, 15_000);
