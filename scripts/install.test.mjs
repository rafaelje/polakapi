import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  copyFile,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  readlink,
  symlink,
  writeFile,
  chmod,
  lstat,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { execFile as execFileCallback } from "node:child_process";
import { URL } from "node:url";
import test from "node:test";

const execFile = promisify(execFileCallback);
const installer = path.resolve("scripts/install.sh");
const testOnPosix = (name, fn) => test(name, { skip: process.platform === "win32" }, fn);
let scratch;
const scratchPaths = [];
let server;
let source;
let records;

async function startSource(version = "1.2.3", appText = "#!/bin/sh\necho polakapi\n") {
  if (server) await new Promise((resolve) => server.close(resolve));
  const packageName = `polakapi-${version}-linux-x64.AppImage`;
  const macName = `polakapi-${version}-macos-universal.dmg`;
  const windowsName = `polakapi-${version}-windows-x64.exe`;
  const powershellText = "Write-Output 'fake Windows installer'\n";
  const digest = (contents) => createHash("sha256").update(contents).digest("hex");
  records = new Map([
    ["release-version.txt", `${version}\n`],
    [packageName, appText],
    [macName, "fixture dmg"],
    [windowsName, "fixture nsis"],
    ["install.ps1", powershellText],
    [
      "manifest.tsv",
      `version\tplatform\tarch\tfile\tsha256\n${version}\tmacos\tuniversal\t${macName}\t${digest("fixture dmg")}\n${version}\tlinux\tx64\t${packageName}\t${digest(appText)}\n${version}\twindows\tx64\t${windowsName}\t${digest("fixture nsis")}\n${version}\twindows\tany\tinstall.ps1\t${digest(powershellText)}\n`,
    ],
  ]);
  server = createServer((request, response) => {
    const body = records.get(
      decodeURIComponent(new URL(request.url, "http://localhost").pathname.slice(1)),
    );
    if (body === undefined) {
      response.writeHead(404).end("missing");
      return;
    }
    response.writeHead(200).end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  source = `http://127.0.0.1:${server.address().port}`;
  return packageName;
}

async function run(args, extraEnv = {}, script = installer) {
  try {
    const result = await execFile("/bin/sh", [script, ...args], {
      env: {
        ...process.env,
        HOME: path.join(scratch, "home"),
        XDG_DATA_HOME: path.join(scratch, "data"),
        XDG_BIN_HOME: path.join(scratch, "bin"),
        PATH: `${path.join(scratch, "test-bin")}:${process.env.PATH}`,
        ...extraEnv,
      },
      timeout: 15000,
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
}

test.beforeEach(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), "polakapi-installer-"));
  scratchPaths.push(scratch);
  const testBin = path.join(scratch, "test-bin");
  await mkdir(testBin, { recursive: true });
  await writeFile(
    path.join(testBin, "uname"),
    '#!/bin/sh\ncase "$1" in -s) echo Linux;; -m) echo x86_64;; *) exit 1;; esac\n',
  );
  await writeFile(path.join(testBin, "pgrep"), "#!/bin/sh\nexit 1\n");
  await writeFile(
    path.join(testBin, "ldconfig"),
    "#!/bin/sh\necho 'libfuse.so.2 (libc6,x86-64) => /lib/libfuse.so.2'\n",
  );
  await chmod(path.join(testBin, "uname"), 0o755);
  await chmod(path.join(testBin, "pgrep"), 0o755);
  await chmod(path.join(testBin, "ldconfig"), 0o755);
});

test.afterEach(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  server = undefined;
});

test.after(() =>
  console.log(`Installer test scratch (parent cleanup required): ${scratchPaths.join(", ")}`),
);

testOnPosix("help is available without downloads or filesystem changes", async () => {
  const result = await run(["--help"]);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /--source URL/);
  assert.deepEqual(
    await (await import("node:fs/promises")).readdir(path.join(scratch, "home")).catch(() => []),
    [],
  );
});

