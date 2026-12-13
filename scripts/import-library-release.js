// An explicit verified release updates the existing catalog, never a second title list.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const sharp = require('sharp');
const { extractStoryMaster } = require('./story-master-extractor');
const { getCanonicalBookId } = require('./canonical-book-routes');
const root = path.join(__dirname, '..');
const read = p => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
function canonicalCastFromText(text, characters) {
  const cast = String(text || '').replace(/Grandpa Siebert[^.;]*back.cover[^.;]*/gi,'');
  // Established names for the existing baby-crow identity, already used by the
  // theme and World Canon records; these do not create a new character.
  const aliases = {'HH-CHR-0008':['Bentley Baby Crow','Baby Bentley Crow','Baby Bentley']};
  return characters.filter(c => [c.name,...(aliases[c.identity?.canonicalId]||[])].some(name => cast.includes(name)));
}
async function importRelease(releaseDirectory) {
  const receipt = read(path.join(releaseDirectory, 'final-release-verification.json'));
  const backend = read(path.join(releaseDirectory, 'backend-refresh-result.json'));
  const manifestPath = path.join(releaseDirectory, 'candidate/production/full-library-manifest.json');
  const manifest = read(manifestPath);
  if (!['four-approved-holiday-stories-public-release-complete','verified-library-release-complete'].includes(receipt.status) || receipt.cloudflare.releaseSha256 !== backend.releaseSha256 || manifest.books.length !== backend.books) throw Error('Verified release evidence does not match');
  const catalogPath = path.join(root, 'data/books.json');
  const catalog = read(catalogPath);
  const library = read(path.join(root, 'generated/library-index.json'));
  const models = new Map(catalog.books.map(b => [getCanonicalBookId(b), b]));
  const releasedIds = new Set(manifest.books.map(b=>b.id));
  for (const book of catalog.books) if (book.availability?.subscription?.state === 'released' && !releasedIds.has(getCanonicalBookId(book))) throw Error(`Previously released title missing from full release evidence; review required: ${getCanonicalBookId(book)}`);
  const index = new Map(library.books.map(b => [b.id, b]));
  const seriesRecords = read(path.join(root,'data/series.json')).series;
  const {content} = await import(require('node:url').pathToFileURL(path.join(releaseDirectory,'candidate/worker/free/content.mjs')).href);
  const sourceReceipt = { releaseSha256:backend.releaseSha256, artifactSha256:backend.artifactSha256, backendCommit:backend.commit, cloudflareVersionId:receipt.cloudflare.versionId, manifestSha256:crypto.createHash('sha256').update(fs.readFileSync(manifestPath)).digest('hex') };
  const report = { imported:[], missingMetadata:[], conflicts:[], sourceReceipt };
  const coverDir = path.join(root, 'assets/covers/released-library');
  fs.mkdirSync(coverDir, {recursive:true});
  const slug = s => s.normalize('NFKD').replace(/[’']/g,'-').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
  for (const released of manifest.books) {
    const local = index.get(released.id);
    if (!local) throw Error(`No canonical production source: ${released.id}`);
    let book = models.get(released.id);
    if (!book) {
      const master = local.files.find(f => /story master\.docx$/i.test(f));
      if (!master) throw Error(`Missing master: ${released.id}`);
      const extraction = extractStoryMaster(path.join(root,'Library',master),master);
      const field = key => extraction.fields[key]?.value;
      const sourceCover = local.files.find(f => /cover\.png$/i.test(f) && !/grandpa|back cover/i.test(f));
      if (!sourceCover) throw Error(`No authoritative front cover: ${released.id}`);
      const coverImage = `/assets/covers/released-library/${released.id}.jpg`;
      if (!fs.existsSync(path.join(root,coverImage.slice(1)))) await sharp(fs.readFileSync(path.join(root,'Library',sourceCover))).resize({width:900,withoutEnlargement:true}).jpeg({quality:88}).toFile(path.join(root,coverImage.slice(1)));
      const themes = (field('themes') || []).filter(v => !/manuscript|inferred|not supplied|confidence/i.test(v));
      const series = seriesRecords.find(s => s.title.toLowerCase() === local.series.toLowerCase());
      if (!series) throw Error(`Unknown canonical series: ${local.series}`);
      book = { slug:slug(released.title), identity:{canonicalId:released.id,legacyAliases:[]}, title:released.title,
        seriesSlug:series.slug, coverImage, description:field('websiteDescription') || field('shortDescription') || '', summary:field('longDescription') || '',
        themes, characters:[], sortOrder:Number(released.id.slice(-4)), sourceMetadata:{storyMaster:master,frontCover:sourceCover,ageRange:field('ageRange') || '',gradeRange:field('gradeRange') || '',author:field('author') || '',characterInformation:field('mainCharacters') || [],readingSkills:field('themeSkill') || '',accessibility:field('accessibility') || ''} };
      catalog.books.push(book); models.set(released.id,book);
      for (const key of ['description','summary']) if (!book[key]) report.missingMetadata.push({id:released.id,field:key,source:master});
    }
    if (book.sourceMetadata) {
      const master = book.sourceMetadata.storyMaster;
      const extraction = extractStoryMaster(path.join(root,'Library',master),master);
      const field = key => extraction.fields[key]?.value;
      book.description = field('websiteDescription') || field('shortDescription') || book.description;
      book.summary = field('longDescription') || book.summary;
      book.sourceMetadata.author = field('author') || book.sourceMetadata.author;
      // Production illustration instructions are not consumer accessibility copy.
      book.sourceMetadata.accessibility = '';
      const castIndex = extraction.paragraphs.findIndex(p => p === 'Cast of Characters');
      const castSection = castIndex < 0 ? [] : extraction.paragraphs.slice(castIndex+1,castIndex+12).slice(0,extraction.paragraphs.slice(castIndex+1,castIndex+12).findIndex(p=>p==='Amazon Metadata') < 0 ? 11 : extraction.paragraphs.slice(castIndex+1,castIndex+12).findIndex(p=>p==='Amazon Metadata'));
      const sectionValue = label => {
        const i = extraction.paragraphs.findIndex(p => p.startsWith(label + ':'));
        return i >= 0 ? extraction.paragraphs[i].slice(label.length+1).trim() || extraction.paragraphs[i+1] || '' : '';
      };
      const primary = sectionValue('Primary Characters');
      const secondary = sectionValue('Secondary Characters');
      const adults = sectionValue('Supporting Adults');
      const visible = sectionValue('Visible Cast').replace(/Grandpa Siebert[^.;]*back.cover[^.;]*/gi,'');
      const explicitCast = [visible,primary,secondary,adults].filter(v=>v && !/not present|not supplied|outside the narrative/i.test(v));
      const rawCast = JSON.stringify(primary ? explicitCast : field('mainCharacters') || castSection).replace(/Grandpa Siebert[^.;]*back.cover[^.;]*/gi,'');
      const characters = read(path.join(root,'data/characters.json')).characters;
      const names = canonicalCastFromText(rawCast,characters).map(c => c.name);
      book.sourceMetadata.characterInformation = names;
      book.characters = characters.filter(c => names.includes(c.name)).map(c => c.identity?.canonicalId).filter(Boolean);
      book.themes = sectionValue('Primary Themes').replace(/\([^)]*(?:Manuscript|Story Info)[^)]*\)/gi,'').split(/;\s*/).map(v=>v.replace(/\.$/,'').trim()).filter(v=>v && v.length <= 100 && !/not present|not supplied|confidence/i.test(v));
      book.sourceMetadata.readingSkills = (sectionValue('Reading Skills') || sectionValue('Literacy Skills')).replace(/\((?:Clearly Inferred from Manuscript|Analysis Record)\)/gi,'').trim();
    }
    book.availability = {...book.availability,subscription:{state:'released',readerUrl:`https://read.hawkinshollowbooks.com/readers/${released.id}/index.html`,evidence:sourceReceipt}};
    const publicResources = content.resources.filter(r => r.bookId === released.id && r.route.startsWith('/free-resources/') && /^[a-f0-9]{64}$/.test(r.sha256));
    if (publicResources.length) book.publicResources = publicResources.map(r => ({title:r.title,url:`https://read.hawkinshollowbooks.com${r.route}`,contentType:r.contentType,sha256:r.sha256,permanentlyFree:true}));
    report.imported.push(released.id);
  }
  const amazon = new Map(read(path.join(root,'generated/amazon-index.json')).records.map(r=>[r.id,r]));
  for (const book of catalog.books) {
    const id = getCanonicalBookId(book), source = index.get(id);
    if (source && require('./book-availability').availability(book,amazon.get(id)).state !== 'neither' && !book.publicPagePath) {
      const title = source.title.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
      book.publicPagePath = `books/${id}${title ? '-'+title : ''}.html`;
    }
  }
  fs.writeFileSync(catalogPath,JSON.stringify(catalog,null,2)+'\n');
  return report;
}
if (require.main === module) importRelease(path.resolve(process.argv[2] || '')).then(r=>{fs.writeFileSync(path.join(root,'generated/unified-public-catalog-20261209/release-import.json'),JSON.stringify(r,null,2)+'\n');console.log(`Updated existing catalog from ${r.imported.length} verified library releases.`);}).catch(e=>{console.error(e.message);process.exitCode=1;});
module.exports = {importRelease,canonicalCastFromText};
