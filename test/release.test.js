import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { MinisignError, parsePublicKey, verifyMinisign } from "../lib/minisign.js";
import {
  ReleaseError,
  STABLE_KEY_ID,
  STABLE_PUBLIC_KEY,
  checksumFor,
  resolveLatestStableTag,
  resolveVerifiedInstaller,
  verifiedInstallerChecksum,
} from "../lib/release.js";
import { TAG, fakeReleaseFetch, makeKey, minisign, sha256, sumsFor } from "./helpers.js";

const INSTALLER = "#!/bin/sh\necho installer\n";
const SUMS = sumsFor([
  ["install-linux-release", INSTALLER],
  ["runt-linux-x64", "runt"],
]);

test("pinned key is the stable checksum key 29BB02E597ACF83E", () => {
  assert.equal(parsePublicKey(STABLE_PUBLIC_KEY).keyIdHex, STABLE_KEY_ID);
  assert.equal(STABLE_KEY_ID, "29BB02E597ACF83E");
});

test("pinned key verifies the real SHA256SUMS of v2.11.0-stable.202611261702", () => {
  const dir = new URL("./fixtures/v2.11.0-stable.202611261702/", import.meta.url);
  const sums = readFileSync(new URL("SHA256SUMS", dir));
  const signature = readFileSync(new URL("SHA256SUMS.minisig", dir), "utf8");

  assert.equal(
    verifiedInstallerChecksum({ tag: TAG, sums, signature, publicKey: STABLE_PUBLIC_KEY }),
    "499f135c64bf3659c2d85b44c71194665d8ba4efeceba06ead97abd31abad9e7",
  );
  assert.throws(
    () => verifiedInstallerChecksum({
      tag: "v2.11.0-stable.202611261703",
      sums,
      signature,
      publicKey: STABLE_PUBLIC_KEY,
    }),
    /signed for "nteract release v2\.11\.0-stable\.202611261702"/,
  );
});

test("valid prehashed (ED) and legacy (Ed) signatures pass", () => {
  const key = makeKey();
  for (const prehash of [true, false]) {
    const signature = minisign(SUMS, key, { prehash });
    assert.equal(
      verifyMinisign(SUMS, signature, key.publicKeyText),
      `nteract release ${TAG}`,
    );
    assert.equal(
      verifiedInstallerChecksum({ tag: TAG, sums: SUMS, signature, publicKey: key.publicKeyText }),
      sha256(INSTALLER),
    );
  }
});

test("tampered SHA256SUMS fails", () => {
  const key = makeKey();
  const signature = minisign(SUMS, key);
  const tampered = SUMS.replace(sha256(INSTALLER), sha256("#!/bin/sh\nevil\n"));
  assert.throws(
    () => verifiedInstallerChecksum({ tag: TAG, sums: tampered, signature, publicKey: key.publicKeyText }),
    /signature does not verify/,
  );
});

test("signature from a different key with the same key ID fails", () => {
  const key = makeKey();
  const impostor = makeKey(key.keyId);
  const signature = minisign(SUMS, impostor);
  assert.throws(
    () => verifyMinisign(SUMS, signature, key.publicKeyText),
    (err) => err instanceof MinisignError && /signature does not verify/.test(err.message),
  );
});

test("signature naming a different key ID fails", () => {
  const key = makeKey(Buffer.alloc(8, 0x11));
  const signature = minisign(SUMS, key, { signingKeyId: Buffer.alloc(8, 0x22) });
  assert.throws(
    () => verifyMinisign(SUMS, signature, key.publicKeyText),
    /key ID 2222222222222222 does not match 1111111111111111/,
  );
});

test("trusted comment naming another tag fails", () => {
  const key = makeKey();
  const signature = minisign(SUMS, key, {
    trustedComment: "nteract release v2.10.0-stable.202611011200",
  });
  assert.throws(
    () => verifiedInstallerChecksum({ tag: TAG, sums: SUMS, signature, publicKey: key.publicKeyText }),
    (err) => err instanceof ReleaseError && /signed for "nteract release v2\.10\.0/.test(err.message),
  );
});

test("trusted comment edited after signing fails", () => {
  const key = makeKey();
  const signature = minisign(SUMS, key, {
    trustedComment: "nteract release v2.10.0-stable.202611011200",
  }).replace("v2.10.0-stable.202611011200", TAG);
  assert.throws(
    () => verifyMinisign(SUMS, signature, key.publicKeyText),
    /trusted comment signature does not verify/,
  );
});

test("unknown signature algorithm fails", () => {
  const key = makeKey();
  const lines = minisign(SUMS, key).split("\n");
  const sig = Buffer.from(lines[1], "base64");
  sig.write("Xx", 0, "latin1");
  lines[1] = sig.toString("base64");
  assert.throws(() => verifyMinisign(SUMS, lines.join("\n"), key.publicKeyText), /unknown signature algorithm/);
});

