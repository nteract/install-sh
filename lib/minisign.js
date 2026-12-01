import { createHash, createPublicKey, verify } from "node:crypto";

// Minisign verification on node:crypto alone.
//
// Formats (https://jedisct1.github.io/minisign/):
//   public key  base64( "Ed" | key_id[8] | ed25519_pk[32] )
//   .minisig    untrusted comment: <text>
//               base64( alg[2] | key_id[8] | signature[64] )
//               trusted comment: <text>
//               base64( global_signature[64] )
//
// alg "Ed" signs the file bytes. alg "ED" signs BLAKE2b-512 of the file.
// The global signature covers signature[64] | trusted comment text, which
// binds the trusted comment to the file signature.

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const UNTRUSTED_PREFIX = "untrusted comment: ";
const TRUSTED_PREFIX = "trusted comment: ";

export class MinisignError extends Error {
  constructor(message) {
    super(message);
    this.name = "MinisignError";
  }
}

function decodeBase64(text, length, what) {
  if (!BASE64.test(text)) {
    throw new MinisignError(`${what} is not base64`);
  }
  const bytes = Buffer.from(text, "base64");
  if (bytes.length !== length) {
    throw new MinisignError(`${what} has ${bytes.length} bytes, expected ${length}`);
  }
  // Buffer.from tolerates missing or extra padding and stray pad bits.
  // Accept only the one canonical encoding of these bytes.
  if (bytes.toString("base64") !== text) {
    throw new MinisignError(`${what} is not canonical base64`);
  }
  return bytes;
}

/**
 * Key IDs print as the 8 key ID bytes read little-endian, in upper-case hex,
 * the same way `minisign` shows them.
 */
export function formatKeyId(keyIdBytes) {
  return Buffer.from(keyIdBytes).reverse().toString("hex").toUpperCase();
}

/**
 * Parse a minisign public key given as its base64 line.
 */
export function parsePublicKey(base64Key) {
  const bytes = decodeBase64(String(base64Key), 42, "public key");
  if (bytes.subarray(0, 2).toString("latin1") !== "Ed") {
    throw new MinisignError("public key algorithm is not Ed25519");
  }
  const keyId = bytes.subarray(2, 10);
  const raw = bytes.subarray(10, 42);
  const key = createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") },
    format: "jwk",
  });
  return { keyId, keyIdHex: formatKeyId(keyId), key };
}

/**
 * Parse a .minisig file. Lines end in LF or CRLF; one trailing line end is
 * allowed. Like minisign, the CR is not part of the trusted comment.
 */
export function parseSignature(text) {
  const lines = String(text)
    .split("\n")
    .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  if (lines.length === 5 && lines[4] === "") lines.pop();
  if (lines.length !== 4) {
    throw new MinisignError("signature file must have exactly four lines");
  }
  const [untrusted, sigLine, trusted, globalLine] = lines;
  if (!untrusted.startsWith(UNTRUSTED_PREFIX)) {
    throw new MinisignError("signature file has no untrusted comment line");
  }
  if (!trusted.startsWith(TRUSTED_PREFIX)) {
    throw new MinisignError("signature file has no trusted comment line");
  }
  const sigBytes = decodeBase64(sigLine, 74, "signature");
  const algorithm = sigBytes.subarray(0, 2).toString("latin1");
  if (algorithm !== "Ed" && algorithm !== "ED") {
    throw new MinisignError(`unknown signature algorithm ${JSON.stringify(algorithm)}`);
  }
  return {
    algorithm,
    keyId: sigBytes.subarray(2, 10),
    signature: sigBytes.subarray(10, 74),
    trustedComment: trusted.slice(TRUSTED_PREFIX.length),
    globalSignature: decodeBase64(globalLine, 64, "global signature"),
  };
}

/**
 * Verify `message` against a minisign signature and public key.
 * Returns the trusted comment. Throws MinisignError on any failure.
 */
export function verifyMinisign(message, signatureText, publicKeyText) {
  const publicKey = parsePublicKey(publicKeyText);
  const sig = parseSignature(signatureText);

  if (!sig.keyId.equals(publicKey.keyId)) {
    throw new MinisignError(
      `signature key ID ${formatKeyId(sig.keyId)} does not match ${publicKey.keyIdHex}`,
    );
  }

  const data = Buffer.from(message);
  const signed = sig.algorithm === "ED"
    ? createHash("blake2b512").update(data).digest()
    : data;
  if (!verify(null, signed, publicKey.key, sig.signature)) {
    throw new MinisignError("signature does not verify");
  }

  const comment = Buffer.from(sig.trustedComment, "utf8");
  const globalMessage = Buffer.concat([sig.signature, comment]);
  if (!verify(null, globalMessage, publicKey.key, sig.globalSignature)) {
    throw new MinisignError("trusted comment signature does not verify");
  }

  return sig.trustedComment;
}
