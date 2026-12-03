const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { withoutVerifiedCompanionHrefs } = require('./helpers/verified-companion-links');

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'scripts/generate-site.js'), 'utf8');
const publications = JSON.parse(fs.readFileSync(path.join(root, 'data/companion-resource-publication.json')));
const registry = JSON.parse(fs.readFileSync(path.join(root, 'data/companion-resource-registry.json'))).resources;
const baseUrl = JSON.parse(fs.readFileSync(path.join(root, 'data/site-config.json'))).libraryBaseUrl;

function resolver(publication = publications, mappings = new Map()) {
  const context = vm.createContext({
    URL, Map,
    readJsonIfExists: () => structuredClone(publication),
    getCompanionResourcePublishedUrlIndex: () => ({ baseUrl, baseUrlSource: 'configured', bySourcePath: mappings })
  });
  const names = ['normalizeCompanionResourceSourcePath', 'isHttpUrl', 'getCompanionResourceStatus',
    'getVerifiedCompanionPublication', 'getCompanionResourcePublishedUrl'];
  const functions = names.map(name => {
    const start = source.indexOf(`function ${name}(`);
    assert.notEqual(start, -1);
    return source.slice(start, source.indexOf('\n}', start) + 2);
  }).join('\n');
  vm.runInContext(`let verifiedCompanionPublications;\n${functions}`, context);
  return resource => context.getCompanionResourcePublishedUrl(resource);
}

test('clean builds restore exactly the verified 149 free PDFs without a local manifest', () => {
  const resolve = resolver();
  const expected = new Map(publications.resources.map(r => [r.resourceId, r.publicUrl]));
  const linked = registry.filter(r => resolve(r));
  assert.equal(linked.length, 149);
  for (const resource of linked) assert.equal(resolve(resource), expected.get(resource.resourceId));
  const review = registry.filter(r => r.structural.status === 'Review');
  assert.equal(review.length, 30);
  assert.ok(review.every(r => resolve(r) === ''));
  assert.equal(resolve({ ...registry[0], resourceId: 'UNVERIFIED', publicUrl: publications.resources[0].publicUrl }), '');
  assert.equal(resolve({ ...registry[0], sourceFile: registry[0].sourceFile + '.changed' }), '');
});

test('verified entries cannot introduce another origin, insecure delivery, or conflicting manifest links', () => {
  const resource = registry[0];
  for (const url of ['https://example.com/books/companion-resources/file.pdf',
    publications.resources[0].publicUrl.replace('https:', 'http:'),
    publications.resources[0].publicUrl.replace('.pdf', '.html')]) {
    const changed = structuredClone(publications);
    changed.resources[0].publicUrl = url;
    assert.equal(resolver(changed)(resource), '');
  }
  const normalized = resource.sourceFile.replace(/\\/g, '/').toLowerCase();
  assert.equal(resolver(publications, new Map([[normalized, 'https://example.com/different.pdf']]))(resource), '');
});

test('privacy checks exempt exact verified download anchors and retain all other destinations', () => {
  const url = publications.resources[0].publicUrl;
  assert.equal(withoutVerifiedCompanionHrefs(`<a href="${url}">Open resource</a>`), '<a href="#verified-free-resource">Open resource</a>');
  for (const html of [`<meta content="${url}">`, `<img src="${url}">`,
    `<a href="${url}?secret=1">download</a>`, '<a href="https://unknown.r2.dev/books/private.pdf">private</a>',
    '<p>Books/Private/Manuscript.docx</p>']) {
    assert.equal(withoutVerifiedCompanionHrefs(html), html);
  }
});