testOnPosix("accepts full platform manifests and installs Linux AppImage", async () => {
  const packageName = await startSource();
  const target = path.join(scratch, 'installed $`% "app');
  const result = await run(["--source", source, "--version", "1.2.3", "--install-dir", target]);

  assert.equal(result.code, 0, result.stderr);
  assert.match(await readFile(path.join(target, "polakapi.AppImage"), "utf8"), /echo polakapi/);
  assert.match(
    await readFile(path.join(scratch, "data", "applications", "polakapi.desktop"), "utf8"),
    /Exec=.*polakapi\.AppImage/,
  );
  const desktop = await readFile(
    path.join(scratch, "data", "applications", "polakapi.desktop"),
    "utf8",
  );
  assert.ok(desktop.includes("\\$"));
  assert.ok(desktop.includes("\\`"));
  assert.ok(desktop.includes("%%"));
  assert.ok(desktop.includes('\\"app'));
  assert.match(result.stdout, /Installed polakapi 1\.2\.3/);
  assert.equal(packageName, "polakapi-1.2.3-linux-x64.AppImage");
});

testOnPosix(
  "same-version reinstall and upgrade replace the application through public commands",
  async () => {
    const target = path.join(scratch, "installed app");
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, "user-data.txt"), "keep this\n");
    await startSource("1.2.3", "#!/bin/sh\necho first\n");
    assert.equal((await run(["--source", source, "--install-dir", target])).code, 0);
    await startSource("1.2.3", "#!/bin/sh\necho reinstalled\n");
    assert.equal((await run(["--source", source, "--install-dir", target])).code, 0);
    assert.match(await readFile(path.join(target, "polakapi.AppImage"), "utf8"), /reinstalled/);
    await startSource("1.3.0", "#!/bin/sh\necho upgraded\n");
    assert.equal((await run(["--source", source, "--install-dir", target])).code, 0);
    assert.match(await readFile(path.join(target, "polakapi.AppImage"), "utf8"), /upgraded/);
    assert.equal(await readFile(path.join(target, "user-data.txt"), "utf8"), "keep this\n");
    assert.match(
      await readFile(path.join(scratch, "data", "applications", "polakapi.desktop"), "utf8"),
      /Exec=".*installed app.*polakapi\.AppImage"/,
    );
  },
);

testOnPosix(
  "failed staged activation restores the prior AppImage and removes its stage",
  async () => {
    const target = path.join(scratch, "installed");
    const bin = path.join(scratch, "failure-bin");
    await mkdir(target, { recursive: true });
    await mkdir(bin, { recursive: true });
    await writeFile(path.join(target, "polakapi.AppImage"), "preserve old\n");
    await writeFile(
      path.join(bin, "mv"),
      '#!/bin/sh\ncase "$1" in */.polakapi-stage.*/polakapi.AppImage) exit 1;; esac\nexec /bin/mv "$@"\n',
    );
    await chmod(path.join(bin, "mv"), 0o755);
    await startSource();
    const result = await run(["--source", source, "--install-dir", target], {
      PATH: `${bin}:${path.join(scratch, "test-bin")}:${process.env.PATH}`,
    });
    assert.notEqual(result.code, 0);
    assert.equal(await readFile(path.join(target, "polakapi.AppImage"), "utf8"), "preserve old\n");
    assert.deepEqual(await readdir(target), ["polakapi.AppImage"]);
  },
);

testOnPosix("refuses a directory-following AppImage symlink before replacement", async () => {
  const target = path.join(scratch, "installed");
  const nested = path.join(scratch, "user-data");
  await mkdir(target, { recursive: true });
  await mkdir(nested, { recursive: true });
  await writeFile(path.join(nested, "keep.txt"), "untouched\n");
  await symlink(nested, path.join(target, "polakapi.AppImage"));
  await startSource();
  const result = await run(["--source", source, "--install-dir", target]);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /refusing to replace a directory/);
  assert.equal(await readFile(path.join(nested, "keep.txt"), "utf8"), "untouched\n");
});

