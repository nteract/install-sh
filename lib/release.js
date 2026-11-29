import { parsePublicKey, verifyMinisign } from "./minisign.js";

export const REPO_URL = "https://github.com/nteract/nteract";
export const INSTALLER_ASSET = "install-linux-release";

// Stable-channel SHA256SUMS signing key. Matches the "Verifying a release"
// table in the nteract/nteract README. Rotating the key means changing both.
export const STABLE_PUBLIC_KEY = "RWQ++KyX5QK7Kad7qdUsSgK1wSX8tyP9oi0E9izCzqYTkppp4Gf0UUF8";
export const STABLE_KEY_ID = "29BB02E597ACF83E";

export const STABLE_TAG = /^v[0-9]+\.[0-9]+\.[0-9]+-stable\.[0-9]{12}$/;
export const SHA256_HEX = /^[0-9a-f]{64}$/;

const FETCH_TIMEOUT_MS = 8000;
const MAX_SUMS_BYTES = 1024 * 1024;
const MAX_SIG_BYTES = 4096;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export class ReleaseError extends Error {
  constructor(message) {
    super(message);
    this.name = "ReleaseError";
  }
}

export function assetUrl(tag, asset) {
  return `${REPO_URL}/releases/download/${tag}/${asset}`;
}

const LATEST_TARGET_ORIGIN = "https://github.com";
const LATEST_TARGET_PATH = /^\/nteract\/nteract\/releases\/download\/([^/]+)\/SHA256SUMS$/;

/**
 * Ask GitHub which tag `releases/latest` points at. The redirect target is
 * `https://github.com/nteract/nteract/releases/download/<tag>/SHA256SUMS`
 * with no query or fragment; anything else fails. Error messages are
 * logged, so they never quote the raw Location.
 */
export async function resolveLatestStableTag({ fetch = globalThis.fetch } = {}) {
  const url = `${REPO_URL}/releases/latest/download/SHA256SUMS`;
  const res = await fetch(url, {
    method: "HEAD",
    redirect: "manual",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const location = res.headers.get("location");
  if (!REDIRECT_STATUSES.has(res.status) || !location) {
    throw new ReleaseError(`expected a redirect from ${url}, got HTTP ${res.status}`);
  }
  let target;
  try {
    target = new URL(location, url);
  } catch {
    throw new ReleaseError("latest release redirect is not a valid URL");
  }
  if (target.search !== "" || target.hash !== "") {
    throw new ReleaseError("latest release redirect has a query string or fragment");
  }
  const match = target.origin === LATEST_TARGET_ORIGIN
    ? LATEST_TARGET_PATH.exec(target.pathname)
    : null;
  if (!match) {
    throw new ReleaseError(
      `unexpected latest release redirect: ${target.origin}${target.pathname}`,
    );
  }
  const tag = match[1];
  if (!STABLE_TAG.test(tag)) {
    throw new ReleaseError(`latest release tag is not a stable tag: ${JSON.stringify(tag)}`);
  }
  return tag;
}

async function fetchAsset(fetch, tag, asset, maxBytes, signal) {
  const url = assetUrl(tag, asset);
  const res = await fetch(url, { signal });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new ReleaseError(`GET ${url} returned HTTP ${res.status}`);
  }
  const tooLarge = () => new ReleaseError(`${asset} is larger than ${maxBytes} bytes`);
  // Content-Length counts encoded bytes, the limit counts decoded ones, so
  // the early check only applies to unencoded bodies.
  const encoding = res.headers.get("content-encoding");
  if (!encoding || encoding === "identity") {
    const declared = Number(res.headers.get("content-length"));
    if (declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw tooLarge();
    }
  }
  // Count decoded bytes as they arrive, so an oversized or endless body
  // stops at the limit instead of filling memory.
  const chunks = [];
  let total = 0;
  if (res.body) {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw tooLarge();
      }
      chunks.push(value);
    }
  }
  return Buffer.concat(chunks, total);
}

/**
 * Find the sha256 for `asset` in a SHA256SUMS file (`<hex>  <name>` lines,
 * as written by sha256sum, LF or CRLF). Exactly one line must name it.
 */
export function checksumFor(sums, asset) {
  const matches = [];
  for (const raw of String(sums).split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line === "") continue;
    const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (!m) {
      throw new ReleaseError(`malformed SHA256SUMS line: ${JSON.stringify(line)}`);
    }
    if (m[2] === asset) matches.push(m[1]);
  }
  if (matches.length !== 1) {
    throw new ReleaseError(`SHA256SUMS has ${matches.length} lines for ${asset}, expected 1`);
  }
  return matches[0];
}

/**
 * Check SHA256SUMS against its signature and the tag it was served under,
 * then return the installer's sha256.
 */
export function verifiedInstallerChecksum({ tag, sums, signature, publicKey }) {
  if (!STABLE_TAG.test(tag)) {
    throw new ReleaseError(`not a stable tag: ${JSON.stringify(tag)}`);
  }
  const comment = verifyMinisign(sums, signature, publicKey);
  if (comment !== `nteract release ${tag}`) {
    throw new ReleaseError(
      `SHA256SUMS is signed for ${JSON.stringify(comment)}, not "nteract release ${tag}"`,
    );
  }
  const sha256 = checksumFor(sums.toString("utf8"), INSTALLER_ASSET);
  if (!SHA256_HEX.test(sha256)) {
    throw new ReleaseError("installer checksum is not a sha256");
  }
  return sha256;
}

/**
 * Resolve the latest stable release and the verified sha256 of its
 * installer. Throws on any failure; callers must not fall back to an
 * unverified installer.
 */
export async function resolveVerifiedInstaller({
  fetch = globalThis.fetch,
  publicKey = STABLE_PUBLIC_KEY,
} = {}) {
  const tag = await resolveLatestStableTag({ fetch });
  // One signal for the pair: when either download fails, stop the other.
  const failed = new AbortController();
  const signal = AbortSignal.any([failed.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]);
  let sums;
  let signature;
  try {
    [sums, signature] = await Promise.all([
      fetchAsset(fetch, tag, "SHA256SUMS", MAX_SUMS_BYTES, signal),
      fetchAsset(fetch, tag, "SHA256SUMS.minisig", MAX_SIG_BYTES, signal),
    ]);
  } catch (error) {
    failed.abort();
    throw error;
  }
  const sha256 = verifiedInstallerChecksum({
    tag,
    sums,
    signature: signature.toString("utf8"),
    publicKey,
  });
  return { tag, sha256, keyId: parsePublicKey(publicKey).keyIdHex };
}
