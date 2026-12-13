# Public book catalog and release workflow

The existing `data/books.json` remains the canonical public book catalog. A permanent Hawkins Hollow ID identifies the story, independently of editions, ISBNs, ASINs and retailers. `publicPagePath` pins its existing public URL. Never create a second book record when another edition or distribution channel becomes available.

## Availability sources

- Print: existing live KDP workbook records are adapted at build time into print editions. Original identifiers and URLs are preserved. This adapter is one print source, not the definition of print availability.
- Other print editions: a canonical book can contain `printEditions`, with a unique `editionId`, `format`, `status`, optional publisher, edition-specific identifiers and multiple retailer/distribution `links`. Identifiers can contain `isbn13`, `isbn10`, `isbn`, `asin` and `isbnOwnership` (`publisher-owned`, `platform-assigned`, or `not-recorded`). No ISBN or ASIN is required to discover a verified released book. Only released editions with explicitly verified HTTPS access links become available.
- Narrated library: `availability.subscription` contains an explicit `released` state, exact existing reader URL and the successful release identity. Production folders, completed manuscripts, narration and pending candidates do not establish availability.
- Generated indexes and reconciliation reports are projections of these sources, never separately maintained catalogs.

The build derives four states: print-only, subscription-only, both, neither. Neither stays off public shelves and the sitemap. Print and subscription filters both include books available in both formats. Book pages remain public; the reader continues to enforce free-access schedules and membership permissions.

A released catalog record with its pinned path, series, cover and description can be rendered on a clean Pages runner without a local production folder. The projection does not invent manuscript or media files. Imported canonical cast and source metadata supply book pages and character trails consistently; missing required public metadata still stops the build. Source-only folders never establish release availability.

## Adding a library release

After the normal library release has actually passed delivery verification, run `node scripts/import-library-release.js <verified-release-directory>` as part of its website candidate preparation. The current receipt contract uses `final-release-verification.json`, `backend-refresh-result.json`, and the release's existing `candidate/production/full-library-manifest.json` and `candidate/worker/free/content.mjs`. The importer checks release identities, updates the existing canonical records, retrieves existing master descriptions, pins new public paths, and reuses verified free-resource URLs. It creates only appropriately sized public cover images locally; it never uploads reader media or changes hosted services.

The receipt status must attest a completed public release; do not use a staging manifest as release approval. Later release tools use `verified-library-release-complete` with the same verification contract. A previously released title disappearing from the full manifest stops the import for review rather than silently withdrawing it or advertising stale availability. Do not hand-maintain a second public title list.

## Adding print availability later

For KDP, update the established authoritative workbook with actual Live status and verified edition purchasing links. For another channel, add the verified edition to `printEditions` on the existing book. Keep its ID and `publicPagePath`. Do not create placeholder editions, speculative ISBNs or retailer links. Publication requires the usual reviewed website release.

## Candidate checks and publication

Run the full available Node test suite serially, strict `npm run build`, `npm run library:verify`, the unified catalog output tests, and desktop/mobile browser checks. Local candidate builds require a candidate `HH_SITEMAP_DEPLOYMENT_DATE`; the actual publication workflow supplies its own deployment date and trusted prior sitemap ledger. Compare every prior sitemap URL before approval. IndexNow submission remains part of the approved publication workflow only.

Final release validation must also use the real canonical inputs restored by Pages in an isolated workspace. Keep an owner's editing Library untouched when it differs from the already-published sources. Existing book-review fingerprints remain pinned to those approved published archives until a reviewed source release replaces them. Reuse unchanged hosting receipts only when their source hashes match the restored inputs. The sitemap-preservation baseline is a checked-in test fixture, not an ignored generated-file dependency.

This catalog change requires one main website GitHub Pages publication after owner approval. It requires no Render deployment, Cloudflare publication, new credentials, paid service, checkpoint or financial operation. Public reader authentication and existing free resource access are reused unchanged.

## Theme recordings

`Library/Theme Songs` is the authoritative local recording collection. Reconcile the entire folder against the existing `data/page-themes.json`, `data/page-theme-publication.json` and completed library free-resource release receipts before proposing uploads. Match recordings by canonical owner and SHA-256, not filename wording alone. A verified recording already delivered through the existing free-resource route is reused at that URL; it must not be uploaded again merely to put it in a different bucket path.

Only a uniquely designated primary for an actually released book is automatically eligible for a proposed book-song release. Preserve alternate and provisional recordings locally. Missing primary designations, unverified owners and unreleased books remain review items. Existing approved alternate public recordings remain available. Never replace or regenerate approved audio as part of a catalog update.

The December 9 candidate identifies eight missing primary recordings for HH-F-0033–HH-F-0040, totaling 71,185,861 bytes. Their upload plan is separate from the website candidate and is not production authority. Before any upload, confirm existing bucket capacity, writer access and explicit owner approval; use immutable content-addressed objects, reuse identical objects, and require checksum plus bounded range verification before adding public players. No new paid service or infrastructure is required by the plan, and no unverified hosting URL is advertised.
