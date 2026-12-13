const { getCanonicalBookId } = require('./canonical-book-routes');
const escape = value => String(value || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function verifiedLink(link) {
  if (link?.verified !== true) return false;
  try { const url = new URL(link.url); return url.protocol === 'https:' && !url.username && !url.password; } catch { return false; }
}
function kdpEdition(record) {
  if (String(record?.status).toLowerCase() !== 'live') return [];
  const formats = ['paperback', 'hardcover'].filter(format => /^https:\/\/(?:www\.)?amazon\.com\/(?:dp|gp\/product)\/[A-Z0-9]{10}(?:[/?]|$)/i.test(record.links?.[format] || ''));
  return formats.flatMap(format => {
    const url = record.links?.[format];
    if (!/^https:\/\/(?:www\.)?amazon\.com\/(?:dp|gp\/product)\/[A-Z0-9]{10}(?:[/?]|$)/i.test(url || '')) return [];
    return [{ editionId: `kdp-${record.id}-${format}`, format, status: 'released', publisher: '',
      identifiers: { asin: record.identifiers?.[`${format}Asin`] || '', isbn13: record.identifiers?.[`${format}Isbn13`] || (formats.length === 1 ? record.identifiers?.isbn13 : '') || '', isbn10: record.identifiers?.[`${format}Isbn10`] || (formats.length === 1 ? record.identifiers?.isbn10 : '') || '', isbn: formats.length === 1 ? record.identifiers?.isbn || '' : '', isbnOwnership: 'not-recorded' },
      links: [{ retailer: 'Amazon', url, verified: true, evidence: 'Amazon KDP workbook: Live publication record' }], source: 'Amazon KDP Info.xlsx' }];
  });
}
function availability(book, amazonRecord) {
  const id = getCanonicalBookId(book);
  const editions = [...(book.printEditions || []), ...kdpEdition(amazonRecord)];
  const seen = new Set();
  for (const edition of editions) {
    if (!edition.editionId || seen.has(edition.editionId)) throw Error(`Duplicate/missing print edition for ${id}`);
    seen.add(edition.editionId);
    if (!edition.format) throw Error(`Missing print format for ${id}`);
  }
  const printEditions = editions.filter(e => e.status === 'released' && (e.links || []).some(verifiedLink));
  const subscription = book.availability?.subscription;
  const library = subscription?.state === 'released' && /^[a-f0-9]{64}$/.test(subscription?.evidence?.releaseSha256 || '') &&
    subscription.readerUrl === `https://read.hawkinshollowbooks.com/readers/${id}/index.html`;
  const print = printEditions.length > 0;
  return { print, subscription: Boolean(library), state: print ? (library ? 'both' : 'print-only') : (library ? 'subscription-only' : 'neither'),
    printEditions, readerUrl: library ? subscription.readerUrl : '' };
}
function label(a) { return a.print ? (a.subscription ? 'Available in Print and in the Hawkins Hollow Library' : 'Available in Print') : a.subscription ? 'Available in the Hawkins Hollow Library' : 'Not currently available'; }
function renderAvailability(a, compact = false) {
  const links = a.printEditions.flatMap(e => (e.links || []).filter(verifiedLink).map(l => ({...l, format:e.format})));
  const unique = [...new Map(links.map(l => [l.url,l])).values()];
  const actions = unique.map(l => `<a class="button" href="${escape(l.url)}" target="_blank" rel="noopener noreferrer">${escape(l.format[0].toUpperCase()+l.format.slice(1))} at ${escape(l.retailer || 'retailer')}</a>`).join(' ')
    + (a.subscription ? ` <a class="button" href="${escape(a.readerUrl)}">Read in the Hawkins Hollow Library</a>` : '');
  return compact ? `<p class="book-availability-label">${label(a)}</p>` : `<section class="content-card book-availability" aria-label="Book availability"><h2>${label(a)}</h2><p class="book-format-actions">${actions}</p>${a.subscription ? '<p>Library access follows the current free-story and membership arrangements. Browsing book pages and using our free resources never requires membership.</p>' : ''}</section>`;
}
function filterShelf(state, filter) { return filter === 'all' || (filter === 'print' ? ['print-only','both'].includes(state) : filter === 'subscription' ? ['subscription-only','both'].includes(state) : filter === 'both' && state === 'both'); }
function renderFilters() { return `<div class="shelf-filters"><label>Show books <select data-shelf-filter><option value="all">All Books</option><option value="print">Available in Print</option><option value="subscription">Available through Subscription</option><option value="both">Available in Both</option></select></label><p class="shelf-filter-status" role="status" aria-live="polite"></p></div><script src="assets/shelf-filters.js" defer></script>`; }
module.exports = { availability, kdpEdition, verifiedLink, label, renderAvailability, renderFilters, filterShelf };
