# Production release verification

Date: 2026-12-08

## Release identity

- Version: `0.2.8`
- Source commit: `68e197bed71973a561d8b3703b9f1176cbf56a75`
- Archive: `production-release.zip`
- Archive SHA-256: `8ec6f96f3e3a10981f4433ecbc5de79d4ddf31fde3a7a11d25f6ef853f47c3ea`
- ZIP members: 74, matching `.production-release-manifest.json`
- SHA-256 entries: 75 (the 74 packaged files plus the ZIP)

## Verification

- Extracted the ZIP and ran the production-release verifier against the extracted files: **PASS**.
- The verifier started the packaged server in production mode with isolated temporary data and a generated test-only `FIKRATAK_LINK_KEY`.
- Created and opened public links for `prospective`, `visits`, and `delivery`; confirmed visit/delivery details and a separate content-library selection for each offer.
- Retrieved each saved link through the authenticated link-copy API, exercising decryption with the configured environment key.
- Production import rehearsal: 3,000 synthetic rows created; repeat import unchanged; 100 updates successfully undone; unknown-column and duplicate-row checks passed.
- Secret scan: 0 private-key blocks and 0 credential literals. No database or backup files are in the archive.
- Ran the extracted Windows `start-production.cmd`; `/health` returned HTTP 200.
- Ran `bash -n` on the extracted Linux `start-production.sh`: **PASS**. A Linux runtime was not available on this Windows host, so the Linux launcher was syntax-checked rather than started.
- Independently compared ZIP entries with the manifest, checked the manifest commit against `git HEAD`, checked release version against the packaged `package.json`, and verified every SHA-256 entry: **PASS**.

The test key and all test data were temporary. No user link key or user database was read, changed, or included in the release.
