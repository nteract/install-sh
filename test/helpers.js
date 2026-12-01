import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

export const TAG = "v2.11.0-stable.202611261702";

/** A throwaway minisign keypair. `keyId` defaults to 8 random bytes. */
export function makeKey(keyId = randomBytes(8)) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  const publicKeyText = Buffer.concat([Buffer.from("Ed"), keyId, raw]).toString("base64");
  return { keyId, privateKey, publicKeyText };
}

/**
 * Sign `message` the way `minisign -S` does. `prehash` picks "ED"
 * (BLAKE2b-512, minisign's default) or legacy "Ed". `signingKeyId` lets a
 * test put a different key ID in the signature than the key's own.
 */
export function minisign(message, key, {
  trustedComment = `nteract release ${TAG}`,
  prehash = true,
  signingKeyId = key.keyId,
} = {}) {
  const data = Buffer.from(message);
  const signed = prehash ? createHash("blake2b512").update(data).digest() : data;
  const signature = sign(null, signed, key.privateKey);
  const sigLine = Buffer.concat([
    Buffer.from(prehash ? "ED" : "Ed"),
    signingKeyId,
    signature,
  ]).toString("base64");
  const globalSignature = sign(
    null,
    Buffer.concat([signature, Buffer.from(trustedComment)]),
    key.privateKey,
  ).toString("base64");
  return [
    "untrusted comment: signature from minisign secret key",
    sigLine,
    `trusted comment: ${trustedComment}`,
    globalSignature,
    "",
  ].join("\n");
}

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function sumsFor(entries) {
  return entries.map(([name, body]) => `${sha256(body)}  ${name}\n`).join("");
}

/**
 * A fetch that serves one fake release: the `releases/latest` redirect to
 * `tag`, plus the files in `assets` (a body, or a function of the fetch
 * init returning a Response). Records every URL it is asked for.
 */
export function fakeReleaseFetch({ tag = TAG, assets, latestLocation, latestStatus = 302 }) {
  const requests = [];
  const base = "https://github.com/nteract/nteract/releases";
  const fetch = async (url, init = {}) => {
    requests.push(`${init.method ?? "GET"} ${url}`);
    if (url === `${base}/latest/download/SHA256SUMS`) {
      return new Response(null, {
        status: latestStatus,
        headers: { location: latestLocation ?? `${base}/download/${tag}/SHA256SUMS` },
      });
    }
    const prefix = `${base}/download/${tag}/`;
    if (url.startsWith(prefix) && Object.hasOwn(assets, url.slice(prefix.length))) {
      const asset = assets[url.slice(prefix.length)];
      return typeof asset === "function" ? asset(init) : new Response(asset, { status: 200 });
    }
    return new Response("Not Found", { status: 404 });
  };
  return { fetch, requests };
}
