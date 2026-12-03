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

// Exempt only exact, verified free download destinations in anchor hrefs.
// Source paths, unknown assets, scripts, images and metadata retain every check.
function withoutVerifiedCompanionHrefs(html) {
  return html.replace(/<a\b[^>]*>/gi, tag => tag.replace(/\bhref="([^"]*)"/gi,
    (attribute, url) => verified.has(url) ? 'href="#verified-free-resource"' : attribute));
}
module.exports = { withoutVerifiedCompanionHrefs };