testOnPosix(
  "checksum mismatch and download failure preserve an existing installation",
  async () => {
    const target = path.join(scratch, "installed");
    await startSource("1.2.3");
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, "polakapi.AppImage"), "existing version\n");
    await startSource("1.3.0");
    records.set(
      "manifest.tsv",
      records
        .get("manifest.tsv")
        .replace(/(linux\tx64\t[^\t]+\t)[a-f0-9]{64}/, `$1${"0".repeat(64)}`),
    );
    const badChecksum = await run(["--source", source, "--install-dir", target]);
    assert.notEqual(badChecksum.code, 0);
    assert.equal(
      await readFile(path.join(target, "polakapi.AppImage"), "utf8"),
      "existing version\n",
    );

    records.delete("manifest.tsv");
    const missingManifest = await run(["--source", source, "--install-dir", target]);
    assert.notEqual(missingManifest.code, 0);
    assert.equal(
      await readFile(path.join(target, "polakapi.AppImage"), "utf8"),
      "existing version\n",
    );

    const packageName = await startSource("1.4.0");
    records.set(
      "manifest.tsv",
      records.get("manifest.tsv").replace(packageName, "../polakapi.AppImage"),
    );
    const unsafeManifest = await run(["--source", source, "--install-dir", target]);
    assert.notEqual(unsafeManifest.code, 0);
    assert.equal(
      await readFile(path.join(target, "polakapi.AppImage"), "utf8"),
      "existing version\n",
    );
  },
);

testOnPosix("refuses to replace a running installation", async () => {
  const bin = path.join(scratch, "running-bin");
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(bin, "pgrep"), "#!/bin/sh\nexit 0\n");
  await chmod(path.join(bin, "pgrep"), 0o755);
  const target = path.join(scratch, "installed");
  await mkdir(target, { recursive: true });
  await writeFile(path.join(target, "polakapi.AppImage"), "keep me\n");
  await startSource();
  const result = await run(["--source", source, "--install-dir", target], {
    PATH: `${bin}:${path.join(scratch, "test-bin")}:${process.env.PATH}`,
  });
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /is running/);
  assert.equal(await readFile(path.join(target, "polakapi.AppImage"), "utf8"), "keep me\n");
});

async function macFixture() {
  const bin = path.join(scratch, "mac-bin");
  const system = path.join(scratch, "System Applications");
  const user = path.join(scratch, "home", "Applications");
  const log = path.join(scratch, "registration.log");
  await mkdir(bin);
  await mkdir(system);
  const stubs = {
    uname: 'case "$1" in -s) echo Darwin;; -m) echo arm64;; esac',
    pgrep: 'printf "%s\\n" "$@" > "$PROBE_DIR/pgrep-args"; exit "${RUNNING:-1}"',
    hdiutil:
      'if [ "$1" = attach ]; then while [ "$#" -gt 0 ]; do if [ "$1" = -mountpoint ]; then shift; mkdir -p "$1/polakapi.app/Contents"; printf "%s\\n" "${SOURCE_ID:-com.rafaelje.polakapi}" > "$1/polakapi.app/Contents/Info.plist"; break; fi; shift; done; elif [ -f "$REGISTRATION_LOG" ]; then printf "detach|%s\\n" "$2" >> "$REGISTRATION_LOG"; fi',
    codesign:
      'case "$4" in */.polakapi-stage.*/*) [ "${STAGE_SIGNATURE_FAILURE:-0}" = 0 ] || exit 1;; esac; exit "${SIGNATURE_FAILURE:-0}"',
    ditto:
      'if [ "${NATIVE_METADATA:-0}" = 1 ]; then chmod 640 "$1/Contents/Info.plist"; /usr/bin/xattr -w com.polakapi.fixture "keep metadata" "$1/Contents/Info.plist"; exec /usr/bin/ditto "$@"; fi; if [ -n "${LATE_TARGET:-}" ]; then mkdir -p "$LATE_TARGET/Contents"; printf "com.example.foreign\\n" > "$LATE_TARGET/Contents/Info.plist"; printf "keep foreign" > "$LATE_TARGET/foreign"; fi; cp -R "$1" "$2"',
    PlistBuddy: 'cat "$3"',
    lsregister:
      '[ -d "$2" ] || exit 4; [ "$1" != -f ] || [ ! -e "$2/previous" ] || exit 5; printf "%s|%s\\n" "$1" "$2" >> "$REGISTRATION_LOG"; exit "${REGISTER_FAILURE:-0}"',
    mv: 'case "$1" in */.polakapi-stage.*/polakapi.app) [ "${ACTIVATE_FAILURE:-0}" = 0 ] || exit 1;; esac; exec /bin/mv "$@"',
  };
  for (const [name, body] of Object.entries(stubs)) {
    await writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  const script = path.join(scratch, "install.sh");
  await writeFile(
    script,
    (await readFile(installer, "utf8"))
      .replace("system_apps=/Applications", `system_apps='${system}'`)
      .replaceAll("/usr/libexec/PlistBuddy", path.join(bin, "PlistBuddy"))
      .replaceAll(
        "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister",
        path.join(bin, "lsregister"),
      ),
  );
  await startSource();
  const install = (args = [], env = {}) =>
    run(
      ["--source", source, ...args],
      {
        PATH: `${bin}:${process.env.PATH}`,
        PROBE_DIR: scratch,
        REGISTRATION_LOG: log,
        ...env,
      },
      script,
    );
  const app = async (dir, id = "com.rafaelje.polakapi") => {
    const bundle = path.join(dir, "polakapi.app");
    await mkdir(path.join(bundle, "Contents"), { recursive: true });
    await writeFile(path.join(bundle, "Contents/Info.plist"), id + "\n");
    await writeFile(path.join(bundle, "previous"), "old version");
    return bundle;
  };
  return { system, user, log, install, app };
}

testOnPosix(
  "macOS installs in system Applications and registers only the source and final app",
  async () => {
    const f = await macFixture();
    const result = await f.install();
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /System Applications/);
    assert.ok((await lstat(path.join(f.system, "polakapi.app"))).isDirectory());
    assert.equal(await lstat(f.user).catch(() => null), null);
    const calls = (await readFile(f.log, "utf8")).trim().split("\n");
    assert.equal(result.stderr, "");
    assert.equal(calls.length, 3);
    assert.match(calls[0], /^-u\|.*polakapi-install\..*\/mount\/polakapi\.app$/);
    assert.equal(calls[1], `-f|${f.system}/polakapi.app`);
    assert.equal(calls[2], `detach|${path.dirname(calls[0].slice(3))}`);
  },
);

