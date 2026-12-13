const {test}=require('node:test');
const assert=require('node:assert/strict');
const {availability,renderAvailability,filterShelf}=require('../scripts/book-availability');
const {reconcileCatalog}=require('../scripts/public-book-catalog');
const id='HH-F-0044';
const base=()=>({identity:{canonicalId:id},title:'The Goal I Didn’t Pick',seriesSlug:'holiday-story-poems'});
const library=()=>({state:'released',readerUrl:`https://read.hawkinshollowbooks.com/readers/${id}/index.html`,evidence:{releaseSha256:'a'.repeat(64)}});
const edition=()=>({editionId:'owner-paperback-1',format:'paperback',status:'released',identifiers:{isbn13:'9780000000002',isbnOwnership:'publisher-owned'},links:[{retailer:'Bookshop',url:'https://example.test/book',verified:true,evidence:'Owner verified released edition'}]});
test('four independent availability states and inclusive print/library filters',()=>{
  for(const [print,subscription,state] of [[false,false,'neither'],[true,false,'print-only'],[false,true,'subscription-only'],[true,true,'both']]){
    const b=base();if(print)b.printEditions=[edition()];if(subscription)b.availability={subscription:library()};
    const a=availability(b);assert.equal(a.state,state);assert.equal(filterShelf(state,'print'),print);assert.equal(filterShelf(state,'subscription'),subscription);assert.equal(filterShelf(state,'both'),print&&subscription);
    const html=renderAvailability(a);assert.equal(html.includes('https://example.test/book'),print);assert.equal(html.includes(`/readers/${id}/index.html`),subscription);
  }
});
test('future print formats, ISBN ownership and retailers never change canonical identity',()=>{
  const b=base();b.availability={subscription:library()};const index=[{id,contentType:'book'}];
  const before=reconcileCatalog([b],index,[]);b.printEditions=[edition(),{...edition(),editionId:'owner-hardcover-1',format:'hardcover',identifiers:{isbn10:'0000000000',isbnOwnership:'platform-assigned'},links:[{retailer:'Independent distributor',url:'https://example.test/hardcover',verified:true}]}];
  const after=reconcileCatalog([b],index,[]);assert.equal(after.report.total,1);assert.equal(after.report.both,1);assert.deepEqual([...before.releasedIds],[...after.releasedIds]);assert.equal(after.report.records[0].printEditions.length,2);assert.ok(!JSON.stringify(after).includes('amazon'));
});
test('manuscripts, planned editions, unverified links and wrong library routes grant no availability',()=>{
  const b=base();b.published=true;b.printEditions=[{...edition(),status:'planned'}];b.availability={subscription:{...library(),readerUrl:'https://example.test/read'}};assert.equal(availability(b).state,'neither');b.printEditions=[{...edition(),links:[{url:'https://example.test/book',verified:false}]}];assert.equal(availability(b).state,'neither');
});
test('KDP adapter preserves verified paperback, ISBNs and ASIN without making ASIN mandatory',()=>{
  const record={id,status:'live',identifiers:{paperbackAsin:'B012345678',isbn13:'9780000000002'},links:{paperback:'https://www.amazon.com/dp/B012345678'}};
  const a=availability(base(),record);assert.equal(a.state,'print-only');assert.equal(a.printEditions[0].identifiers.asin,'B012345678');assert.equal(a.printEditions[0].links[0].url,record.links.paperback);assert.equal(availability({...base(),printEditions:[edition()]}).print,true);
});
test('duplicate canonical records and editions are rejected before page generation',()=>{
  assert.throws(()=>reconcileCatalog([base(),base()],[],[]),/Duplicate/);assert.throws(()=>availability({...base(),printEditions:[edition(),edition()]}),/Duplicate/);
});
test('later print release and title metadata edits preserve the pinned canonical page',()=>{
  const b=base();b.publicPagePath='books/HH-F-0044-the-goal-i-didn-t-pick.html';b.availability={subscription:library()};
  const index=[{id,title:'A corrected display title',contentType:'book'}];
  b.title='A corrected display title';b.printEditions=[edition()];
  const result=reconcileCatalog([b],index,[]);
  assert.equal(result.indexedBooks[0].publicPagePath,'books/HH-F-0044-the-goal-i-didn-t-pick.html');assert.equal(result.report.total,1);assert.equal(result.report.both,1);
});
test('an unqualified legacy ISBN is not assigned to two different print formats',()=>{
  const a=availability(base(),{id,status:'live',identifiers:{isbn13:'9780000000002'},links:{paperback:'https://www.amazon.com/dp/B012345678',hardcover:'https://www.amazon.com/dp/B012345679'}});
  assert.equal(a.printEditions.length,2);assert.ok(a.printEditions.every(e=>e.identifiers.isbn13===''));
});
test('a legacy ID cannot publish a duplicate title under a second canonical page',()=>{
  const first={...base(),printEditions:[edition()]};const second={...base(),identity:{canonicalId:'HH-I-0001'},printEditions:[edition()]};
  assert.throws(()=>reconcileCatalog([first,second],[],[]),/Conflicting released canonical IDs/);
});
test('the shipped shelf controller filters cards, includes both formats and announces counts',()=>{
  const cards=['print-only','subscription-only','both'].map(state=>({dataset:{bookAvailability:state},hidden:false}));
  const status={textContent:''},events={};const main={querySelectorAll:()=>cards};const controls={querySelector:()=>status};
  const select={value:'all',closest:selector=>selector==='main'?main:controls,addEventListener:(name,fn)=>events[name]=fn};
  require('node:vm').runInNewContext(require('node:fs').readFileSync(require('node:path').join(__dirname,'../assets/shelf-filters.js'),'utf8'),{document:{querySelectorAll:()=>[select]}});
  assert.equal(status.textContent,'3 books shown');
  for(const [value,visible] of [['print',[true,false,true]],['subscription',[false,true,true]],['both',[false,false,true]],['all',[true,true,true]]]){select.value=value;events.change();assert.deepEqual(cards.map(card=>!card.hidden),visible);}
});

