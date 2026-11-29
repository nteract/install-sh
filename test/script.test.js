import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createHandler } from "../api/index.js";
import { resolveVerifiedInstaller } from "../lib/release.js";
import { failureScript, installerScript } from "../lib/script.js";
import { TAG, fakeReleaseFetch, makeKey, minisign, sha256, sumsFor } from "./helpers.js";

const INSTALLER_URL =
  `https://github.com/nteract/nteract/releases/download/${TAG}/install-linux-release`;
const HASH = "499f135c64bf3659c2d85b44c71194665d8ba4efeceba06ead97abd31abad9e7";

const fakeInstallerBody = (execLog) =>
  `#!/bin/sh\necho "fake installer $*" > "${execLog}"\n`;

// Logs its argument count, each argument on its own line, then whatever it
// can read from stdin to `${execLog}.stdin`.
const argvInstallerBody = (execLog) =>
  `#!/bin/sh\n{ echo "$#"; for arg in "$@"; do echo "$arg"; done; } > "${execLog}"\ncat > "${execLog}.stdin"\n`;

const SHELLS = ["/bin/sh", "/bin/dash", "/usr/bin/dash", "/bin/bash"].filter(existsSync);

function writeExecutable(path, body) {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

/**
 * A sandbox with a PATH of only the commands the bootstrap needs, a fake
 * uname, and a fake `curl` or `wget` that serves `servedInstaller` for any
 * URL and logs the URL it was asked for.
 */
function sandbox(t, { downloader, servedInstaller, hasher = "auto", os = "Linux", arch = "x86_64" }) {
  const dir = mkdtempSync(join(tmpdir(), "nteract-install-sh-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));

  const binDir = join(dir, "bin");
  const fakes = join(dir, "fakes");
  mkdirSync(binDir);
  mkdirSync(fakes);

  const paths = {
    dir,
    downloadedLog: join(dir, "downloaded.log"),
    execLog: join(dir, "exec.log"),
    served: join(dir, "served-install-linux-release"),
    tmpdir: join(dir, "tmp"),
  };
  mkdirSync(paths.tmpdir);
  paths.tmpEntries = () => readdirSync(paths.tmpdir);
  writeFileSync(paths.served, servedInstaller(paths.execLog));

  const linkCommand = (name) => {
    for (const candidate of [`/bin/${name}`, `/usr/bin/${name}`, `/sbin/${name}`]) {
      if (existsSync(candidate)) {
        symlinkSync(candidate, join(binDir, name));
        return true;
      }
    }
    return false;
  };
  for (const command of ["chmod", "cat", "rm"]) {
    assert.ok(linkCommand(command), `missing test command: ${command}`);
  }
  // macOS mktemp -d ignores TMPDIR, so make the temp dir somewhere the test
  // can check for leftovers.
  const realMktemp = ["/bin/mktemp", "/usr/bin/mktemp"].find(existsSync);
  assert.ok(realMktemp, "missing test command: mktemp");
  writeExecutable(
    join(binDir, "mktemp"),
    `#!/bin/sh\nexec ${realMktemp} -d "${paths.tmpdir}/nteract.XXXXXX"\n`,
  );

  const hashers = hasher === "auto" ? ["sha256sum", "shasum"] : hasher ? [hasher] : [];
  if (hashers.length > 0) {
    assert.ok(hashers.some(linkCommand), `missing test command: ${hashers.join(" or ")}`);
  }

  writeExecutable(
    join(fakes, "uname"),
    `#!/bin/sh\ncase "\${1:-}" in\n  -s) echo ${os} ;;\n  -m) echo ${arch} ;;\n  *) echo ${os} ;;\nesac\n`,
  );
  symlinkSync(join(fakes, "uname"), join(binDir, "uname"));

  // Both fakes take the URL as the last non-option argument and the output
  // path after -o (curl) or -O (wget).
  const outFlag = downloader === "curl" ? "-o" : "-O";
  writeExecutable(
    join(fakes, downloader),
    `#!/bin/sh\nset -eu\nout=""\nurl=""\nwhile [ "$#" -gt 0 ]; do\n  case "$1" in\n    ${outFlag}) out="$2"; shift 2 ;;\n    -*) shift ;;\n    *) url="$1"; shift ;;\n  esac\ndone\necho "$url" >> "${paths.downloadedLog}"\ncat "${paths.served}" > "$out"\n`,
  );
  symlinkSync(join(fakes, downloader), join(binDir, downloader));

  paths.binDir = binDir;
  paths.env = { HOME: dir, PATH: binDir, TMPDIR: paths.tmpdir };
  // Runs `sh install.sh args`, or with `stdin: true` pipes the script in
  // as `sh -s -- args` does under `curl | sh -s --`.
  paths.run = (script, args = [], { shell = "/bin/sh", stdin = false } = {}) => {
    if (stdin) {
      return spawnSync(shell, ["-s", "--", ...args], {
        env: paths.env,
        encoding: "utf8",
        input: script,
      });
    }
    const scriptPath = join(dir, "install.sh");
    writeFileSync(scriptPath, script);
    return spawnSync(shell, [scriptPath, ...args], { env: paths.env, encoding: "utf8" });
  };
  return paths;
}

function fakeResponse() {
  const res = { headers: {}, statusCode: undefined, body: undefined };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.status = (code) => { res.statusCode = code; return res; };
  res.send = (body) => { res.body = body; return res; };
  return res;
}

test("bootstrap pins the tag, the URL and the signed checksum", () => {
  const script = installerScript({ tag: TAG, sha256: HASH });

  assert.match(script, /^#!\/bin\/sh\nset -eu\n/);
  assert.match(script, /Linux:x86_64\|Linux:amd64\|Darwin:arm64\|Darwin:x86_64/);
  assert.match(script, /curl --proto '=https' --tlsv1\.2 -fsSL/);
  assert.match(script, /wget -O "\$dest" "\$url"/);
  assert.match(script, /curl or wget is required to install nteract/);
  assert.ok(script.includes(`tag="${TAG}"`));
  assert.ok(script.includes(`expected_sha256="${HASH}"`));
  assert.ok(script.includes(`installer_url="${INSTALLER_URL}"`));
  assert.match(script, /sha256sum or shasum is required/);
  assert.match(script, /"\$installer" "\$@" \|\| status=\$\?\n  exit "\$status"/);
  assert.match(script, /\nmain "\$@"\n$/);
  assert.match(script, /sha256_cmd < "\$installer"/);
});

test("bootstrap never reaches for main or minisign", () => {
  const script = installerScript({ tag: TAG, sha256: HASH });

  assert.doesNotMatch(script, /raw\.githubusercontent\.com/);
  assert.doesNotMatch(script, /\/main\//);
  assert.doesNotMatch(script, /minisign/);
});

test("installerScript refuses values that are not a stable tag and a sha256", () => {
  for (const tag of [
    undefined,
    "",
    "v2.11.0-nightly.202611261702",
    "v2.11.0-stable.2026112617",
    `${TAG}"; rm -rf ~; echo "`,
    `${TAG}\n`,
    "$(id)",
  ]) {
    assert.throws(() => installerScript({ tag, sha256: HASH }), TypeError, String(tag));
  }
  for (const sha256 of [undefined, "", HASH.toUpperCase(), HASH.slice(1), `${HASH}0`, `${HASH.slice(0, 63)}"`]) {
    assert.throws(() => installerScript({ tag: TAG, sha256 }), TypeError, String(sha256));
  }
});

test("generated scripts pass sh -n", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nteract-install-sh-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  for (const [name, script] of [
    ["verified.sh", installerScript({ tag: TAG, sha256: HASH })],
    ["failure.sh", failureScript()],
  ]) {
    const path = join(dir, name);
    writeFileSync(path, script);
    const result = spawnSync("/bin/sh", ["-n", path], { encoding: "utf8" });
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
  }
});

test("end to end: a signed release resolves, downloads, verifies and runs", async (t) => {
  for (const shell of SHELLS) {
    // Server side: a fake release signed with a throwaway key.
    const env = sandbox(t, { downloader: "curl", servedInstaller: argvInstallerBody });
    const installer = readFileSync(env.served);
    const sums = sumsFor([["install-linux-release", installer], ["runt-linux-x64", "runt"]]);
    const key = makeKey();
    const { fetch } = fakeReleaseFetch({
      assets: { SHA256SUMS: sums, "SHA256SUMS.minisig": minisign(sums, key) },
    });
    const release = await resolveVerifiedInstaller({ fetch, publicKey: key.publicKeyText });
    assert.equal(release.sha256, sha256(installer));

    // Client side: `curl … | sh -s -- …` with fake curl serving the same bytes.
    const result = env.run(installerScript(release), ["--headless", "two words", ""], {
      shell,
      stdin: true,
    });

    assert.equal(result.status, 0, `${shell}: ${result.stderr}\n${result.stdout}`);
    assert.equal(readFileSync(env.downloadedLog, "utf8").trim(), INSTALLER_URL);
    assert.deepEqual(readFileSync(env.execLog, "utf8").split("\n"), [
      "3",
      "--headless",
      "two words",
      "",
      "",
    ], shell);
    // The installer reads the end of the pipe, not the rest of the script.
    assert.equal(readFileSync(`${env.execLog}.stdin`, "utf8"), "", shell);
    assert.match(result.stderr, new RegExp(`Verified install-linux-release for ${TAG.replaceAll(".", "\\.")}`));
    assert.deepEqual(env.tmpEntries(), [], `${shell}: temp dir left behind`);
  }
});

test("bootstrap passes the installer's exit status through and cleans up", (t) => {
  for (const shell of SHELLS) {
    const env = sandbox(t, {
      downloader: "curl",
      servedInstaller: (execLog) => `#!/bin/sh\necho ran > "${execLog}"\nexit 7\n`,
    });
    const script = installerScript({ tag: TAG, sha256: sha256(readFileSync(env.served)) });

    const result = env.run(script, [], { shell, stdin: true });

    assert.equal(result.status, 7, `${shell}: ${result.stderr}`);
    assert.equal(readFileSync(env.execLog, "utf8").trim(), "ran");
    assert.deepEqual(env.tmpEntries(), [], `${shell}: temp dir left behind`);
  }
});

test("a signal after the checksum check stops the bootstrap before the installer runs", { timeout: 30000 }, async (t) => {
  for (const shell of SHELLS) {
    const env = sandbox(t, { downloader: "curl", servedInstaller: fakeInstallerBody, hasher: null });
    const hash = sha256(readFileSync(env.served));
    const pidFile = join(env.dir, "shell.pid");
    // A sha256sum that reports the right hash, after sending TERM to the
    // bootstrap shell: the signal lands between the check and the run.
    writeExecutable(
      join(env.binDir, "sha256sum"),
      `#!/bin/sh\nkill -TERM "$(cat "${pidFile}")"\ncat > /dev/null\necho "${hash}  -"\n`,
    );
    const scriptPath = join(env.dir, "install.sh");
    writeFileSync(scriptPath, installerScript({ tag: TAG, sha256: hash }));

    const child = spawn(shell, [scriptPath], {
      env: env.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    writeFileSync(pidFile, String(child.pid));
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const [code, signal] = await new Promise((resolve) => {
      child.on("close", (...args) => resolve(args));
    });

    assert.equal(code, 143, `${shell}: code=${code} signal=${signal} ${stderr}`);
    assert.doesNotMatch(stderr, /Verified/, shell);
    assert.equal(existsSync(env.execLog), false, `${shell}: installer ran after TERM`);
    assert.deepEqual(env.tmpEntries(), [], `${shell}: temp dir left behind`);
  }
});

test("bootstrap refuses an installer that does not match the checksum", (t) => {
  const env = sandbox(t, {
    downloader: "curl",
    servedInstaller: (execLog) => `#!/bin/sh\necho "tampered $*" > "${execLog}"\n`,
  });

  const result = env.run(installerScript({ tag: TAG, sha256: HASH }), ["--headless"]);

  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /does not match its signed checksum\. Not running it\./);
  assert.ok(result.stderr.includes(`expected sha256: ${HASH}`));
  assert.ok(result.stderr.includes(`actual sha256:   ${sha256(readFileSync(env.served))}`));
  assert.equal(existsSync(env.execLog), false, "tampered installer must not run");
  assert.deepEqual(env.tmpEntries(), [], "temp dir left behind");
});

test("bootstrap can fetch with wget when curl is unavailable", (t) => {
  const env = sandbox(t, { downloader: "wget", servedInstaller: fakeInstallerBody });
  const script = installerScript({ tag: TAG, sha256: sha256(readFileSync(env.served)) });

  const result = env.run(script, ["--headless"]);

  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  assert.equal(readFileSync(env.downloadedLog, "utf8").trim(), INSTALLER_URL);
  assert.equal(readFileSync(env.execLog, "utf8").trim(), "fake installer --headless");
});

test("bootstrap verifies with whichever of sha256sum and shasum exists", (t) => {
  for (const hasher of ["sha256sum", "shasum"]) {
    if (![`/bin/${hasher}`, `/usr/bin/${hasher}`, `/sbin/${hasher}`].some(existsSync)) {
      t.diagnostic(`${hasher} not installed; skipped`);
      continue;
    }
    const env = sandbox(t, { downloader: "curl", servedInstaller: fakeInstallerBody, hasher });
    const script = installerScript({ tag: TAG, sha256: sha256(readFileSync(env.served)) });
    const result = env.run(script);
    assert.equal(result.status, 0, `${hasher}: ${result.stderr}`);
    assert.equal(readFileSync(env.execLog, "utf8").trim(), "fake installer");
  }
});

test("bootstrap stops before downloading when no sha256 tool exists", (t) => {
  const env = sandbox(t, { downloader: "curl", servedInstaller: fakeInstallerBody, hasher: null });

  const result = env.run(installerScript({ tag: TAG, sha256: HASH }));

  assert.equal(result.status, 1);
  assert.match(result.stderr, /sha256sum or shasum is required/);
  assert.equal(existsSync(env.downloadedLog), false);
});

test("unsupported platforms get guidance, not a bare failure", (t) => {
  const script = installerScript({ tag: TAG, sha256: HASH });
  assert.match(script, /Linux x64 and macOS \(Apple silicon, Intel\)/);
  assert.match(script, /github\.com\/nteract\/nteract\/releases/);

  const env = sandbox(t, {
    downloader: "curl",
    servedInstaller: fakeInstallerBody,
    os: "Linux",
    arch: "aarch64",
  });
  const result = env.run(script);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /supports Linux x64 and macOS/);
  assert.equal(existsSync(env.downloadedLog), false);
});

test("failure script installs nothing and exits non-zero", (t) => {
  const script = failureScript();
  assert.doesNotMatch(script, /curl|wget|exec /);

  const env = sandbox(t, { downloader: "curl", servedInstaller: fakeInstallerBody });
  const result = env.run(script);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /could not verify the latest nteract release/);
  assert.match(result.stderr, /https:\/\/github\.com\/nteract\/nteract\/releases/);
  assert.equal(existsSync(env.downloadedLog), false);
});

test("handler serves the verified script with the normal cache", async () => {
  const handler = createHandler({ resolve: async () => ({ tag: TAG, sha256: HASH }) });
  const res = fakeResponse();

  await handler({}, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["content-type"], "text/x-shellscript; charset=utf-8");
  assert.equal(res.headers["cache-control"], "public, max-age=300, s-maxage=300");
  assert.equal(res.headers["x-nteract-release"], TAG);
  assert.equal(res.body, installerScript({ tag: TAG, sha256: HASH }));
});

test("handler fails closed with a short cache when verification fails", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const resolve of [
    async () => { throw new Error("signature does not verify"); },
    async () => ({ tag: `${TAG}; id`, sha256: HASH }),
  ]) {
    const res = fakeResponse();
    await createHandler({ resolve })({}, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["cache-control"], "public, max-age=0, s-maxage=30");
    assert.equal(res.headers["x-nteract-release"], undefined);
    assert.equal(res.body, failureScript());
  }
});

test("bootstrap does not install agent integrations", () => {
  const script = installerScript({ tag: TAG, sha256: HASH });

  assert.doesNotMatch(script, /npm:@nteract\/pi/);
  assert.doesNotMatch(script, /\bpi install\b/);
  assert.doesNotMatch(script, /claude|cursor|windsurf/i);
});