for (const location of ["system", "user"]) {
  testOnPosix(`macOS upgrades the existing ${location} installation in place`, async () => {
    const f = await macFixture();
    const old = await f.app(f[location]);
    const result = await f.install();
    assert.equal(result.code, 0, result.stderr);
    assert.equal(await lstat(path.join(old, "previous")).catch(() => null), null);
    const other = location === "system" ? f.user : f.system;
    assert.equal(await lstat(path.join(other, "polakapi.app")).catch(() => null), null);
    assert.deepEqual(await readdir(f[location]), ["polakapi.app"]);
  });
}

testOnPosix("macOS refuses ambiguous locations but honors an explicit destination", async () => {
  const f = await macFixture();
  const system = await f.app(f.system);
  const user = await f.app(f.user);
  const settings = path.join(f.user, "settings");
  await writeFile(settings, "keep settings", { mode: 0o640 });
  const refused = await f.install();
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /multiple installations.*--install-dir/);
  assert.equal(await readFile(path.join(system, "previous"), "utf8"), "old version");
  assert.equal(await readFile(path.join(user, "previous"), "utf8"), "old version");
  const selected = await f.install(["--install-dir", f.user]);
  assert.equal(selected.code, 0, selected.stderr);
  assert.equal(await lstat(path.join(user, "previous")).catch(() => null), null);
  assert.equal(await readFile(path.join(system, "previous"), "utf8"), "old version");
  assert.equal(await readFile(settings, "utf8"), "keep settings");
  assert.equal((await lstat(settings)).mode & 0o777, 0o640);
});

testOnPosix(
  "macOS running-process guard preserves the selected app and custom reinstalls work",
  async () => {
    const f = await macFixture();
    const target = path.join(scratch, "Custom Applications");
    const old = await f.app(target);
    const refused = await f.install(["--install-dir", target], { RUNNING: "0" });
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /is running/);
    assert.equal(await readFile(path.join(old, "previous"), "utf8"), "old version");
    for (let i = 0; i < 2; i++) {
      const installed = await f.install(["--install-dir", target]);
      assert.equal(installed.code, 0, installed.stderr);
    }
    assert.equal(
      (await readFile(path.join(scratch, "pgrep-args"), "utf8")).trim(),
      `-f\n${target}/polakapi\\.app/Contents/MacOS/polakapi`,
    );
  },
);

