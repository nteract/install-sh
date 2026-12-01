import { MinisignError } from "../lib/minisign.js";
import { ReleaseError, resolveVerifiedInstaller } from "../lib/release.js";
import { failureScript, installerScript } from "../lib/script.js";

// A verified script is cached like any release pointer. A failure is cached
// briefly so one upstream blip does not stick at the edge.
export const VERIFIED_CACHE_CONTROL = "public, max-age=300, s-maxage=300";
export const FAILURE_CACHE_CONTROL = "public, max-age=0, s-maxage=30";

/**
 * A log line built from known parts. Our own errors carry messages we
 * wrote; anything else (fetch, URL parsing) may quote raw input, so only
 * its name and error code are kept.
 */
export function describeFailure(error) {
  if (error instanceof ReleaseError || error instanceof MinisignError) {
    return `${error.name}: ${error.message}`;
  }
  const name = typeof error?.name === "string" ? error.name : "Error";
  const code = error?.code ?? error?.cause?.code;
  return typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? `${name} (${code})` : name;
}

export function createHandler({ resolve = resolveVerifiedInstaller } = {}) {
  return async function handler(request, response) {
    response.setHeader("Content-Type", "text/x-shellscript; charset=utf-8");
    response.setHeader("X-Content-Type-Options", "nosniff");

    let script;
    let release;
    try {
      release = await resolve();
      script = installerScript(release);
    } catch (error) {
      console.error(`install-sh: could not verify the latest stable release: ${describeFailure(error)}`);
      // 200 on purpose: `curl -f` drops the body of a 5xx, and then `sh`
      // reads an empty script and exits 0 with no message.
      response.setHeader("Cache-Control", FAILURE_CACHE_CONTROL);
      response.status(200).send(failureScript());
      return;
    }

    response.setHeader("Cache-Control", VERIFIED_CACHE_CONTROL);
    response.setHeader("X-Nteract-Release", release.tag);
    response.status(200).send(script);
  };
}

export default createHandler();
