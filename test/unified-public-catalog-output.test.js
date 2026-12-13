const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const parse5=require('parse5');
const {selectTracks}=require('../scripts/page-themes');
const root=path.join(__dirname,'..');
const json=p=>JSON.parse(fs.readFileSync(path.join(root,p),'utf8'));
const html=p=>fs.readFileSync(path.join(root,'build-recovery',p),'utf8');
const nodes=(n,tag)=>[...(n.tagName===tag?[n]:[]),...(n.childNodes||[]).flatMap(c=>nodes(c,tag))];
const attr=(n,key)=>n.attrs?.find(a=>a.name===key)?.value;
test('current reconciled catalog has one page per released title, all four availability states retained',()=>{
  const report=json('generated/public-book-catalog-report.json');assert.equal(report.total,91);assert.equal(report.printOnly,25);assert.equal(report.subscriptionOnly,12);assert.equal(report.both,54);
  assert.equal(new Set(report.records.map(r=>r.id)).size,91);
  const sitemap=html('sitemap.xml');
  for(const book of report.records){const page=html(book.publicPagePath);assert.ok(page.includes(`https://hawkinshollowbooks.com/${book.publicPagePath}`));assert.ok(sitemap.includes(`/`+book.publicPagePath+'</loc>'));assert.match(page,/Book availability/);if(book.readerUrl)assert.ok(page.includes(book.readerUrl));for(const e of book.printEditions)for(const l of e.links)if(l.verified)assert.ok(page.includes(l.url));}
  for(const book of report.excluded)assert.ok(!report.records.some(b=>b.id===book.id));
});
test('all twelve newly public holidays have full metadata and resources; only verified theme recordings are linked',()=>{
  const books=json('data/books.json').books.filter(b=>b.sourceMetadata);
  assert.equal(books.length,12);
  for (const book of books) {
    const id=book.identity.canonicalId;
    const page=html(book.publicPagePath);
    const doc=parse5.parse(page);
    assert.ok(book.description.length>60);
    assert.ok(book.summary.length>150,id);
    assert.ok(page.includes(book.summary));
    assert.match(page,/Grandpa Siebert/);
    assert.match(page,/Recommended age/);
    assert.match(page,/Reading \/ grade level/);
    assert.match(page,/Free songs and companion resources/);
    const expectedAudio=[
      ...book.publicResources.filter(resource=>resource.contentType==='audio/mpeg').map(resource=>resource.url),
      ...selectTracks(book.publicPagePath).map(track=>track.audioUrl)
    ];
    const playerSources=nodes(doc,'audio').map(player=>{
      assert.notEqual(attr(player,'controls'),undefined,id);
      assert.equal(attr(player,'preload'),'none',id);
      assert.equal(attr(player,'autoplay'),undefined,id);
      const sources=nodes(player,'source');
      assert.equal(sources.length,1,id);
      assert.equal(attr(sources[0],'type'),'audio/mpeg',id);
      return attr(sources[0],'src');
    });
    assert.deepEqual(playerSources.sort(),expectedAudio.sort(),id);
    assert.doesNotMatch(page,/No companion resources are published/);
    assert.ok(fs.existsSync(path.join(root,book.coverImage.slice(1))));
    assert.ok(!page.includes('Generate ONE image'));
    assert.ok(!page.includes('Buy Paperback'));
    const links=new Set([...nodes(doc,'a').map(link=>attr(link,'href')),...playerSources]);
    for (const resource of book.publicResources) {
      assert.equal(resource.permanentlyFree,true);
      assert.ok(resource.url.startsWith('https://read.hawkinshollowbooks.com/free-resources/'));
      assert.ok(links.has(resource.url),id+': '+resource.url);
    }
  }
});
test('each series shelf exposes all inclusive availability filters and no duplicate cards',()=>{
  const pages=json('data/pages.json').pages,report=json('generated/public-book-catalog-report.json');
  for(const series of json('data/series.json').series){const page=pages.find(p=>p.seriesSlug===series.slug&&p.template==='series');if(!page)continue;const doc=parse5.parse(html(page.slug+'.html'));const select=nodes(doc,'select').find(n=>attr(n,'data-shelf-filter')!==undefined);assert.ok(select,series.slug);assert.deepEqual(nodes(select,'option').map(n=>attr(n,'value')),['all','print','subscription','both']);const cards=nodes(doc,'article').filter(n=>attr(n,'data-book-availability'));assert.equal(cards.length,report.bySeries[series.slug]);const detailLinks=cards.map(card=>nodes(card,'a').map(a=>attr(a,'href')).find(h=>h?.startsWith('books/')));assert.equal(new Set(detailLinks).size,cards.length);}
});

test('verified release age guidance remains discoverable without workstation production folders',()=>{
  const records=json('build-recovery/generated/public-discovery-index.json').records;
  for(const book of json('data/books.json').books.filter(b=>b.sourceMetadata)) {
    const record=records.find(r=>r.type==='book'&&r.id===book.identity.canonicalId);
    assert.equal(record.readingGuidance,book.sourceMetadata.ageRange,book.identity.canonicalId);
    assert.ok(record.tags.some(tag=>tag.kind==='age'),book.identity.canonicalId);
  }
});
test('all pre-candidate sitemap URLs remain and public metadata excludes release evidence and customer data',()=>{
  const baseline=fs.readFileSync(path.join(__dirname,'fixtures/unified-public-catalog-baseline.xml'),'utf8');const current=html('sitemap.xml');const old=[...baseline.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m=>m[1]);for(const url of old)assert.ok(current.includes(`<loc>${url}</loc>`),url);
  const discovery=html('generated/public-discovery-index.json');assert.doesNotMatch(discovery,/"(?:evidence|sourceDocument|sourceSha256|releaseSha256|accountId|customerId)"\s*:/);
});