testOnPosix(
  "macOS refuses unrelated bundles and symlinks without removing their bytes",
  async () => {
    const f = await macFixture();
    const collision = path.join(scratch, "collision");
    await mkdir(collision);
    const file = path.join(collision, "polakapi.app");
    await writeFile(file, "not a bundle");
    assert.notEqual((await f.install(["--install-dir", collision])).code, 0);
    assert.equal(await readFile(file, "utf8"), "not a bundle");
    assert.equal(await lstat(f.log).catch(() => null), null);
    const old = await f.app(f.user, "com.example.unrelated");
    const refused = await f.install(["--install-dir", f.user]);
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /bundle identity/);
    assert.equal(await readFile(path.join(old, "previous"), "utf8"), "old version");
    await symlink(old, path.join(f.system, "polakapi.app"));
    const linked = await f.install(["--install-dir", f.system]);
    assert.notEqual(linked.code, 0);
    assert.match(linked.stderr, /symlink/);
    assert.equal(await readFile(path.join(old, "previous"), "utf8"), "old version");
  },
);

testOnPosix(
  "macOS preserves the previous app when source validation or activation fails",
  async () => {
    const f = await macFixture();
    const old = await f.app(f.user);
    const previous = path.join(old, "previous");
    await chmod(previous, 0o600);
    await symlink("previous", path.join(old, "alias"));
    if (process.platform === "darwin") {
      await execFile("/usr/bin/xattr", ["-w", "com.polakapi.fixture", "old metadata", previous]);
    }
    for (const env of [
      { SOURCE_ID: "com.example.unrelated" },
      { SIGNATURE_FAILURE: "1" },
      { STAGE_SIGNATURE_FAILURE: "1" },
      { ACTIVATE_FAILURE: "1" },
    ]) {
      const result = await f.install(["--install-dir", f.user], env);
      assert.notEqual(result.code, 0);
      assert.equal(await readFile(path.join(old, "previous"), "utf8"), "old version");
      assert.equal((await lstat(previous)).mode & 0o777, 0o600);
      assert.equal(await readlink(path.join(old, "alias")), "previous");
      if (process.platform === "darwin") {
        const attr = await execFile("/usr/bin/xattr", ["-p", "com.polakapi.fixture", previous]);
        assert.equal(attr.stdout.trim(), "old metadata");
      }
      assert.deepEqual(await readdir(f.user), ["polakapi.app"]);
      assert.equal(await lstat(f.log).catch(() => null), null);
    }
  },
);

test(
  "macOS native ditto preserves source metadata",
  { skip: process.platform !== "darwin" },
  async () => {
    const f = await macFixture();
    const result = await f.install([], { NATIVE_METADATA: "1" });
    assert.equal(result.code, 0, result.stderr);
    const plist = path.join(f.system, "polakapi.app/Contents/Info.plist");
    assert.equal((await lstat(plist)).mode & 0o777, 0o640);
    const attr = await execFile("/usr/bin/xattr", ["-p", "com.polakapi.fixture", plist]);
    assert.equal(attr.stdout.trim(), "keep metadata");
  },
);

testOnPosix(
  "macOS reports registration failure without pretending installation failed",
  async () => {
    const f = await macFixture();
    const result = await f.install([], { REGISTER_FAILURE: "1" });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /registration.*Spotlight/);
    assert.ok((await lstat(path.join(f.system, "polakapi.app"))).isDirectory());
  },
);

testOnPosix(
  "macOS reports an unwritable destination without creating a fallback copy",
  async (t) => {
    if (process.getuid?.() === 0) return t.skip("root bypasses directory write permissions");
    const f = await macFixture();
    await chmod(f.system, 0o555);
    try {
      const result = await f.install();
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /not writable.*--install-dir/);
      assert.deepEqual(await readdir(f.system), []);
      assert.equal(await lstat(f.user).catch(() => null), null);
    } finally {
      await chmod(f.system, 0o755);
    }
  },
);