test("missing or duplicate install-linux-release line fails", () => {
  const key = makeKey();
  const missing = sumsFor([["runt-linux-x64", "runt"]]);
  assert.throws(
    () => verifiedInstallerChecksum({
      tag: TAG,
      sums: missing,
      signature: minisign(missing, key),
      publicKey: key.publicKeyText,
    }),
    /0 lines for install-linux-release/,
  );
  assert.throws(() => checksumFor(SUMS + SUMS, "install-linux-release"), /2 lines/);
  // A name that only ends in the asset name is a different file.
  assert.throws(
    () => checksumFor(sumsFor([["evil/install-linux-release", "x"]]), "install-linux-release"),
    /0 lines/,
  );
  assert.throws(() => checksumFor("not a checksum line\n", "install-linux-release"), /malformed/);
});

test("resolveVerifiedInstaller follows the latest redirect and verifies", async () => {
  const key = makeKey();
  const { fetch, requests } = fakeReleaseFetch({
    assets: { SHA256SUMS: SUMS, "SHA256SUMS.minisig": minisign(SUMS, key) },
  });
  const release = await resolveVerifiedInstaller({ fetch, publicKey: key.publicKeyText });
  assert.equal(release.tag, TAG);
  assert.equal(release.sha256, sha256(INSTALLER));
  assert.deepEqual(requests.sort(), [
    "GET https://github.com/nteract/nteract/releases/download/v2.11.0-stable.202611261702/SHA256SUMS",
    "GET https://github.com/nteract/nteract/releases/download/v2.11.0-stable.202611261702/SHA256SUMS.minisig",
    "HEAD https://github.com/nteract/nteract/releases/latest/download/SHA256SUMS",
  ]);
});

test("resolveVerifiedInstaller fails without a signature", async () => {
  const key = makeKey();
  const { fetch } = fakeReleaseFetch({ assets: { SHA256SUMS: SUMS } });
  await assert.rejects(
    resolveVerifiedInstaller({ fetch, publicKey: key.publicKeyText }),
    /SHA256SUMS\.minisig returned HTTP 404/,
  );
});

test("latest redirect must name a stable tag on the nteract repo", async () => {
  const base = "https://github.com/nteract/nteract/releases/download";
  for (const [location, message] of [
    [`${base}/v2.11.0-nightly.202611261702/SHA256SUMS`, /not a stable tag/],
    [`${base}/v2.11.0-stable.202611261702%22%3Bid/SHA256SUMS`, /not a stable tag/],
    [`${base}/v2.11.0-stable.202611261702/x/SHA256SUMS`, /unexpected latest release redirect/],
    [`http://github.com/nteract/nteract/releases/download/${TAG}/SHA256SUMS`, /unexpected latest release redirect/],
    [`https://evil.example/nteract/nteract/releases/download/${TAG}/SHA256SUMS`, /unexpected latest release redirect/],
    [`${base}/${TAG}/install-linux-release`, /unexpected latest release redirect/],
  ]) {
    const { fetch } = fakeReleaseFetch({ assets: {}, latestLocation: location });
    await assert.rejects(resolveLatestStableTag({ fetch }), message, location);
  }

  const notRedirect = async () => new Response("ok", { status: 200 });
  await assert.rejects(resolveLatestStableTag({ fetch: notRedirect }), /expected a redirect/);
});

test("non-canonical base64 in a signature fails", () => {
  const key = makeKey();
  const lines = minisign(SUMS, key).split("\n");
  // 74 signature bytes encode as 99 characters plus one "=".
  assert.match(lines[1], /[^=]=$/);
  assert.equal(verifyMinisign(SUMS, lines.join("\n"), key.publicKeyText), `nteract release ${TAG}`);

  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const last = lines[1].at(-2);
  const padBits = alphabet[alphabet.indexOf(last) ^ 1];
  for (const [name, sigLine] of [
    ["extra padding", `${lines[1]}=`],
    ["missing padding", lines[1].slice(0, -1)],
    ["non-zero pad bits", `${lines[1].slice(0, -2)}${padBits}=`],
  ]) {
    const variant = [lines[0], sigLine, ...lines.slice(2)].join("\n");
    assert.throws(
      () => verifyMinisign(SUMS, variant, key.publicKeyText),
      /signature is not canonical base64/,
      name,
    );
  }
});

test("CRLF line ends verify without changing the signed bytes", () => {
  const key = makeKey();
  const crlfSums = SUMS.replaceAll("\n", "\r\n");
  const signature = minisign(crlfSums, key).replaceAll("\n", "\r\n");
  assert.equal(
    verifiedInstallerChecksum({ tag: TAG, sums: crlfSums, signature, publicKey: key.publicKeyText }),
    sha256(INSTALLER),
  );
  // The bytes checked are the bytes signed: LF content fails a CRLF signature.
  assert.throws(
    () => verifiedInstallerChecksum({ tag: TAG, sums: SUMS, signature, publicKey: key.publicKeyText }),
    /signature does not verify/,
  );
});

test("latest lookup accepts only real redirect statuses", async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const { fetch } = fakeReleaseFetch({ assets: {}, latestStatus: status });
    assert.equal(await resolveLatestStableTag({ fetch }), TAG, String(status));
  }
  for (const status of [200, 300, 304]) {
    const { fetch } = fakeReleaseFetch({ assets: {}, latestStatus: status });
    await assert.rejects(resolveLatestStableTag({ fetch }), /expected a redirect/, String(status));
  }
});

