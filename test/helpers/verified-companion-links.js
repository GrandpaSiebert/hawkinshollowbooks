const publication = require('../../data/companion-resource-publication.json');
const registry = require('../../data/companion-resource-registry.json');
const { libraryBaseUrl } = require('../../data/site-config.json');
const working = new Set(registry.resources.filter(r => r.structural.status === 'Working').map(r => r.resourceId));
const verified = new Set(publication.resources.filter(r => {
  const url = new URL(r.publicUrl);
  return working.has(r.resourceId) && url.protocol === 'https:' &&
    url.origin === new URL(libraryBaseUrl).origin && !url.search && !url.hash &&
    url.pathname.includes('/companion-resources/') && url.pathname.endsWith('.pdf');
}).map(r => r.publicUrl));

// Exact HTTP 200 PDF receipts from the Dec 14 First Readers checkpoint.
for (const url of require('./first-reader-verified-pdfs.json')) verified.add(url);

for (const url of require('./second-reader-verified-pdfs.json')) verified.add(url);

for (const url of require('./growing-bedtime-verified-pdfs.json')) verified.add(url);

// Exempt only exact, verified free download destinations in anchor hrefs.
// Source paths, unknown assets, scripts, images and metadata retain every check.
function withoutVerifiedCompanionHrefs(html) {
  return html.replace(/<a\b[^>]*>/gi, tag => tag.replace(/\shref="([^"]*)"/gi,
    (attribute, url) => verified.has(url) ? attribute[0] + 'href="#verified-free-resource"' : attribute));
}
module.exports = { withoutVerifiedCompanionHrefs };
