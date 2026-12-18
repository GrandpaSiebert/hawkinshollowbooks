const {availability} = require('./book-availability');
const {getCanonicalBookId} = require('./canonical-book-routes');
function reconcileCatalog(models, libraryBooks, publicationRecords) {
  const byId = new Map();
  for (const model of models) {
    const id = getCanonicalBookId(model).toUpperCase();
    if (!id || byId.has(id)) throw Error(`Duplicate/missing canonical catalog ID: ${id}`);
    byId.set(id,model);
  }
  const publications = new Map();
  for (const record of publicationRecords) {
    if (publications.has(record.id)) throw Error(`Conflicting publication records: ${record.id}`);
    publications.set(record.id,record);
  }
  const releasedIds = new Set(), records = [], excluded = [], missingMetadata = [];
  const titleKey = value => String(value || '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]/g,'');
  const releasedTitles = new Map();
  const series = {};
  for (const model of models) {
    const id = getCanonicalBookId(model).toUpperCase();
    const a = availability(model,publications.get(id));
    model.publicAvailability = a;
    if (model.publicPagePath && !new RegExp(`^books/${id.replace('+','\\+')}[-a-z0-9]*\\.html$`,'i').test(model.publicPagePath)) throw Error(`Invalid canonical page path: ${id}`);
    const row = {id,title:model.title,series:model.seriesSlug,state:a.state,publicPagePath:model.publicPagePath,printEditions:a.printEditions,readerUrl:a.readerUrl};
    if (a.state === 'neither') { excluded.push(row); continue; }
    const title = titleKey(model.title);
    if (releasedTitles.has(title)) throw Error(`Conflicting released canonical IDs share a title; review required: ${releasedTitles.get(title)}, ${id}`);
    releasedTitles.set(title,id);
    records.push(row); releasedIds.add(id);
    series[model.seriesSlug] = (series[model.seriesSlug] || 0)+1;
    for (const field of ['title','coverImage','description']) if (!model[field]) missingMetadata.push({id,field});
  }
  const indexedBooks = libraryBooks.filter(b => b.contentType === 'book' && releasedIds.has(b.id)).map(b=>{
    const model = byId.get(b.id);
    return {...b,title:b.title || model.title,seriesSlug:model.seriesSlug,publicPagePath:model.publicPagePath,publicAvailability:model.publicAvailability};
  });
  const indexedIds = new Set(indexedBooks.map(b=>b.id));
  for (const book of libraryBooks) if (book.contentType === 'book' && !byId.has(book.id)) excluded.push({id:book.id,title:book.title,series:book.series,state:'neither',reason:'No verified print edition or released-library record'});
  // A verified release is represented by the canonical catalog, including on a
  // clean Pages runner that does not hold a workstation's production packages.
  // Do not invent local media files or make release availability depend on them.
  for (const id of releasedIds) if (!indexedIds.has(id)) {
    const model = byId.get(id);
    const missing = ['title','seriesSlug','publicPagePath','coverImage','description'].filter(field => !model[field]);
    if (missing.length) throw Error(`Released catalog record lacks public metadata: ${id} (${missing.join(', ')})`);
    const seriesRecord = require('../data/series.json').series.find(s=>s.slug===model.seriesSlug);
    if (!seriesRecord) throw Error(`Released catalog record has unknown series: ${id}`);
    indexedBooks.push({id,title:model.title,contentType:'book',series:seriesRecord.title,seriesCode:id.match(/^HH-([A-Z+]+)-/)?.[1]||'',seriesSlug:model.seriesSlug,publicPagePath:model.publicPagePath,publicAvailability:model.publicAvailability,folder:'',files:[],fileTypes:[],sourceBasis:'verified-release-catalog'});
    indexedIds.add(id);
  }
  const inactiveTitleConflicts = excluded.filter(row=>releasedTitles.has(titleKey(row.title))).map(row=>({inactiveId:row.id,releasedId:releasedTitles.get(titleKey(row.title)),title:row.title,action:'Retained inactive; do not merge IDs or publish a duplicate without identity review'}));
  return {releasedIds,indexedBooks,report:{total:records.length,printOnly:records.filter(r=>r.state==='print-only').length,subscriptionOnly:records.filter(r=>r.state==='subscription-only').length,both:records.filter(r=>r.state==='both').length,bySeries:series,records,excluded,inactiveTitleConflicts,missingModelMetadata:missingMetadata,metadataBasis:'Model fields only; authoritative Story Master fields are projected by the existing page renderer'}};
}
module.exports={reconcileCatalog};