test("redirect errors never quote a query string", async () => {
  const base = "https://github.com/nteract/nteract/releases/download";
  for (const [location, message] of [
    [`${base}/${TAG}/SHA256SUMS?token=secret/SHA256SUMS`, /has a query string or fragment/],
    [`${base}/${TAG}/SHA256SUMS#secret`, /has a query string or fragment/],
    ["https://objects.example/nteract/SHA256SUMS?X-Amz-Signature=secret", /has a query string or fragment/],
    ["http://[secret", /is not a valid URL/],
  ]) {
    const { fetch } = fakeReleaseFetch({ assets: {}, latestLocation: location });
    await assert.rejects(resolveLatestStableTag({ fetch }), (err) => {
      assert.ok(err instanceof ReleaseError, location);
      assert.match(err.message, message, location);
      assert.doesNotMatch(err.message, /secret/, location);
      return true;
    });
  }
});

test("a failed download cancels its body and aborts the other one", async () => {
  let notFoundCancelled = false;
  let sumsAborted = false;
  const notFound = () => new Response(new ReadableStream({
    cancel() {
      notFoundCancelled = true;
    },
  }), { status: 404 });
  // A SHA256SUMS that never ends unless its request is aborted.
  const slowSums = (init) => new Response(new ReadableStream({
    start(controller) {
      init.signal.addEventListener("abort", () => {
        sumsAborted = true;
        controller.error(init.signal.reason);
      });
    },
  }), { status: 200 });
  const key = makeKey();
  const { fetch } = fakeReleaseFetch({
    assets: { SHA256SUMS: slowSums, "SHA256SUMS.minisig": notFound },
  });

  await assert.rejects(
    resolveVerifiedInstaller({ fetch, publicKey: key.publicKeyText }),
    /SHA256SUMS\.minisig returned HTTP 404/,
  );
  assert.equal(notFoundCancelled, true);
  assert.equal(sumsAborted, true);
});

test("Content-Length only gates unencoded bodies; the decoded size is the limit", async () => {
  const key = makeKey();
  const signature = minisign(SUMS, key);
  // An encoded length over the limit with a decoded body under it passes.
  const gzipped = () => new Response(signature, {
    status: 200,
    headers: { "content-encoding": "gzip", "content-length": "5000" },
  });
  const ok = fakeReleaseFetch({ assets: { SHA256SUMS: SUMS, "SHA256SUMS.minisig": gzipped } });
  const release = await resolveVerifiedInstaller({ fetch: ok.fetch, publicKey: key.publicKeyText });
  assert.equal(release.sha256, sha256(INSTALLER));

  // A decoded body over the limit fails whatever the header says.
  const big = () => new Response("x".repeat(4097), {
    status: 200,
    headers: { "content-encoding": "gzip", "content-length": "100" },
  });
  const tooBig = fakeReleaseFetch({ assets: { SHA256SUMS: SUMS, "SHA256SUMS.minisig": big } });
  await assert.rejects(
    resolveVerifiedInstaller({ fetch: tooBig.fetch, publicKey: key.publicKeyText }),
    /SHA256SUMS\.minisig is larger than 4096 bytes/,
  );
});

test("an endless chunked SHA256SUMS stops at the size limit", async () => {
  let cancelled = false;
  let served = 0;
  const endless = () => new Response(new ReadableStream({
    pull(controller) {
      served += 65536;
      controller.enqueue(new Uint8Array(65536));
    },
    cancel() {
      cancelled = true;
    },
  }), { status: 200 });
  const key = makeKey();
  const { fetch } = fakeReleaseFetch({
    assets: { SHA256SUMS: endless, "SHA256SUMS.minisig": minisign(SUMS, key) },
  });

  await assert.rejects(
    resolveVerifiedInstaller({ fetch, publicKey: key.publicKeyText }),
    /SHA256SUMS is larger than 1048576 bytes/,
  );
  assert.equal(cancelled, true);
  assert.ok(served <= 1048576 + 2 * 65536, `read ${served} bytes`);
});

test("a declared Content-Length over the limit fails before reading", async () => {
  // The body is empty, so only the Content-Length check can reject it.
  const big = () => new Response("", { status: 200, headers: { "content-length": "5000" } });
  const key = makeKey();
  const { fetch } = fakeReleaseFetch({
    assets: { SHA256SUMS: SUMS, "SHA256SUMS.minisig": big },
  });

  await assert.rejects(
    resolveVerifiedInstaller({ fetch, publicKey: key.publicKeyText }),
    /SHA256SUMS\.minisig is larger than 4096 bytes/,
  );
});

test(
  "live: the latest stable release verifies against the pinned key",
  { skip: process.env.NTERACT_LIVE_TESTS !== "1" && "set NTERACT_LIVE_TESTS=1 to run" },
  async () => {
    const release = await resolveVerifiedInstaller();
    assert.match(release.tag, /-stable\./);
    assert.match(release.sha256, /^[0-9a-f]{64}$/);
    assert.equal(release.keyId, STABLE_KEY_ID);
  },
);