for (const existing of [false, true]) {
  testOnPosix(`macOS preserves a late foreign bundle (existing: ${existing})`, async () => {
    const f = await macFixture();
    if (existing) await f.app(f.user);
    const target = path.join(f.user, "polakapi.app");
    const result = await f.install(["--install-dir", f.user], { LATE_TARGET: target });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /bundle identity/);
    assert.equal(
      await readFile(path.join(target, "Contents/Info.plist"), "utf8"),
      "com.example.foreign\n",
    );
    assert.equal(await readFile(path.join(target, "foreign"), "utf8"), "keep foreign");
    assert.deepEqual(await readdir(f.user), ["polakapi.app"]);
    assert.equal(await lstat(f.log).catch(() => null), null);
  });
}

testOnPosix(
  "macOS preserves explicit-destination stdout on success and validation failure",
  async () => {
    const f = await macFixture();
    records.set("polakapi-1.2.3-macos-universal.dmg", "corrupt download");
    const failed = await f.install(["--install-dir", f.user]);
    assert.notEqual(failed.code, 0);
    assert.equal(failed.stdout, "");
    records.set("polakapi-1.2.3-macos-universal.dmg", "fixture dmg");
    const installed = await f.install(["--install-dir", f.user]);
    assert.equal(installed.code, 0, installed.stderr);
    assert.equal(installed.stdout, `Installed polakapi 1.2.3 in ${f.user}\n`);
  },
);

testOnPosix("rejects source control characters before downloads or installation", async () => {
  const target = path.join(scratch, "must-not-exist");
  for (const source of [
    "https://example.com/release\nhttps://evil.example",
    "https://example.com/release\n",
    "https://example.com/release\r\nX-Injected: yes",
    "https://example.com/release\t",
    "https://example.com/release\x01",
  ]) {
    const result = await run(["--source", source, "--install-dir", target]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /source must be HTTPS or explicit loopback HTTP/);
    await assert.rejects(lstat(target), { code: "ENOENT" });
  }
});

testOnPosix(
  "rejects malformed arguments, unsafe sources, and unsupported architectures before mutation",
  async () => {
    for (const args of [
      ["--unknown"],
      ["--version"],
      ["--source", "http://example.com/release"],
      ["--version", "1.2"],
      ["--source", "http://127.0.0.1:80@evil.example/release"],
      ["--source", "http://127.0.0.1@evil.example/release"],
      ["--source", "https://example.com/release?redirect=http://evil.example"],
      ["--source", "https://example.com/release#fragment"],
      ["--source", "https://example.com/release\nhttps://evil.example"],
      ["--source", "https://example.com/release\r\nX-Injected: yes"],
    ]) {
      const result = await run(args);
      assert.notEqual(result.code, 0, args.join(" "));
    }
    await writeFile(
      path.join(scratch, "test-bin", "uname"),
      '#!/bin/sh\ncase "$1" in -s) echo Linux;; -m) echo mips;; *) exit 1;; esac\n',
    );
    const result = await run(
      ["--source", "https://example.com", "--install-dir", path.join(scratch, "unused")],
      {
        PATH: `${path.join(scratch, "test-bin")}:${process.env.PATH}`,
      },
    );
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /architecture/i);
    assert.equal(
      await (await import("node:fs/promises"))
        .readdir(scratch)
        .then((items) => items.includes("unused")),
      false,
    );
  },
);