test('a verified released catalog entry survives a clean runner without local production files',()=>{
  const b={...base(),publicPagePath:'books/HH-F-0044-the-goal-i-didn-t-pick.html',coverImage:'/assets/covers/released-library/HH-F-0044.jpg',description:'Authoritative public description imported from the completed release.',availability:{subscription:library()}};
  const result=reconcileCatalog([b],[],[]);
  assert.equal(result.report.subscriptionOnly,1);assert.equal(result.indexedBooks[0].id,id);assert.equal(result.indexedBooks[0].series,'Holiday Story Poems');assert.deepEqual(result.indexedBooks[0].files,[]);assert.equal(result.indexedBooks[0].publicPagePath,b.publicPagePath);
  const draft={...b,availability:{subscription:{...library(),state:'prepared'}}};assert.equal(reconcileCatalog([draft],[],[]).indexedBooks.length,0);
});

test('a release with missing public metadata cannot be replaced by fabricated production files',()=>{
  const b={...base(),availability:{subscription:library()}};
  assert.throws(()=>reconcileCatalog([b],[],[]),/lacks public metadata/);
});

test('explicit released cast retains supporting adults and the established baby-crow name without adding the back-cover author',()=>{
  const {canonicalCastFromText}=require('../scripts/import-library-release');
  const characters=[{name:'Mimi Hawkins',identity:{canonicalId:'HH-CHR-0023'}},{name:'Bentley Crow',identity:{canonicalId:'HH-CHR-0008'}},{name:'Grandpa Siebert',identity:{canonicalId:'HH-CHR-0009'}}];
  assert.deepEqual(canonicalCastFromText('Visible Cast: Mimi Hawkins and six-month-old Bentley Baby Crow appear in the story. Grandpa Siebert appears only in the back-cover illustration prompt.',characters).map(c=>c.identity.canonicalId),['HH-CHR-0023','HH-CHR-0008']);
  assert.deepEqual(canonicalCastFromText('An unknown character',characters),[]);
});
