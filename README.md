# nteract install shell endpoint

This repository serves `https://sh.nteract.io`, a tiny shell bootstrap for the
nteract installer (Linux x64 and macOS Apple silicon/Intel).

The endpoint intentionally stays separate from the marketing site. It serves
plain shell, not HTML, and it does not install agent-specific integrations.

## How the installer is verified

The Vercel function does the signature check, so users need no `minisign`:

1. Follow `https://github.com/nteract/nteract/releases/latest/download/SHA256SUMS`
   without redirecting and read the tag from its `Location`. The tag must
   match `^v[0-9]+\.[0-9]+\.[0-9]+-stable\.[0-9]{12}$`.
2. Download `SHA256SUMS` and `SHA256SUMS.minisig` from that tag.
3. Verify the signature with `node:crypto` against the pinned stable key.
   The trusted comment must be exactly `nteract release <tag>`.
4. Take the `install-linux-release` sha256 from the verified `SHA256SUMS`.

The served script embeds the tag and that sha256. It downloads
`install-linux-release` from the tag, hashes it with `sha256sum` or
`shasum -a 256`, and runs it only on a match.

The script is one brace group, so a download cut short is a syntax error,
not a partial run. It `exec`s the installer, so signals and the exit status
are the installer's own. Traps don't survive `exec`, so the small temp dir
holding the installer stays in the temp folder after a run. Every failure
before that point removes it.

If any step fails, the endpoint serves a script that prints an error and
exits 1. It never falls back to an unverified installer or to `main`.

Pinned key (stable `SHA256SUMS` signing key, key ID `29BB02E597ACF83E`):

```
RWQ++KyX5QK7Kad7qdUsSgK1wSX8tyP9oi0E9izCzqYTkppp4Gf0UUF8
```

It matches the "Verifying a release" table in the nteract/nteract README.
A key rotation there needs the same change in `lib/release.js`. Releases
older than `v2.11.0-stable.202611261702` have no signed checksums and
cannot be served.

## Local development

```sh
npm test
npm run lint
vercel dev
```

`npm run test:live` also verifies the current latest release on GitHub.

## Production endpoint

```sh
curl --proto '=https' --tlsv1.2 -sSf https://sh.nteract.io | sh
```

Nightly installs require an explicit channel and tag:

```sh
curl --proto '=https' --tlsv1.2 -sSf https://sh.nteract.io | \
  sh -s -- --channel nightly --tag v2.4.1-nightly.YYYYMMDDHHMM
```

## Vercel domain setup

`sh.nteract.io` is added to the `install-sh` Vercel project under the `nteract`
team. If it ever needs to be recreated, add the domain to the Vercel project,
then configure DNS for the `sh` subdomain using the CNAME target Vercel reports:

```sh
vercel domains add sh.nteract.io
vercel domains inspect sh.nteract.io
```

If DNS for `nteract.io` is managed outside Vercel, add the reported `CNAME`
record through that DNS provider. If Vercel manages DNS, add the record there.

The endpoint sets a short CDN cache on purpose so the bootstrap can be updated
quickly while still being cacheable at the edge: 5 minutes for a verified
script, 30 seconds for the failure script.