async function createGitBashStubs() {
  const bin = path.join(scratch, "bin");
  await mkdir(bin, { recursive: true });
  const log = path.join(scratch, "powershell-args.txt");
  await writeFile(path.join(bin, "uname"), "#!/bin/sh\necho MINGW64_NT-10.0\n");
  await writeFile(path.join(bin, "cygpath"), "#!/bin/sh\nprintf '%s' \"$2\"\n");
  await writeFile(
    path.join(bin, "powershell.exe"),
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\nexit 0\n`,
  );
  await Promise.all(
    ["uname", "cygpath", "powershell.exe"].map((name) => chmod(path.join(bin, name), 0o755)),
  );
  const gitBashDir = path.join(scratch, "gitbash");
  await mkdir(gitBashDir, { recursive: true });
  const script = path.join(gitBashDir, "install.sh");
  await copyFile(installer, script);
  await chmod(script, 0o755);
  return { bin, log, script };
}

testOnPosix("Git Bash verifies the downloaded PowerShell script before delegation", async () => {
  const { bin, log, script } = await createGitBashStubs();
  await startSource();
  const result = await run(
    ["--source", source, "--version", "1.2.3"],
    {
      PATH: `${bin}:${process.env.PATH}`,
    },
    script,
  );
  assert.equal(result.code, 0, result.stderr);
  const args = await readFile(log, "utf8");
  const argv = args.trimEnd().split("\n");
  assert.deepEqual(argv.slice(0, 4), ["-NoProfile", "-ExecutionPolicy", "RemoteSigned", "-File"]);
  assert.match(argv[4], /install\.ps1$/);
  assert.deepEqual(argv.slice(5), ["-Source", source, "-Version", "1.2.3"]);
  assert.doesNotMatch(args, /Bypass|Unrestricted|Set-ExecutionPolicy/i);
});

testOnPosix("Git Bash never invokes a checksum-corrupted PowerShell script", async () => {
  const { bin, log, script } = await createGitBashStubs();
  await startSource();
  records.set(
    "manifest.tsv",
    records
      .get("manifest.tsv")
      .replace(/(windows\tany\tinstall\.ps1\t)[a-f0-9]{64}/, `$1${"0".repeat(64)}`),
  );
  const result = await run(
    ["--source", source, "--version", "1.2.3"],
    {
      PATH: `${bin}:${process.env.PATH}`,
    },
    script,
  );
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /checksum verification failed/);
  await assert.rejects(readFile(log, "utf8"), { code: "ENOENT" });
});

testOnPosix("Malformed manifests preserve existing installation bytes", async () => {
  const target = path.join(scratch, "existing");
  await mkdir(target);
  await writeFile(path.join(target, "polakapi.AppImage"), "old executable");
  await writeFile(path.join(target, "workspace.json"), '{"preserve":true}');
  await startSource();
  const valid = records.get("manifest.tsv");
  for (const invalid of [
    valid + valid.split("\n")[2] + "\n",
    valid.replace("polakapi-1.2.3-linux-x64.AppImage", "../polakapi.AppImage"),
    valid.replace("1.2.3\tlinux", "1.2.4\tlinux"),
    valid.replace("version\tplatform", "bad\tplatform"),
  ]) {
    records.set("manifest.tsv", invalid);
    const result = await run(["--source", source, "--install-dir", target]);
    assert.notEqual(result.code, 0, result.stdout);
    assert.deepEqual(await readdir(target), ["polakapi.AppImage", "workspace.json"]);
    assert.equal(await readFile(path.join(target, "polakapi.AppImage"), "utf8"), "old executable");
    assert.equal(await readFile(path.join(target, "workspace.json"), "utf8"), '{"preserve":true}');
  }
});

testOnPosix("Redirect rejection leaves persisted bytes unchanged", async () => {
  const target = path.join(scratch, "existing");
  await mkdir(target);
  await writeFile(path.join(target, "polakapi.AppImage"), "old executable");
  let hits = 0;
  server = createServer((req, res) => {
    if (req.url === "/release-version.txt") res.end("1.2.3\n");
    else if (req.url === "/manifest.tsv")
      res.writeHead(302, { Location: `${source}/destination` }).end();
    else {
      hits++;
      res.end("unexpected");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  source = `http://127.0.0.1:${server.address().port}`;
  const result = await run(["--source", source, "--install-dir", target]);
  assert.notEqual(result.code, 0);
  assert.equal(hits, 0);
  assert.equal(await readFile(path.join(target, "polakapi.AppImage"), "utf8"), "old executable");
});

testOnPosix("Git Bash forwards installation paths with spaces under RemoteSigned", async () => {
  const { bin, log, script } = await createGitBashStubs();
  await startSource();
  const target = path.join(scratch, "Installed Apps");
  const result = await run(
    ["--source", source, "--version", "1.2.3", "--install-dir", target],
    { PATH: `${bin}:${process.env.PATH}` },
    script,
  );
  assert.equal(result.code, 0, result.stderr);
  const argv = (await readFile(log, "utf8")).trimEnd().split("\n");
  assert.deepEqual(argv.slice(0, 4), ["-NoProfile", "-ExecutionPolicy", "RemoteSigned", "-File"]);
  assert.deepEqual(argv.slice(5), ["-Source", source, "-Version", "1.2.3", "-InstallDir", target]);
});
